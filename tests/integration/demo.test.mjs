import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import { runCli } from '../../bin/cli.mjs';
import { startServer } from '../../src/node/server.mjs';
import { readQueueReference, sha256 } from '../../scripts/oracle.mjs';

test('demo serves the digest-bound queue and decides the fate of job 42 within 30 seconds', { timeout: 30_000 }, async t => {
  const start = performance.now();
  let output = '';
  let errors = '';
  const streams = {
    stdout: { write: text => { output += text; } },
    stderr: { write: text => { errors += text; } },
  };
  let running;
  assert.equal(await runCli(['demo', '--no-open'], {
    ...streams,
    async serve(options) {
      assert.equal(options.browser, false);
      running = await startServer(options);
      t.after(() => running.server.close());
      return running;
    },
  }), 0);
  assert.match(output, /^Workbench  http:\/\/127\.0\.0\.1:\d+\/#demo\r?\n$/);
  assert.equal(errors, '');
  const request = async path => {
    const response = await fetch(new URL(path, running.url), { signal: t.signal });
    assert.equal(response.status, 200);
    return response;
  };
  const html = await (await request('/')).text();
  assert.match(html, /id="job"/);
  const [record, database, wal, routes] = await Promise.all([
    request('/capture/queue.json').then(response => response.json()),
    request('/capture/queue.sqlite').then(async response => Buffer.from(await response.arrayBuffer())),
    request('/capture/queue.sqlite-wal').then(async response => Buffer.from(await response.arrayBuffer())),
    request('/capture/runtime.json').then(response => response.json()),
  ]);
  assert.ok(routes.includes('/analysis/scan.mjs'));
  assert.equal(sha256(database), record.manifest.databaseSha256);
  assert.equal(sha256(wal), record.manifest.walSha256);

  const dir = await mkdtemp(join(tmpdir(), 'wal-proof-demo-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const databasePath = join(dir, 'database.bin');
  const walPath = join(dir, 'wal.bin');
  const imagePath = join(dir, 'demo.sqlite');
  await Promise.all([writeFile(databasePath, database), writeFile(walPath, wal)]);
  output = '';
  assert.equal(await runCli(['export', '--database', databasePath, '--wal', walPath,
    '--output', imagePath, '--attest', '--json'], streams), 0, errors);
  const result = JSON.parse(output);
  assert.equal(result.plan.commit.frameNumber, record.commitFrameNumber);
  const expected = JSON.parse(await readFile(new URL('../../fixtures/queue-reference.json', import.meta.url)));
  const oracle = readQueueReference(imagePath);
  assert.deepEqual(oracle, expected.demoReference);
  assert.deepEqual(oracle.job, record.job);
  assert.deepEqual(oracle.job, { id: 42, name: 'rebuild-index', state: 'completed', attempts: 2 });
  const image = await readFile(imagePath);
  for (const [i, span] of result.plan.pages.entries()) {
    const bytes = span.source === 'wal' ? wal : database;
    assert.equal(span.pageNumber, i + 1);
    assert.equal(span.length, result.plan.pageSize);
    assert.equal(span.offset, span.source === 'wal'
      ? 32 + (span.frameNumber - 1) * (span.length + 24) + 24 : i * span.length);
    assert.deepEqual(image.subarray(i * span.length, (i + 1) * span.length),
      bytes.subarray(span.offset, span.offset + span.length));
  }
  const elapsed = performance.now() - start;
  assert.ok(elapsed < 30_000);
  t.diagnostic('Verified demo decision in ' + elapsed.toFixed(1) + ' ms');
});
