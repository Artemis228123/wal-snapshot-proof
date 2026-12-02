import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createRequests, exportGate, frameSelection, pageMap, visibleFrames } from '../../src/ui/model.mjs';
import { queue } from '../../src/ui/queue-demo.mjs';
import { createWorkerHandler } from '../../src/ui/worker.mjs';
import { makeWorkerExportExamples } from '../contracts/v1.mjs';

function harness() {
  const messages = new Map();
  const send = createWorkerHandler((reply, transfer) => {
    assert(!messages.has(reply.id), 'each request has a single terminal reply');
    messages.set(reply.id, structuredClone(reply, { transfer }));
  });
  return {
    async request(message) {
      await send(structuredClone({ version: 1, ...message }));
      return messages.get(message.id);
    },
  };
}

const examples = makeWorkerExportExamples();
const bundled = {
  type: 'analyze',
  database: new Blob([Buffer.from(queue.database, 'base64')]),
  wal: new Blob([Buffer.from(queue.wal, 'base64')]),
  attestation: { stableMatchedPair: true },
};

test('analyze, inspect and export follow contract vectors with exact bytes and offsets', async () => {
  const worker = harness();
  const { analyze, request, reply } = examples.ready;
  const report = (await worker.request(analyze)).result;
  assert.equal(report.scan.status, 'pending');
  assert.deepEqual(report.plan, reply.result.plan);
  const captureId = analyze.id;
  const bytes = await worker.request({ id: 20, type: 'inspect', captureId, source: 'wal', offset: 56, length: 16 });
  assert.equal(bytes.result.captureId, captureId);
  assert.deepEqual(bytes.result.span, { offset: 56, length: 16 });
  assert.deepEqual(new Uint8Array(bytes.result.bytes), new Uint8Array(16).fill(41));
  const downloaded = await worker.request(request);
  assert.equal(downloaded.result.snapshot.type, 'application/octet-stream');
  assert.equal(downloaded.result.bytesWritten, 1024);
  assert.deepEqual(await downloaded.result.snapshot.arrayBuffer(), await reply.result.snapshot.arrayBuffer());
});

test('worker blocks unverified evidence, stale captures, and over-budget inspection', async () => {
  const worker = harness();
  const blocked = examples.evidenceBlocked;
  const analyze = { ...blocked.analyze, budgets: { maxInspectionBytes: 8 } };
  const report = (await worker.request(analyze)).result;
  assert.equal(exportGate(report, 1).allowed, false);
  assert.deepEqual(await worker.request(blocked.request), blocked.reply);
  const fields = { type: 'inspect', captureId: 10, source: 'wal', offset: 0, length: 9 };
  assert.equal((await worker.request({ ...fields, id: 12 })).diagnostic.code, 'BUDGET_EXCEEDED');
  await worker.request({ ...analyze, id: 13 });
  assert.equal((await worker.request({ ...fields, id: 14 })).diagnostic.code, 'CAPTURE_NOT_FOUND');
});

test('worker cancels export before it can publish a snapshot', async () => {
  const worker = harness();
  const example = examples.cancelled;
  await worker.request(example.analyze);
  const pending = worker.request(example.request);
  assert.deepEqual(await worker.request(example.cancel), example.acknowledgement);
  assert.deepEqual(await pending, example.reply);
});

