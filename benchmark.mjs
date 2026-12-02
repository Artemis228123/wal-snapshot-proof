import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { arch, cpus, platform, release, totalmem } from 'node:os';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { readDatabaseHeader } from './src/core/database.mjs';
import { scanWal } from './src/analysis/scan.mjs';
import { planExport } from './src/export/plan.mjs';
import { emitSnapshot } from './src/export/emit.mjs';

const MiB = 1024 ** 2;
const warmups = 3;
const trials = 15;
const thresholdMiBPerSecond = 20;
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const source = bytes => ({
  length: bytes.length,
  async read(offset, length) {
    return bytes.subarray(offset, offset + length);
  },
});

// Deliberately search the validated frame sequence for each output page.
// A committed shrink clears earlier revisions and permanently disqualifies base.
function fullFrameRescan({ frames }) {
  return {
    lookup(pageNumber, boundary) {
      let revision = null;
      for (const frame of frames) {
        if (frame.frameNumber > boundary) break;
        if (frame.pageNumber === pageNumber) revision = frame;
        if (frame.databaseSize !== 0 && frame.databaseSize < pageNumber) revision = null;
      }
      return revision;
    },
    baseEligible(pageNumber, boundary) {
      return !frames.some(frame => frame.frameNumber <= boundary &&
        frame.databaseSize !== 0 && frame.databaseSize < pageNumber);
    },
  };
}

async function measure(sources, expected, baseline) {
  const start = performance.now();
  const header = await readDatabaseHeader(sources.database);
  const scan = await scanWal(sources.wal, { pageSize: header.pageSize });
  const analyzed = performance.now();
  const plan = await planExport(header, scan, {
    attestation: { stableMatchedPair: true },
    revisionIndex: baseline ? fullFrameRescan(scan) : undefined,
  });
  assert.equal(plan.status, 'ready');
  assert.equal(plan.commit.frameNumber, expected.commitFrameNumber);
  const planned = performance.now();
  const hash = createHash('sha256');
  const result = await emitSnapshot(plan, sources, { async write(bytes) { hash.update(bytes); } });
  assert.equal(result.bytesWritten, expected.outputBytes);
  assert.equal(hash.digest('hex'), expected.imageSha256);
  const end = performance.now();
  return { analysisMs: analyzed - start, planningMs: planned - analyzed,
    exportMs: end - planned, latencyMs: end - start };
}

const sum = (samples, field) => samples.reduce((total, sample) => total + sample[field], 0);
const rate = (bytes, samples, field) => (bytes / MiB) * samples.length * 1000 / sum(samples, field);
function summarize(samples, walBytes, outputBytes) {
  const latencies = samples.map(sample => sample.latencyMs).sort((a, b) => a - b);
  return {
    verifiedExportMiBPerSecond: rate(outputBytes, samples, 'latencyMs'),
    analysisMiBPerSecond: rate(walBytes, samples, 'analysisMs'),
    exportMiBPerSecond: rate(outputBytes, samples, 'exportMs'),
    meanAnalysisMs: sum(samples, 'analysisMs') / samples.length,
    meanPlanningMs: sum(samples, 'planningMs') / samples.length,
    meanExportMs: sum(samples, 'exportMs') / samples.length,
    meanLatencyMs: sum(samples, 'latencyMs') / samples.length,
    p95LatencyMs: latencies[Math.ceil(latencies.length * 0.95) - 1],
  };
}

export async function runBenchmark() {
  const [description, database, wal] = await Promise.all(
    ['queue-reference.json', 'queue-base.bin', 'queue-wal.bin']
      .map(name => readFile(new URL('./fixtures/' + name, import.meta.url))),
  );
  const fixture = JSON.parse(description);
  assert.equal(sha256(database), fixture.databaseSha256);
  assert.equal(sha256(wal), fixture.walSha256);
  const expected = fixture.cases.replaced;
  const sources = { database: source(database), wal: source(wal.subarray(0, expected.walBytes)) };
  const indexed = [];
  const baseline = [];
  for (let trial = -warmups; trial < trials; trial++) {
    for (const rescan of trial % 2 === 0 ? [false, true] : [true, false]) {
      const result = await measure(sources, expected, rescan);
      if (trial >= 0) (rescan ? baseline : indexed).push(result);
    }
  }
  const result = summarize(indexed, expected.walBytes, expected.outputBytes);
  return {
    ...result,
    baseline: summarize(baseline, expected.walBytes, expected.outputBytes),
    peakRssMiB: process.resourceUsage().maxRSS / 1024,
    thresholdMiBPerSecond,
    thresholdMet: result.verifiedExportMiBPerSecond >= thresholdMiBPerSecond,
    warmups, trials, databaseBytes: database.length, walBytes: expected.walBytes,
    outputBytes: expected.outputBytes, commitFrameNumber: expected.commitFrameNumber,
    imageSha256: expected.imageSha256, rowSha256: expected.reference.rowSha256,
    host: { platform: platform(), release: release(), arch: arch(), cpu: cpus()[0]?.model,
      logicalCpus: cpus().length, memoryMiB: totalmem() / MiB, node: process.version },
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    console.log(JSON.stringify(await runBenchmark()));
  } catch {
    console.error('Benchmark failed while reading or verifying the frozen capture.');
    process.exitCode = 1;
  }
}
