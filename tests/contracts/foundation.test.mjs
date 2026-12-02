import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { checkedAdd, checkedMultiply, readExact } from '../../src/core/bytes.mjs';
import { CONTRACT_VERSION, DiagnosticError } from '../../src/core/contracts.mjs';
import { readDatabaseHeader } from '../../src/core/database.mjs';
import { frameSpans, readWalFrameHeader, readWalHeader, walChecksum } from '../../src/core/wal.mjs';
import { makeDatabaseBytes, makeWalBytes, makeWorkerExportExamples, vectors, vectorVersion } from './v1.mjs';

function source(bytes, calls = []) {
  return {
    length: bytes.length,
    async read(offset, length) {
      calls.push([offset, length]);
      return bytes.subarray(offset, offset + length);
    },
  };
}

function diagnostic(code, offset, length) {
  return error => {
    assert(error instanceof DiagnosticError);
    assert.equal(error.code, code);
    assert.deepEqual(error.span, offset === undefined ? null : { offset, length });
    return true;
  };
}

test('database geometry and authoritative count use one bounded header read', async () => {
  for (const pageSize of [512, 4096, 65536]) {
    const bytes = makeDatabaseBytes(pageSize, 1);
    const calls = [];
    const header = await readDatabaseHeader(source(bytes, calls));
    assert.deepEqual(calls, [[0, 100]]);
    assert.equal(header.usableSize, pageSize);
    assert.equal(header.physicalPageCount, 2);
    assert.equal(header.pageCount, 1);
    assert.equal(header.headerPageCountAuthoritative, true);
    bytes[95] = 4;
    const stale = await readDatabaseHeader(source(bytes));
    assert.equal(stale.pageCount, 2);
    assert.equal(stale.headerPageCountAuthoritative, false);
  }
});

test('rejects malformed database headers and geometry with typed spans', async () => {
  for (const [offset, value, code, start, size] of [
    [0, 0, 'DATABASE_MAGIC', 0, 16],
    [16, 3, 'DATABASE_GEOMETRY', 16, 2],
    [18, 3, 'DATABASE_VERSION', 18, 1],
    [19, 3, 'DATABASE_VERSION', 19, 1],
    [20, 33, 'DATABASE_GEOMETRY', 20, 1],
    [22, 31, 'DATABASE_GEOMETRY', 21, 3],
    [31, 3, 'DATABASE_GEOMETRY', 28, 4],
  ]) {
    const bytes = makeDatabaseBytes();
    bytes[offset] = value;
    await assert.rejects(readDatabaseHeader(source(bytes)), diagnostic(code, start, size));
  }
  await assert.rejects(readDatabaseHeader(source(makeDatabaseBytes().subarray(0, 99))), diagnostic('SHORT_READ', 99, 1));
  await assert.rejects(readDatabaseHeader(source(makeDatabaseBytes().subarray(0, 1023))), diagnostic('DATABASE_GEOMETRY', 512, 511));
});

test('WAL checksum orders and 65536-byte pages preserve on-disk field order', async () => {
  for (const little of [true, false]) {
    const bytes = makeWalBytes(65536, little);
    const calls = [];
    const input = source(bytes, calls);
    const header = await readWalHeader(input);
    const frame = await readWalFrameHeader(input, 1, header.pageSize);
    assert.equal(header.wordOrder, little ? 'little' : 'big');
    assert.equal(header.checkpointSequence, 3);
    assert.equal(frame.databaseSize, 2);
    assert.deepEqual(frame.salts, [17, 29]);
    assert.deepEqual(frame.payloadSpan, { offset: 56, length: 65536 });
    const seed = walChecksum(frame.checksumInput, header.wordOrder, header.checksum);
    assert.deepEqual(walChecksum(bytes.subarray(56), header.wordOrder, seed), frame.checksum);
    assert.deepEqual(calls, [[0, 32], [32, 24]]);
  }
});

