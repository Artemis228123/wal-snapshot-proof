import assert from 'node:assert/strict';
import test from 'node:test';
import { DiagnosticError } from '../../src/core/contracts.mjs';
import { readDatabaseHeader } from '../../src/core/database.mjs';
import { frameSpans } from '../../src/core/wal.mjs';
import { emitSnapshot } from '../../src/export/emit.mjs';
import { planExport } from '../../src/export/plan.mjs';
import { makeDatabaseBytes, makeWalBytes, vectors } from '../contracts/v1.mjs';

const pageSize = 512;
const databaseHeader = { pageSize, pageCount: 3 };
const attestation = { stableMatchedPair: true };
const manifest = {
  version: 1, databaseSha256: 'a'.repeat(64), walSha256: 'b'.repeat(64),
  baselineCaptureMethod: 'Archived before the WAL generation began.',
};

function source(bytes) {
  return { length: bytes.length, async read(offset, length) {
    return bytes.subarray(offset, offset + length);
  } };
}

function capture(entries) {
  const frames = entries.map(([pageNumber, databaseSize], i) => ({
    pageNumber, databaseSize, frameNumber: i + 1, ...frameSpans(i + 1, pageSize),
  }));
  const commits = frames.filter(frame => frame.databaseSize).map(({ frameNumber, databaseSize }) =>
    ({ frameNumber, databaseSize }));
  const validEnd = 32 + frames.length * (pageSize + 24);
  return { version: 1, status: 'commit', header: { pageSize }, frames, commits, validEnd };
}

function plan(scan, revisionIndex, overrides = {}) {
  return planExport(databaseHeader, scan, { attestation, revisionIndex, ...overrides });
}

function diagnostic(code, source, span = null) {
  return new DiagnosticError(code, source, span).toJSON();
}

function rejectsWith(code, source, span) {
  return error => {
    assert(error instanceof DiagnosticError);
    assert.deepEqual(error.toJSON(), diagnostic(code, source, span));
    return true;
  };
}

function collectingSink(chunks) {
  return { async write(bytes) { chunks.push(Buffer.from(bytes)); } };
}

test('standard SQLite contract vectors export exactly the validated prefix and base slices', async () => {
  for (const vector of vectors) {
    const databaseBytes = makeDatabaseBytes();
    const walBytes = makeWalBytes(pageSize, true, vector.tail);
    const database = source(databaseBytes);
    const wal = source(walBytes);
    const header = await readDatabaseHeader(database);
    const result = await planExport(header, vector.scan, {
      attestation: vector.attestation,
    });
    assert.deepEqual(result, vector.plan);
    if (result.status === 'ready') {
      const chunks = [];
      assert.deepEqual(await emitSnapshot(result, { database, wal }, collectingSink(chunks)),
        { version: 1, bytesWritten: 1024, pagesWritten: 2 });
      assert.deepEqual(Buffer.concat(chunks),
        Buffer.concat([walBytes.subarray(56, 568), databaseBytes.subarray(512)]));
    }
  }
});

test('default index discards WAL and base revisions across a shrink and later growth', async () => {
  const scan = capture([[1, 0], [2, 0], [1, 3], [2, 0], [1, 1], [1, 3], [2, 0], [3, 3]]);
  const historical = await planExport(databaseHeader, scan, { attestation, manifest, commitFrameNumber: 3 });
  assert.deepEqual(historical.pages.map(page => page.frameNumber), [3, 2, null]);
  const shrunk = await planExport(databaseHeader, scan, { attestation, manifest, commitFrameNumber: 5 });
  assert.deepEqual(shrunk.pages.map(page => page.frameNumber), [5]);
  const missing = await planExport(databaseHeader, scan, { attestation, manifest, commitFrameNumber: 6 });
  assert.deepEqual(missing.diagnostic, diagnostic('MISSING_PAGE', 'output', { offset: 512, length: 512 }));
  const latest = await planExport(databaseHeader, scan, { attestation });
  assert.deepEqual(latest.pages.map(page => page.frameNumber), [6, 7, 8]);
});

