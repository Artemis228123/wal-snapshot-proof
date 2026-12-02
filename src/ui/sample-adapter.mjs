import { readExact } from '../core/bytes.mjs';
import { DiagnosticError, checkCancelled } from '../core/contracts.mjs';
import { MAX_PAGE_NUMBER } from '../core/database.mjs';
import { readWalHeader, readWalFrameHeader, walChecksum } from '../core/wal.mjs';

export const yieldTask = () => new Promise(resolve => setTimeout(resolve, 0));

// Contract v1 adapter for the workbench spike, while scanner and exporter are developed.
export async function scanWal(wal, { pageSize, budgets, signal }) {
  if (wal.length > budgets.maxWalBytes) throw new DiagnosticError('BUDGET_EXCEEDED', 'wal');
  const frames = [];
  const commits = [];
  let header = null;
  let validEnd = 0;
  let diagnostic = null;
  try {
    const decoded = await readWalHeader(wal, { signal });
    if (decoded.pageSize !== pageSize) {
      throw new DiagnosticError('WAL_GEOMETRY', 'wal', { offset: 8, length: 4 });
    }
    const { wordOrder, salts } = decoded;
    header = { pageSize, wordOrder, salts };
    let checksum = decoded.checksum;
    validEnd = 32;
    while (validEnd < wal.length) {
      checkCancelled(signal);
      if (frames.length >= budgets.maxFrames) throw new DiagnosticError('BUDGET_EXCEEDED', 'wal');
      const frame = await readWalFrameHeader(wal, frames.length + 1, pageSize, { signal });
      const { frameNumber, pageNumber, databaseSize, frameSpan, payloadSpan } = frame;
      if (pageNumber < 1 || pageNumber > MAX_PAGE_NUMBER || databaseSize > MAX_PAGE_NUMBER) {
        throw new DiagnosticError('WAL_FRAME_PAGE', 'wal', {
          offset: validEnd + (pageNumber < 1 || pageNumber > MAX_PAGE_NUMBER ? 0 : 4), length: 4,
        });
      }
      if (salts.some((salt, index) => salt !== frame.salts[index])) {
        throw new DiagnosticError('WAL_FRAME_SALT', 'wal', { offset: validEnd + 8, length: 8 });
      }
      const bytes = await readExact(wal, payloadSpan.offset, pageSize, { kind: 'wal', signal });
      checksum = walChecksum(bytes, wordOrder, walChecksum(frame.checksumInput, wordOrder, checksum));
      if (checksum.some((word, index) => word !== frame.checksum[index])) {
        throw new DiagnosticError('WAL_FRAME_CHECKSUM', 'wal', { offset: validEnd + 16, length: 8 });
      }
      frames.push({ frameNumber, pageNumber, databaseSize, frameSpan, payloadSpan });
      if (databaseSize) commits.push({ frameNumber, databaseSize });
      validEnd += frameSpan.length;
      if (frames.length % 64 === 0) await yieldTask();
    }
  } catch (error) {
    if (!(error instanceof DiagnosticError) || ['BUDGET_EXCEEDED', 'CANCELLED'].includes(error.code)) throw error;
    diagnostic = error.toJSON();
  }
  checkCancelled(signal);
  const pendingFrameCount = frames.length - (commits.at(-1)?.frameNumber ?? 0);
  const status = diagnostic ? 'corrupt' : pendingFrameCount ? 'pending' : commits.length ? 'commit' : 'no-commit';
  return { version: 1, status, header, frames, commits, pendingFrameCount, validEnd, diagnostic };
}

export async function planExport(database, scan, { commitFrameNumber, attestation, manifest, budgets, signal }) {
  checkCancelled(signal);
  const latest = scan.commits.at(-1);
  const commit = commitFrameNumber === undefined ? latest : scan.commits.find(item => item.frameNumber === commitFrameNumber);
  const evidence = { level: manifest && attestation ? 'manifest' : attestation ? 'attested' : 'structural', attestation, manifest };
  const blocked = (code, source = null, span = null) => ({
    version: 1, status: 'blocked', commit: commit ?? null, evidence,
    diagnostic: new DiagnosticError(code, source, span).toJSON(),
  });
  if (!commit) return blocked('COMMIT_NOT_FOUND');
  if (!attestation || (commit !== latest && !manifest)) return blocked('EVIDENCE_REQUIRED');
  const { pageSize } = database;
  const outputBytes = commit.databaseSize * pageSize;
  if (outputBytes > budgets.maxOutputBytes) return blocked('BUDGET_EXCEEDED');

  // Walk backwards. Each commit size caps eligibility for earlier writes and the base.
  const revisions = new Map();
  let ceiling = commit.databaseSize;
  for (let index = commit.frameNumber - 1; index >= 0; index--) {
    if (index % 256 === 0) {
      await yieldTask();
      checkCancelled(signal);
    }
    const frame = scan.frames[index];
    if (frame.databaseSize) ceiling = Math.min(ceiling, frame.databaseSize);
    if (frame.pageNumber <= ceiling && !revisions.has(frame.pageNumber)) revisions.set(frame.pageNumber, frame);
  }
  const pages = [];
  for (let pageNumber = 1; pageNumber <= commit.databaseSize; pageNumber++) {
    if (pageNumber % 256 === 0) {
      await yieldTask();
      checkCancelled(signal);
    }
    const frame = revisions.get(pageNumber);
    const offset = (pageNumber - 1) * pageSize;
    if (!frame && pageNumber > Math.min(database.pageCount, ceiling)) {
      return blocked('MISSING_PAGE', 'output', { offset, length: pageSize });
    }
    pages.push({
      pageNumber, source: frame ? 'wal' : 'database', frameNumber: frame?.frameNumber ?? null,
      offset: frame?.payloadSpan.offset ?? offset, length: pageSize,
    });
  }
  return { version: 1, status: 'ready', commit, pageSize, outputBytes, evidence, pages };
}

export async function emitSnapshot(plan, sources, sink, { signal }) {
  let bytesWritten = 0;
  let pagesWritten = 0;
  for (const { source, offset, length } of plan.pages) {
    if (pagesWritten % 32 === 0) await yieldTask();
    const bytes = await readExact(sources[source], offset, length, { kind: source, signal });
    await sink.write(bytes, { signal });
    checkCancelled(signal);
    bytesWritten += length;
    pagesWritten++;
  }
  return { version: 1, bytesWritten, pagesWritten };
}