test('rejects malformed WAL headers, truncated frame headers, and unsafe frame offsets', async () => {
  for (const [offset, code, size] of [
    [0, 'WAL_MAGIC', 4], [4, 'WAL_VERSION', 4],
    [8, 'WAL_GEOMETRY', 4], [24, 'WAL_HEADER_CHECKSUM', 8],
  ]) {
    const bytes = makeWalBytes(512, true);
    bytes[offset] ^= 1;
    await assert.rejects(readWalHeader(source(bytes)), diagnostic(code, offset, size));
  }
  await assert.rejects(readWalHeader(source(new Uint8Array(31))), diagnostic('SHORT_READ', 31, 1));
  await assert.rejects(readWalFrameHeader(source(new Uint8Array(55)), 1, 512), diagnostic('SHORT_READ', 55, 1));
  for (const invalid of [0, -1, 1.5, Number.MAX_SAFE_INTEGER, '2', null, 2n]) {
    assert.throws(() => frameSpans(invalid, 512), diagnostic('UNSAFE_RANGE'));
  }
});

test('range errors, short adapter reads, and cancellation are sanitized', async () => {
  const max = Number.MAX_SAFE_INTEGER;
  assert.throws(() => checkedAdd(max, 1), diagnostic('UNSAFE_RANGE'));
  assert.throws(() => checkedMultiply(max, 2), diagnostic('UNSAFE_RANGE'));
  assert.equal(checkedAdd(max, 0), max);
  const short = { length: 10, async read() { return new Uint8Array(1); } };
  await assert.rejects(readExact(short, 2, 3), diagnostic('SHORT_READ', 3, 2));
  const failed = { length: 10, async read() { throw new Error('\x1b[31m'); } };
  await assert.rejects(readExact(failed, 2, 3), error => {
    assert(diagnostic('READ_FAILED', 2, 3)(error));
    assert.equal(error.message, 'Source read failed.');
    return true;
  });
  const controller = new AbortController();
  const cancelled = { length: 1, async read() {
    controller.abort('untrusted reason');
    return new Uint8Array(1);
  } };
  await assert.rejects(readExact(cancelled, 0, 1, { signal: controller.signal }), diagnostic('CANCELLED'));
  await assert.rejects(readExact(failed, 0, 1, { signal: controller.signal }), diagnostic('CANCELLED'));
});

test('versioned vectors describe deterministic WAL prefixes and provenance', async () => {
  assert.equal(vectorVersion, CONTRACT_VERSION);
  for (const vector of vectors) {
    const database = await readDatabaseHeader(source(makeDatabaseBytes()));
    const bytes = makeWalBytes(512, true, vector.tail);
    const input = source(bytes);
    const header = await readWalHeader(input);
    let seed = header.checksum;
    for (const expected of vector.scan.frames) {
      const frame = await readWalFrameHeader(input, expected.frameNumber, 512);
      for (const key of Object.keys(expected)) assert.deepEqual(frame[key], expected[key], key);
      const { offset, length } = frame.payloadSpan;
      seed = walChecksum(frame.checksumInput, header.wordOrder, seed);
      seed = walChecksum(bytes.subarray(offset, offset + length), header.wordOrder, seed);
      assert.deepEqual(seed, frame.checksum);
    }
    const last = vector.scan.frames.at(-1).frameSpan;
    assert.equal(last.offset + last.length, vector.scan.validEnd);
    if (vector.tail === 'corrupt') {
      const bad = await readWalFrameHeader(input, 2, 512);
      seed = walChecksum(bad.checksumInput, header.wordOrder, seed);
      assert.notDeepEqual(walChecksum(bytes.subarray(592), header.wordOrder, seed), bad.checksum);
      assert.deepEqual(vector.scan.diagnostic.span, { offset: bad.headerSpan.offset + 16, length: 8 });
    }
    if (vector.plan.status === 'ready') {
      assert.equal(vector.plan.pages.reduce((total, page) => total + page.length, 0), vector.plan.outputBytes);
      assert.equal(vector.plan.pages[0].offset, vector.scan.frames[0].payloadSpan.offset);
      const base = vector.plan.pages[1];
      assert.equal(base.source, 'database');
      assert(base.pageNumber <= database.pageCount);
      assert.equal(base.offset, (base.pageNumber - 1) * database.pageSize);
    } else {
      assert.equal(vector.plan.diagnostic.code, 'EVIDENCE_REQUIRED');
    }
  }
});