test('replacement lookup uses the selected boundary and commit size, including truncation', async () => {
  const scan = capture([[1, 0], [1, 0], [2, 3], [1, 1], [1, 0]]);
  const calls = [];
  const revisionIndex = {
    lookup(page, boundary) {
      calls.push([page, boundary]);
      if (page === 1) return scan.frames[boundary === 3 ? 1 : 3];
      return page === 2 ? scan.frames[2] : null;
    },
    baseEligible: () => true,
  };
  const walBytes = Buffer.alloc(scan.validEnd);
  for (const { frameNumber, payloadSpan: { offset, length } } of scan.frames) {
    walBytes.fill(frameNumber, offset, offset + length);
  }
  const sources = { wal: source(walBytes), database: source(Buffer.alloc(1536, 9)) };
  const latest = await plan(scan, revisionIndex);
  const historical = await plan(scan, revisionIndex, { commitFrameNumber: 3, manifest });
  assert.deepEqual(calls, [[1, 4], [1, 3], [2, 3], [3, 3]]);
  assert.deepEqual(latest.pages.map(page => page.frameNumber), [4]);
  assert.deepEqual(historical.pages.map(page => page.frameNumber), [2, 3, null]);
  assert.deepEqual(historical.evidence, { level: 'manifest', attestation, manifest });
  for (const [result, values] of [[latest, [4]], [historical, [2, 3, 9]]]) {
    const chunks = [];
    await emitSnapshot(result, sources, collectingSink(chunks));
    assert.deepEqual(Buffer.concat(chunks),
      Buffer.concat(values.map(value => Buffer.alloc(pageSize, value))));
  }
});

test('blocks unsupported boundaries and missing pages, including discarded base pages', async () => {
  const scan = capture([[1, 3], [1, 1], [1, 3], [2, 0]]);
  const index = {
    lookup: (page, boundary) => page === 1 ? scan.frames[boundary - 1] : null,
    baseEligible: (page, boundary) => boundary < 2 || page === 1,
  };
  assert.deepEqual((await plan(scan, index, { commitFrameNumber: 1 })).diagnostic,
    diagnostic('EVIDENCE_REQUIRED', null));
  assert.deepEqual((await plan(scan, index, {
    commitFrameNumber: 1, manifest: { ...manifest, baselineCaptureMethod: ' ' },
  })).diagnostic, diagnostic('EVIDENCE_REQUIRED', null));
  for (const input of [await plan(scan, index, { commitFrameNumber: 4 }), await plan(capture([]), index)]) {
    assert.equal(input.commit, null);
    assert.deepEqual(input.diagnostic, diagnostic('COMMIT_NOT_FOUND', null));
  }
  const missing = diagnostic('MISSING_PAGE', 'output', { offset: 512, length: 512 });
  assert.deepEqual((await plan(scan, index)).diagnostic, missing);
  const future = { ...index, lookup: page => page === 2 ? scan.frames[3] : index.lookup(page, 3) };
  assert.deepEqual((await plan(scan, future)).diagnostic, missing);
  const input = capture([[1, 2]]);
  const fallback = { lookup: page => page === 1 ? input.frames[0] : null, baseEligible: () => true };
  assert.equal((await plan(input, fallback, { budgets: { maxOutputBytes: 1024 } })).status, 'ready');
  const effectiveCount = await planExport({ ...databaseHeader, pageCount: 1, physicalPageCount: 3 }, input, {
    attestation, revisionIndex: fallback,
  });
  assert.deepEqual(effectiveCount.diagnostic, missing);
});

test('blocks unsafe sizes and budget exhaustion before accessing revisions', async () => {
  const index = { lookup() { assert.fail('unexpected lookup'); } };
  for (const size of [0, -1, 1.5, 0xffffffff, Number.MAX_SAFE_INTEGER + 1]) {
    const scan = capture([[1, 1]]);
    scan.commits[0].databaseSize = size;
    assert.equal((await plan(scan, index)).diagnostic.code, 'UNSAFE_RANGE');
  }
  const scan = capture([[1, 1]]);
  for (const budgets of [{ maxOutputBytes: 511 }, { maxOutputBytes: -1 },
    { maxFrames: 0 }, { maxWalBytes: scan.validEnd - 1 }, { maxInspectionBytes: Infinity }]) {
    assert.equal((await plan(scan, index, { budgets })).diagnostic.code, 'BUDGET_EXCEEDED');
  }
  assert.equal((await plan({ ...scan, diagnostic: { code: 'BUDGET_EXCEEDED' } }, index))
    .diagnostic.code, 'BUDGET_EXCEEDED');
});

