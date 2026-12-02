import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';
import { runBenchmark } from '../../benchmark.mjs';

test('benchmark verifies both paths and emits one metrics record under read-only permission', async t => {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  let result;
  try {
    const { stdout, stderr } = await promisify(execFile)(process.execPath, [
      '--permission', '--allow-fs-read=' + root, 'benchmark.mjs',
    ], { cwd: root, timeout: 30_000 });
    assert.equal(stderr, '');
    const lines = stdout.trimEnd().split(/\r?\n/);
    assert.equal(lines.length, 1);
    result = JSON.parse(lines[0]);
  } catch (error) {
    if (error.code !== 'EPERM' || error.syscall !== 'spawn') throw error;
    t.diagnostic('Host disallows child processes. Checking benchmark metrics in process.');
    result = await runBenchmark();
  }
  for (const metrics of [result, result.baseline]) {
    for (const key of ['verifiedExportMiBPerSecond', 'analysisMiBPerSecond', 'exportMiBPerSecond',
      'meanAnalysisMs', 'meanPlanningMs', 'meanExportMs', 'meanLatencyMs', 'p95LatencyMs']) {
      assert.ok(Number.isFinite(metrics[key]) && metrics[key] > 0, key);
    }
  }
  assert.ok(Number.isFinite(result.peakRssMiB) && result.peakRssMiB > 0);
  assert.equal(result.thresholdMiBPerSecond, 20);
  assert.equal(result.thresholdMet, true);
  assert.ok(result.verifiedExportMiBPerSecond >= 20);
  assert.equal(result.warmups, 3);
  assert.equal(result.trials, 15);
  const fixture = JSON.parse(await readFile(new URL('../../fixtures/queue-reference.json', import.meta.url)));
  assert.equal(result.imageSha256, fixture.cases.replaced.imageSha256);
  assert.equal(result.rowSha256, fixture.cases.replaced.reference.rowSha256);
});
