import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { scanWal } from '../../src/analysis/scan.mjs';
import { walChecksum } from '../../src/core/wal.mjs';
import { makeWalBytes, vectors } from '../contracts/v1.mjs';

function scan(bytes, options, reads = []) {
  return scanWal({
    length: bytes.length,
    async read(offset, length) {
      reads.push([offset, length]);
      return bytes.subarray(offset, offset + length);
    },
  }, { pageSize: 512, ...options });
}

test('matches the shared committed, pending, and corrupt vectors', async () => {
  for (const vector of vectors) {
    assert.deepEqual(await scan(makeWalBytes(512, true, vector.tail)), vector.scan, vector.name);
  }
});

test('validates chained checksums in both orders with standard WAL page sizes', async () => {
  for (const little of [true, false]) {
    for (const pageSize of [512, 65536]) {
      const bytes = makeWalBytes(pageSize, little, 'valid');
      const result = await scan(bytes, { pageSize });
      assert.equal(result.header.wordOrder, little ? 'little' : 'big');
      assert.equal(result.validEnd, bytes.length);
      assert.deepEqual(result.commits, [{ frameNumber: 1, databaseSize: 2 }]);
      assert.equal(result.pendingFrameCount, 1);
      assert.equal(result.status, 'pending');
    }
  }
});

test('reports the first failing field or missing byte and stops reading', async () => {
  for (const { change, code, offset, length, validEnd, readCount } of [
    { change: bytes => { bytes[24] ^= 1; }, code: 'WAL_HEADER_CHECKSUM',
      offset: 24, length: 8, validEnd: 0, readCount: 1 },
    { change: bytes => { bytes[579] ^= 1; }, code: 'WAL_FRAME_SALT',
      offset: 576, length: 8, validEnd: 568, readCount: 4 },
    { change: bytes => { bytes[600] ^= 1; }, code: 'WAL_FRAME_CHECKSUM',
      offset: 584, length: 8, validEnd: 568, readCount: 5 },
    { change: bytes => bytes.subarray(0, 575), code: 'SHORT_READ',
      offset: 575, length: 17, validEnd: 568, readCount: 3 },
    { change: bytes => bytes.subarray(0, 600), code: 'SHORT_READ',
      offset: 600, length: 504, validEnd: 568, readCount: 4 },
    { change: bytes => { bytes[571] = 0; }, code: 'WAL_FRAME_PAGE',
      offset: 568, length: 4, validEnd: 568, readCount: 4 },
    { change: bytes => { bytes.fill(255, 572, 576); }, code: 'WAL_GEOMETRY',
      offset: 572, length: 4, validEnd: 568, readCount: 4 },
  ]) {
    const bytes = makeWalBytes(512, true, 'valid');
    const reads = [];
    const result = await scan(change(bytes) ?? bytes, {}, reads);
    assert.equal(result.status, 'corrupt');
    assert.equal(result.validEnd, validEnd);
    assert.equal(result.diagnostic.code, code);
    assert.deepEqual(result.diagnostic.span, { offset, length });
    assert.equal(result.frames.length, validEnd ? 1 : 0);
    assert.equal(result.commits.length, validEnd ? 1 : 0);
    assert.equal(result.pendingFrameCount, 0);
    assert.equal(result.header === null, validEnd === 0);
    assert.equal(reads.length, readCount);
  }
});

test('distinguishes a header-only WAL and a WAL with writes but no commit', async () => {
  const bytes = makeWalBytes(512, true);
  assert.equal((await scan(bytes.subarray(0, 32))).status, 'no-commit');
  const view = new DataView(bytes.buffer);
  view.setUint32(36, 0);
  const seed = walChecksum(bytes.subarray(32, 40), 'little', [view.getUint32(24), view.getUint32(28)]);
  const [first, second] = walChecksum(bytes.subarray(56), 'little', seed);
  view.setUint32(48, first);
  view.setUint32(52, second);
  const result = await scan(bytes);
  assert.equal(result.status, 'pending');
  assert.deepEqual(result.commits, []);
  assert.equal(result.pendingFrameCount, 1);
  assert.equal(result.validEnd, bytes.length);
});

test('enforces geometry, whole-source budgets, and cancellation', async () => {
  const bytes = makeWalBytes(512, true);
  const result = await scan(bytes, { pageSize: 4096 });
  assert.equal(result.validEnd, 0);
  assert.deepEqual(result.diagnostic.span, { offset: 8, length: 4 });
  assert.equal(result.diagnostic.code, 'WAL_GEOMETRY');

  for (const budgets of [{ maxWalBytes: 32 }, { maxFrames: 0 }, { maxOutputBytes: -1 }]) {
    await assert.rejects(scan(bytes, { budgets }), { code: 'BUDGET_EXCEEDED', span: null });
  }
  assert.equal((await scan(bytes, { budgets: { maxFrames: 1, maxWalBytes: bytes.length } })).status, 'commit');
  const controller = new AbortController();
  await assert.rejects(scanWal({
    length: bytes.length,
    async read(offset, length) {
      controller.abort();
      return bytes.subarray(offset, offset + length);
    },
  }, { pageSize: 512, signal: controller.signal }), { code: 'CANCELLED' });
});

test('scans successive commits written by SQLite', () => {
  const directory = mkdtempSync(join(tmpdir(), 'wal-analysis-'));
  try {
    const path = join(directory, 'capture.sqlite');
    const database = new DatabaseSync(path);
    try {
      database.exec('PRAGMA page_size = 4096; CREATE TABLE sample (id INTEGER PRIMARY KEY)');
      database.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0');
      database.exec('INSERT INTO sample VALUES (1); INSERT INTO sample VALUES (2)');
      return scan(readFileSync(path + '-wal'), { pageSize: 4096 }).then(result => {
        assert.equal(result.status, 'commit');
        assert.equal(result.diagnostic, null);
        assert.deepEqual(result.commits, [
          { frameNumber: 1, databaseSize: 2 },
          { frameNumber: 2, databaseSize: 2 },
        ]);
        assert.deepEqual(result.frames.map(frame => frame.pageNumber), [2, 2]);
      });
    } finally {
      database.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