test('real queue capture verifies both digests and gates earlier commits', async () => {
  const worker = harness();
  const report = (await worker.request({ ...bundled, id: 0 })).result;
  const first = report.scan.commits[0].frameNumber;
  assert.equal(report.scan.commits.length, 3);
  assert.equal(report.plan.evidence.level, 'manifest');
  assert.equal(exportGate(report, first).allowed, true);
  const result = (await worker.request({ id: 1, type: 'export', captureId: 0, commitFrameNumber: first })).result;
  assert.equal(result.plan.commit.frameNumber, first);
  const directory = await mkdtemp(join(tmpdir(), 'wal-workbench-'));
  try {
    const path = join(directory, 'snapshot.sqlite');
    await writeFile(path, new Uint8Array(await result.snapshot.arrayBuffer()));
    const oracle = new DatabaseSync(path, { readOnly: true });
    try {
      assert.equal(oracle.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
      const rows = oracle.prepare('SELECT * FROM jobs ORDER BY id').all().map(row => ({ ...row }));
      assert.deepEqual(rows, queue.evidence[0].jobs);
    } finally {
      oracle.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
  const modified = new Uint8Array(await bundled.database.arrayBuffer());
  modified[511] ^= 1;
  const untrusted = (await worker.request({ ...bundled, id: 2, database: new Blob([modified]), manifest: queue.manifest })).result;
  assert.equal(untrusted.plan.evidence.level, 'attested');
  assert.equal(exportGate(untrusted, first).allowed, false);
  const error = await worker.request({ id: 3, type: 'export', captureId: 2, commitFrameNumber: first });
  assert.equal(error.diagnostic.code, 'EVIDENCE_REQUIRED');
});

test('physical filters, page searches, and frame selections share exact source spans', async () => {
  const worker = harness();
  const report = (await worker.request(examples.ready.analyze)).result;
  assert.deepEqual(visibleFrames(report.scan, 'all').map(frame => frame.frameNumber), [1, 2]);
  assert.deepEqual(visibleFrames(report.scan, 'pending').map(frame => frame.frameNumber), [2]);
  assert.deepEqual(visibleFrames(report.scan, '1').map(frame => frame.frameNumber), [1]);
  assert.deepEqual(visibleFrames(report.scan, '3'), []);
  const { pages } = pageMap(report, 1, '');
  assert.deepEqual(pages[0].selection, frameSelection(report.scan.frames[0]));
  assert.equal(frameSelection(report.scan.frames[0], 'header').offset, 32);
  assert.deepEqual(pageMap(report, 1, 'Page 2').pages[0].selection, {
    source: 'database', pageNumber: 2, offset: 512, length: 512,
  });
  assert.deepEqual(pageMap(report, 1, '99').pages, []);
});

test('request controller suppresses superseded, cancelled and wrong-version results', () => {
  const sent = [];
  let receive;
  const requests = createRequests({
    addEventListener(type, listener) { if (type === 'message') receive = listener; },
    postMessage(message) { sent.push(message); },
  });
  const calls = [];
  const callback = message => calls.push(message.id);
  requests.send('inspect', 'inspect', {}, callback);
  requests.send('inspect', 'inspect', {}, callback);
  assert.deepEqual(sent.map(item => [item.id, item.type]), [[0, 'inspect'], [1, 'cancel'], [2, 'inspect']]);
  assert.equal(sent[1].targetId, 0);
  receive({ data: { version: 1, id: 0 } });
  receive({ data: { version: 2, id: 2 } });
  receive({ data: { version: 1, id: 2 } });
  requests.send('export', 'export', {}, callback);
  requests.cancel('export');
  receive({ data: { version: 1, id: 3 } });
  assert.deepEqual(calls, [2]);
});

test('intake, navigation, and inspector controls have accessible names in the HTML', async () => {
  const html = await readFile(new URL('../../src/ui/index.html', import.meta.url), 'utf8');
  for (const [id, name] of [['database', 'Database file'], ['wal', 'WAL file'],
    ['frames-next', 'Next frames'], ['pages-back', 'Previous pages'], ['bytes-next', 'Next bytes']]) {
    assert.match(html, new RegExp('id="' + id + '"[^>]+aria-label="' + name + '"'));
  }
  for (const [id, name] of [['filter', 'Commit filter'], ['zoom', 'Zoom'],
    ['search', 'Find page'], ['boundary', 'Snapshot boundary']]) {
    assert.match(html, new RegExp('for="' + id + '">' + name));
  }
  for (const name of ['Load queue demo', 'Analyze pair', 'Cancel operation', 'Frame header', 'Download snapshot']) {
    assert.match(html, new RegExp('<button[^>]+>' + name));
  }
  assert.match(html, /id="status" role="status"/);
  assert.match(html, /id="selection-label"[^>]+aria-live="polite"/);
});
