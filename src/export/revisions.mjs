export function buildRevisionIndex({ frames, commits }) {
  const revisions = new Map();
  const boundaries = new Map();
  const lastFrame = commits.at(-1)?.frameNumber ?? 0;
  for (const frame of frames) {
    if (frame.frameNumber > lastFrame) break;
    let history = revisions.get(frame.pageNumber);
    if (!history) {
      history = [];
      revisions.set(frame.pageNumber, history);
    }
    history.push(frame);
  }

  // Each subtree stores the smallest committed database size in its range.
  // This lets a lookup skip entire ranges that could not discard the page.
  const leafCount = 2 ** Math.ceil(Math.log2(Math.max(1, commits.length)));
  const minimumSizes = new Float64Array(2 * leafCount).fill(Infinity);
  for (const [ordinal, commit] of commits.entries()) {
    boundaries.set(commit.frameNumber, ordinal);
    minimumSizes[leafCount + ordinal] = commit.databaseSize;
  }
  for (let node = leafCount - 1; node > 0; node--) {
    minimumSizes[node] = Math.min(minimumSizes[2 * node], minimumSizes[2 * node + 1]);
  }

  function latestDiscard(pageNumber, ordinal, node = 1, first = 0, end = leafCount) {
    if (first > ordinal || minimumSizes[node] >= pageNumber) return -1;
    if (end - first === 1) return first;
    const middle = (first + end) / 2;
    const right = latestDiscard(pageNumber, ordinal, 2 * node + 1, middle, end);
    return right >= 0 ? right : latestDiscard(pageNumber, ordinal, 2 * node, first, middle);
  }

  return {
    lookup(pageNumber, commitFrameNumber) {
      const ordinal = boundaries.get(commitFrameNumber);
      const history = revisions.get(pageNumber);
      if (ordinal === undefined || !history) return null;

      let first = 0;
      let end = history.length;
      while (first < end) {
        const middle = first + Math.floor((end - first) / 2);
        if (history[middle].frameNumber <= commitFrameNumber) first = middle + 1;
        else end = middle;
      }
      const revision = history[first - 1];
      if (!revision) return null;

      // A commit that discards the page also discards writes in its own transaction.
      const discard = latestDiscard(pageNumber, ordinal);
      return discard < 0 || revision.frameNumber > commits[discard].frameNumber ? revision : null;
    },

    baseEligible(pageNumber, commitFrameNumber) {
      const ordinal = boundaries.get(commitFrameNumber);
      return Number.isInteger(pageNumber) && pageNumber > 0 && ordinal !== undefined &&
        latestDiscard(pageNumber, ordinal) < 0;
    },
  };
}
