import assert from 'node:assert/strict';
import test from 'node:test';
import { buildRevisionIndex } from '../../src/analysis/revisions.mjs';
import { frameSpans } from '../../src/core/wal.mjs';
import { corruptScan, pendingScan } from '../contracts/v1.mjs';

function history(writes) {
  const frames = [];
  const commits = [];
  for (const [index, [pageNumber, databaseSize = 0]] of writes.entries()) {
    const frameNumber = index + 1;
    const { frameSpan, payloadSpan } = frameSpans(frameNumber, 512);
    frames.push({ pageNumber, frameNumber, databaseSize, frameSpan, payloadSpan });
    if (databaseSize) commits.push({ frameNumber, databaseSize });
  }
  return { frames, commits };
}

test('includes marker frames and selects the last repeated write through each commit', () => {
  const scan = history([[2], [2, 4], [1], [2], [1, 4], [2]]);
  const index = buildRevisionIndex(scan);
  assert.equal(index.lookup(2, 2), scan.frames[1]);
  assert.equal(index.lookup(2, 5), scan.frames[3]);
  assert.equal(index.lookup(1, 2), null);
  assert.equal(index.lookup(1, 5), scan.frames[4]);
  assert.equal(index.lookup(2, 6), null);
  assert.equal(index.baseEligible(3, 5), true);
  assert.equal(index.baseEligible(3, 6), false);
});

test('discards revisions and base pages at committed size boundaries across regrowth', () => {
  const scan = history([
    [4, 5], [5], [4], [1, 2], [1, 5], [4, 5], [1, 3], [5, 5], [1, 6],
  ]);
  const index = buildRevisionIndex(scan);
  assert.equal(index.lookup(4, 1), scan.frames[0]);
  assert.equal(index.baseEligible(5, 1), true);
  assert.equal(index.baseEligible(6, 9), false);
  assert.equal(index.lookup(4, 4), null);
  assert.equal(index.lookup(4, 5), null);
  assert.equal(index.lookup(5, 5), null);
  assert.equal(index.baseEligible(5, 5), false);
  assert.equal(index.baseEligible(2, 5), true);
  assert.equal(index.lookup(4, 6), scan.frames[5]);
  assert.equal(index.lookup(4, 8), null);
  assert.equal(index.lookup(5, 8), scan.frames[7]);
  assert.equal(index.baseEligible(5, 8), false);
});

test('keeps the validated commit usable with either a pending or rejected tail', () => {
  for (const scan of [pendingScan, corruptScan]) {
    const index = buildRevisionIndex(scan);
    assert.equal(index.lookup(1, 1), scan.frames[0]);
    assert.equal(index.lookup(2, 1), null);
    assert.equal(index.baseEligible(2, 1), true);
  }
  const index = buildRevisionIndex(history([[1]]));
  assert.equal(index.lookup(1, 1), null);
  assert.equal(index.baseEligible(1, 1), false);
});
