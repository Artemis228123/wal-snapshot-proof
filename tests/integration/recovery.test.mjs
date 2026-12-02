import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { runCli } from '../../bin/cli.mjs';
import { readQueueReference, sha256 } from '../../scripts/oracle.mjs';

const fixture = name => new URL('../../fixtures/' + name, import.meta.url);
const [description, database, wal] = await Promise.all(
  ['queue-reference.json', 'queue-base.bin', 'queue-wal.bin'].map(name => readFile(fixture(name))),
);
const manifest = JSON.parse(description);
const { clean, replaced, truncated } = manifest.cases;
const frameBytes = manifest.pageSize + 24;
const corrupt = Buffer.from(wal);
corrupt[replaced.walBytes + 24] ^= 1;
async function invoke(args) {
  let stdout = '';
  let stderr = '';
  const status = await runCli(args, {
    stdout: { write: text => { stdout += text; } },
    stderr: { write: text => { stderr += text; } },
  });
  assert.equal(status, 0, stderr);
  assert.equal(stderr, '');
  return JSON.parse(stdout);
}

function verifySpans(result, image, database, wal, pageSize) {
  assert.equal(result.plan.pages.length, image.length / pageSize);
  const revisions = new Map();
  for (let offset = 32, frameNumber = 1; frameNumber <= result.plan.commit.frameNumber;
    offset += pageSize + 24, frameNumber++) {
    const pageNumber = wal.readUInt32BE(offset);
    const databaseSize = wal.readUInt32BE(offset + 4);
    revisions.set(pageNumber, { frameNumber, offset: offset + 24 });
    if (databaseSize) {
      for (const page of revisions.keys()) if (page > databaseSize) revisions.delete(page);
    }
  }
  for (const [index, span] of result.plan.pages.entries()) {
    const pageNumber = index + 1;
    const outputOffset = index * pageSize;
    const revision = revisions.get(pageNumber);
    assert.deepEqual(span, revision ? {
      pageNumber, source: 'wal', length: pageSize, ...revision,
    } : {
      pageNumber, source: 'database', frameNumber: null, length: pageSize, offset: outputOffset,
    });
    const source = revision ? wal : database;
    assert.deepEqual(image.subarray(outputOffset, outputOffset + pageSize),
      source.subarray(span.offset, span.offset + span.length));
  }
}

test('frozen queue capture has the declared hashes and geometry', () => {
  assert.equal(database.length, manifest.databaseBytes);
  assert.equal(wal.length, manifest.walBytes);
  assert.equal(sha256(database), manifest.databaseSha256);
  assert.equal(sha256(wal), manifest.walSha256);
  assert.ok(truncated.outputBytes < replaced.outputBytes);
  assert.notEqual(clean.reference.rowSha256, replaced.reference.rowSha256);
});

for (const [name, input, expected, diagnostic] of [
  ['clean', wal.subarray(0, clean.walBytes), clean, null],
  ['torn', wal.subarray(0, replaced.walBytes + 5), replaced,
    { code: 'SHORT_READ', span: { offset: replaced.walBytes + 5, length: 19 } }],
  ['corrupt', corrupt, replaced,
    { code: 'WAL_FRAME_CHECKSUM', span: { offset: replaced.walBytes + 16, length: 8 } }],
  ['replaced-page', wal.subarray(0, replaced.walBytes), replaced, null],
  ['truncated', wal, truncated, null],
]) {
  test(name + ' CLI export matches the SQLite checkpoint, ordered rows and source spans', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'wal-proof-recovery-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const walPath = join(dir, 'capture.bin');
    const outputPath = join(dir, 'export.sqlite');
    await writeFile(walPath, input);
    const args = ['--database', fileURLToPath(fixture('queue-base.bin')), '--wal', walPath, '--attest', '--json'];
    const decision = await invoke(['inspect', ...args]);
    assert.equal(decision.selectedCommit.frameNumber, expected.commitFrameNumber);
    assert.equal(decision.scan.validEnd, expected.walBytes);
    assert.equal(decision.scan.diagnostic?.code ?? null, diagnostic?.code ?? null);
    assert.deepEqual(decision.firstRejectedRange, diagnostic?.span ?? null);
    const result = await invoke(['export', ...args, '--output', outputPath]);
    const image = await readFile(outputPath);
    assert.equal(result.sha256, expected.imageSha256);
    assert.equal(sha256(image), expected.imageSha256);
    assert.equal(image.length, expected.outputBytes);
    assert.equal(result.bytesWritten, expected.outputBytes);
    assert.deepEqual(result.plan, decision.plan);
    verifySpans(result, image, database, input, manifest.pageSize);
    assert.deepEqual(readQueueReference(outputPath), expected.reference);

    if (name === 'replaced-page') {
      const earlierPages = new Set(decision.scan.frames.slice(0, clean.commitFrameNumber).map(frame => frame.pageNumber));
      assert.ok(result.plan.pages.some(span => earlierPages.has(span.pageNumber) &&
        span.frameNumber > clean.commitFrameNumber &&
        span.offset === 32 + (span.frameNumber - 1) * frameBytes + 24));
    }
  });
}
