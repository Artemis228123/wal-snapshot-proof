import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { runCli } from '../../bin/cli.mjs';
import { makeDemoCapture } from '../../src/node/demo.mjs';
import { DiagnosticError, checkCancelled } from '../../src/core/contracts.mjs';
import { makeDatabaseBytes, makeWalBytes, corruptScan, readyPlan, evidenceBlockedPlan } from '../contracts/v1.mjs';

async function captures(testContext, database = makeDatabaseBytes(), wal = makeWalBytes(512, true, 'corrupt')) {
  const directory = await mkdtemp(join(tmpdir(), 'wal-cli-test-'));
  testContext.after(() => rm(directory, { recursive: true, force: true }));
  const names = ['capture.sqlite', 'custom.wal'];
  const paths = names.map(name => join(directory, name));
  await Promise.all([writeFile(paths[0], database), writeFile(paths[1], wal)]);
  return { directory, names, pair: ['--database', paths[0], '--wal', paths[1]], output: join(directory, 'snapshot.sqlite') };
}

async function invoke(args, options) {
  let out = '';
  let err = '';
  const code = await runCli(args, { stdout: { write: text => out += text }, stderr: { write: text => err += text }, ...options });
  return { code, out, err };
}

const modules = {
  async readDatabaseHeader(source) {
    assert.equal(new TextDecoder().decode(await source.read(0, 6)), 'SQLite');
    return { pageSize: 512, pageCount: 2 };
  },
  async scanWal(source, { pageSize }) {
    assert.equal((await source.read(0, 4))[0], 0x37);
    assert.equal(pageSize, 512);
    return corruptScan;
  },
  planExport(database, scan, { attestation }) {
    assert.equal(scan, corruptScan);
    return attestation ? readyPlan : evidenceBlockedPlan;
  },
  async emitSnapshot(plan, sources, sink, { signal }) {
    for (const { source, offset, length } of plan.pages) {
      await sink.write(await sources[source].read(offset, length, { signal }), { signal });
    }
    return { bytesWritten: plan.outputBytes, pagesWritten: plan.pages.length };
  },
};

test('inspect reports the validated commit, structural evidence and rejected span', async t => {
  const { pair } = await captures(t);
  const result = await invoke(['inspect', ...pair, '--json'], { modules });
  assert.equal(result.code, 0);
  assert.equal(result.err, '');
  const report = JSON.parse(result.out);
  assert.deepEqual(report.selectedCommit, corruptScan.commits[0]);
  assert.deepEqual(report.firstRejectedRange, { offset: 584, length: 8 });
  assert.equal(report.evidence.level, 'structural');
  assert.equal(report.plan, null);
  const human = await invoke(['inspect', ...pair, '--attest'], { modules });
  assert.match(human.out, /frame 1.*2 pages/);
  assert.match(human.out, /attested/);
  assert.match(human.out, /\[584, 592\)/);
  assert.equal((await invoke(['inspect', ...pair, '--commit', '0'], { modules })).code, 2);
});

test('export gates evidence and publishes one complete hashed image exclusively', async t => {
  const { pair, output, directory, names } = await captures(t);
  const command = ['export', ...pair, '--output', output];
  const blocked = await invoke(command, { modules });
  assert.equal(blocked.code, 1);
  assert.match(blocked.err, /EVIDENCE_REQUIRED/);
  assert.deepEqual((await readdir(directory)).sort(), names);
  const result = await invoke([...command, '--attest', '--json'], { modules });
  assert.equal(result.code, 0);
  const bytes = await readFile(output);
  assert.equal(bytes.length, 1024);
  assert.equal(JSON.parse(result.out).sha256, createHash('sha256').update(bytes).digest('hex'));
  await writeFile(output, 'keep me');
  assert.equal((await invoke([...command, '--attest'], { modules })).code, 1);
  assert.equal(await readFile(output, 'utf8'), 'keep me');
  assert.deepEqual((await readdir(directory)).sort(), [...names, 'snapshot.sqlite'].sort());
});

test('partial emission rolls back on failed reads and cancellation', async t => {
  const { pair, output, directory, names } = await captures(t);
  for (const cancel of [false, true]) {
    const controller = new AbortController();
    const result = await invoke(['export', ...pair, '--output', output, '--attest'], {
      signal: controller.signal,
      modules: {
        ...modules,
        async emitSnapshot(plan, sources, sink, { signal }) {
          await sink.write(new Uint8Array(512));
          if (cancel) controller.abort();
          checkCancelled(signal);
          throw new DiagnosticError('READ_FAILED', 'database', { offset: 512, length: 512 });
        },
      },
    });
    assert.equal(result.code, 1);
    assert.match(result.err, cancel ? /CANCELLED/ : /READ_FAILED.*\[512, 1024\)/);
    assert.deepEqual((await readdir(directory)).sort(), names);
  }
});

test('invocation-bound modules export a real SQLite image and gate historical snapshots', async t => {
  const demo = await makeDemoCapture();
  const { pair, output } = await captures(t, demo.database, demo.wal);
  const analysis = await invoke(['inspect', ...pair, '--json']);
  assert.equal(analysis.code, 0, analysis.err);
  const { selectedCommit, scan } = JSON.parse(analysis.out);
  assert.equal(selectedCommit.frameNumber, demo.commitFrameNumber);
  assert.equal(scan.status, 'corrupt');
  assert.equal(scan.pendingFrameCount, 1);

  const historical = ['export', ...pair, '--attest', '--commit', String(scan.commits[0].frameNumber)];
  const historicalOutput = [...historical, '--output', output + '.old'];
  for (const trustedCaptures of [[], [{ ...demo.manifest, walSha256: '0'.repeat(64) }]]) {
    const blocked = await invoke(historicalOutput, { trustedCaptures });
    assert.equal(blocked.code, 1);
    assert.match(blocked.err, /EVIDENCE_REQUIRED/);
  }
  assert.equal((await invoke(historicalOutput, { trustedCaptures: [demo.manifest] })).code, 0);
  const bundled = await invoke([...historical, '--output', output + '.bundled']);
  assert.equal(bundled.code, 0, bundled.err);

  const exported = await invoke(['export', ...pair, '--output', output, '--attest']);
  assert.equal(exported.code, 0, exported.err);
  const sqlite = new DatabaseSync(output, { readOnly: true });
  try {
    assert.equal(sqlite.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    assert.deepEqual({ ...sqlite.prepare('SELECT * FROM jobs WHERE id = 42').get() }, demo.job);
  } finally {
    sqlite.close();
  }
});