test('worker export fixtures preserve capture, provenance, and snapshot bytes through structured clone', async () => {
  const examples = structuredClone(makeWorkerExportExamples());
  const { analyze, request, reply } = examples.ready;
  const { captureId, plan, bytesWritten, pagesWritten, snapshot } = reply.result;
  assert.equal(reply.id, request.id);
  assert.equal(captureId, analyze.id);
  assert.equal(captureId, request.captureId);
  assert.equal(plan.commit.frameNumber, request.commitFrameNumber);
  assert.equal(plan.outputBytes, bytesWritten);
  assert.equal(pagesWritten, plan.commit.databaseSize);
  assert.equal(snapshot.size, bytesWritten);
  assert.equal(snapshot.type, 'application/octet-stream');
  const actual = new Uint8Array(await snapshot.arrayBuffer());
  let outputOffset = 0;
  for (const { source: kind, offset, length } of plan.pages) {
    const expected = new Uint8Array(await analyze[kind].slice(offset, offset + length).arrayBuffer());
    assert.deepEqual(actual.subarray(outputOffset, outputOffset + length), expected);
    outputOffset += length;
  }
  assert.equal(outputOffset, bytesWritten);

  assert.equal(examples.evidenceBlocked.analyze.attestation, null);
  assert.notEqual(examples.stale.analyze.id, examples.stale.request.captureId);
  const { cancel, acknowledgement } = examples.cancelled;
  assert.equal(cancel.targetId, examples.cancelled.request.id);
  assert.equal(acknowledgement.id, cancel.id);
  assert.equal(acknowledgement.result.targetId, cancel.targetId);
  for (const [example, code, diagnosticSource] of [
    [examples.evidenceBlocked, 'EVIDENCE_REQUIRED', null],
    [examples.stale, 'CAPTURE_NOT_FOUND', null],
    [examples.cancelled, 'CANCELLED', null],
  ]) {
    assert.equal(example.reply.id, example.request.id);
    assert.equal(example.reply.type, 'error');
    assert.equal(Object.hasOwn(example.reply, 'result'), false);
    assert.deepEqual(example.reply.diagnostic, new DiagnosticError(code, diagnosticSource).toJSON());
  }
});

test('decodes SQLite-generated database and active WAL for normal and maximum page sizes', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'wal-foundation-'));
  try {
    for (const pageSize of [4096, 65536]) {
      const path = join(directory, `capture-${pageSize}.sqlite`);
      const sqlite = new DatabaseSync(path);
      try {
        sqlite.exec(`PRAGMA page_size = ${pageSize}; CREATE TABLE sample (id INTEGER PRIMARY KEY);`);
        sqlite.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; INSERT INTO sample VALUES (1);');
        const dbHeader = await readDatabaseHeader(source(readFileSync(path)));
        const bytes = readFileSync(path + '-wal');
        const walSource = source(bytes);
        const header = await readWalHeader(walSource);
        const frame = await readWalFrameHeader(walSource, 1, header.pageSize);
        assert.equal(dbHeader.pageSize, pageSize);
        assert.equal(header.pageSize, pageSize);
        assert.equal(frame.databaseSize, 2);
        const seed = walChecksum(frame.checksumInput, header.wordOrder, header.checksum);
        assert.deepEqual(walChecksum(bytes.subarray(56, 56 + pageSize), header.wordOrder, seed), frame.checksum);
      } finally {
        sqlite.close();
      }
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
