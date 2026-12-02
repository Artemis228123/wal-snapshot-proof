import { DEFAULT_BUDGETS, DiagnosticError, checkCancelled } from '../../core/contracts.mjs';
import { readExact, sourceLength } from '../../core/bytes.mjs';
import { MAX_PAGE_NUMBER } from '../../core/database.mjs';
import { readWalHeader, readWalFrameHeader, walChecksum } from '../../core/wal.mjs';

function limits(overrides) {
  const result = { ...DEFAULT_BUDGETS, ...overrides };
  if (Object.values(result).some(value => !Number.isSafeInteger(value) || value < 0)) {
    throw new DiagnosticError('BUDGET_EXCEEDED', null);
  }
  return result;
}

export async function scanWal(wal, { pageSize, budgets, signal } = {}) {
  checkCancelled(signal);
  const { maxWalBytes, maxFrames } = limits(budgets);
  const length = sourceLength(wal, 'wal');
  if (length > maxWalBytes) throw new DiagnosticError('BUDGET_EXCEEDED', 'wal');
  const report = { version: 1, status: 'no-commit', header: null, frames: [], commits: [],
    pendingFrameCount: 0, validEnd: 0, diagnostic: null };
  try {
    const header = await readWalHeader(wal, { signal });
    if (header.pageSize !== pageSize) {
      throw new DiagnosticError('WAL_GEOMETRY', 'wal', { offset: 8, length: 4 });
    }
    report.header = { pageSize, wordOrder: header.wordOrder, salts: header.salts };
    report.validEnd = 32;
    let seed = header.checksum;
    while (report.validEnd < length) {
      checkCancelled(signal);
      const frameNumber = report.frames.length + 1;
      if (frameNumber > maxFrames) throw new DiagnosticError('BUDGET_EXCEEDED', 'wal');
      const frame = await readWalFrameHeader(wal, frameNumber, pageSize, { signal });
      const { pageNumber, databaseSize, frameSpan, payloadSpan } = frame;
      function reject(code, field, length) {
        throw new DiagnosticError(code, 'wal', { offset: frameSpan.offset + field, length });
      }

      if (!pageNumber || pageNumber > MAX_PAGE_NUMBER) reject('WAL_FRAME_PAGE', 0, 4);
      if (databaseSize > MAX_PAGE_NUMBER) reject('WAL_FRAME_PAGE', 4, 4);
      if (frame.salts.some((salt, i) => salt !== header.salts[i])) reject('WAL_FRAME_SALT', 8, 8);
      const payload = await readExact(wal, payloadSpan.offset, pageSize, { kind: 'wal', signal });
      seed = walChecksum(payload, header.wordOrder, walChecksum(frame.checksumInput, header.wordOrder, seed));
      if (seed.some((word, i) => word !== frame.checksum[i])) reject('WAL_FRAME_CHECKSUM', 16, 8);
      report.frames.push({ frameNumber, pageNumber, databaseSize, frameSpan, payloadSpan });
      if (databaseSize) report.commits.push({ frameNumber, databaseSize });
      report.validEnd += frameSpan.length;
    }
  } catch (error) {
    if (!(error instanceof DiagnosticError) || ['CANCELLED', 'BUDGET_EXCEEDED'].includes(error.code)) throw error;
    report.diagnostic = error.toJSON();
  }
  checkCancelled(signal);
  const lastCommit = report.commits.at(-1);
  report.pendingFrameCount = report.frames.length - (lastCommit?.frameNumber ?? 0);
  if (report.diagnostic) report.status = 'corrupt';
  else if (report.pendingFrameCount) report.status = 'pending';
  else if (lastCommit) report.status = 'commit';
  return report;
}

export function planExport(database, scan, { commitFrameNumber, attestation = null, manifest = null, budgets, signal } = {}) {
  checkCancelled(signal);
  const { maxOutputBytes } = limits(budgets);
  const newest = scan.commits.at(-1);
  const commit = commitFrameNumber === undefined ? newest : scan.commits.find(item => item.frameNumber === commitFrameNumber);
  const evidence = { level: manifest ? 'manifest' : attestation?.stableMatchedPair ? 'attested' : 'structural', attestation, manifest };
  const blocked = (code, source = null, span = null) => ({
    version: 1, status: 'blocked', commit: commit ?? null, evidence, diagnostic: new DiagnosticError(code, source, span).toJSON(),
  });
  if (!commit) return blocked('COMMIT_NOT_FOUND');
  if (!attestation?.stableMatchedPair || (commit !== newest && !manifest)) return blocked('EVIDENCE_REQUIRED');
  const { pageSize } = database;
  const outputBytes = pageSize * commit.databaseSize;
  if (outputBytes > maxOutputBytes) throw new DiagnosticError('BUDGET_EXCEEDED', 'output');

  // Walk backward. A later commit's smaller size invalidates older content above it.
  const pages = new Array(commit.databaseSize);
  let ceiling = commit.databaseSize;
  for (let index = commit.frameNumber - 1; index >= 0; index--) {
    checkCancelled(signal);
    const frame = scan.frames[index];
    if (frame.databaseSize) ceiling = Math.min(ceiling, frame.databaseSize);
    const { pageNumber, frameNumber, payloadSpan } = frame;
    if (pageNumber <= ceiling && !pages[pageNumber - 1]) {
      pages[pageNumber - 1] = { pageNumber, source: 'wal', frameNumber, ...payloadSpan };
    }
  }
  for (let index = 0; index < pages.length; index++) {
    checkCancelled(signal);
    if (pages[index]) continue;
    const span = { offset: index * pageSize, length: pageSize };
    if (index >= Math.min(ceiling, database.pageCount)) return blocked('MISSING_PAGE', 'output', span);
    pages[index] = { pageNumber: index + 1, source: 'database', frameNumber: null, ...span };
  }
  return { version: 1, status: 'ready', commit, pageSize, outputBytes, evidence, pages };
}

export async function emitSnapshot(plan, sources, sink, { signal } = {}) {
  checkCancelled(signal);
  let bytesWritten = 0;
  let pagesWritten = 0;
  for (const { source, offset, length } of plan.pages) {
    const bytes = await readExact(sources[source], offset, length, { kind: source, signal });
    try {
      await sink.write(bytes, { signal });
    } catch {
      checkCancelled(signal);
      throw new DiagnosticError('WRITE_FAILED', 'output', { offset: bytesWritten, length });
    }
    checkCancelled(signal);
    bytesWritten += length;
    pagesWritten++;
  }
  return { version: 1, bytesWritten, pagesWritten };
}