async function twoPagePlan() {
  const scan = capture([[1, 2]]);
  return plan(scan, {
    lookup: page => page === 1 ? scan.frames[0] : null,
    baseEligible: () => true,
  });
}

test('emission counts bytes accepted by a sink that transfers each page buffer', async () => {
  const result = await twoPagePlan();
  const input = value => ({ length: 1024, async read(offset, length) {
    return new Uint8Array(length).fill(value);
  } });
  const chunks = [];
  const sink = { async write(bytes) {
    chunks.push(structuredClone(bytes, { transfer: [bytes.buffer] }));
    assert.equal(bytes.byteLength, 0);
  } };
  assert.deepEqual(await emitSnapshot(result, { wal: input(1), database: input(2) }, sink),
    { version: 1, bytesWritten: 1024, pagesWritten: 2 });
  assert.deepEqual(Buffer.concat(chunks), Buffer.concat([Buffer.alloc(512, 1), Buffer.alloc(512, 2)]));
});

test('emission stops on post-planning read failures and reports exact missing spans', async () => {
  const result = await twoPagePlan();
  const wal = source(Buffer.alloc(568, 1));
  for (const [database, code, span] of [
    [source(Buffer.alloc(700)), 'SHORT_READ', { offset: 700, length: 324 }],
    [{ length: 1024, async read() { return Buffer.alloc(511); } },
      'SHORT_READ', { offset: 1023, length: 1 }],
    [{ length: 1024, async read() { throw new Error('\x1b[31m'); } },
      'READ_FAILED', { offset: 512, length: 512 }],
  ]) {
    const chunks = [];
    await assert.rejects(emitSnapshot(result, { database, wal }, collectingSink(chunks)),
      rejectsWith(code, 'database', span));
    assert.equal(chunks.length, 1);
  }
});

test('sink failure identifies the attempted output span and awaits backpressure', async () => {
  const result = await twoPagePlan();
  const calls = [];
  const wal = source(Buffer.alloc(568, 1));
  const database = { length: 1024, async read() {
    calls.push('read base');
    return Buffer.alloc(512, 2);
  } };
  const sink = { async write(bytes) {
    calls.push('write ' + bytes[0]);
    await Promise.resolve();
    if (bytes[0] === 2) throw new Error('<unsafe>\n');
    calls.push('accepted');
  } };
  await assert.rejects(emitSnapshot(result, { database, wal }, sink),
    rejectsWith('WRITE_FAILED', 'output', { offset: 512, length: 512 }));
  assert.deepEqual(calls, ['write 1', 'accepted', 'read base', 'write 2']);
});

test('cancellation wins during planning, reads and writes, including the last write', async () => {
  const scan = capture([[1, 1]]);
  const planning = new AbortController();
  await assert.rejects(plan(scan, {
    lookup() { planning.abort(); return scan.frames[0]; },
  }, { signal: planning.signal }), rejectsWith('CANCELLED', null));

  const result = await twoPagePlan();
  for (const failure of ['pre-aborted', 'read', 'write']) {
    const controller = new AbortController();
    if (failure === 'pre-aborted') controller.abort();
    let writes = 0;
    const wal = source(Buffer.alloc(568));
    const database = { length: 1024, async read(offset, length, { signal }) {
      assert.equal(signal, controller.signal);
      if (failure === 'read') {
        controller.abort();
        throw new Error('read failed');
      }
      return Buffer.alloc(length);
    } };
    const sink = { async write(bytes, { signal }) {
      assert.equal(signal, controller.signal);
      if (++writes === 2) controller.abort();
    } };
    await assert.rejects(emitSnapshot(result, { database, wal }, sink, { signal: controller.signal }),
      rejectsWith('CANCELLED', null));
    assert.equal(writes, ['pre-aborted', 'read', 'write'].indexOf(failure));
  }
});
