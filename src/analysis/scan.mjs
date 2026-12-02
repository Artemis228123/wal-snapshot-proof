import { byteSpan, isByteCount, readExact, sourceLength } from '../core/bytes.mjs';
import { CONTRACT_VERSION, DEFAULT_BUDGETS, DiagnosticError, checkCancelled } from '../core/contracts.mjs';
import { MAX_PAGE_NUMBER } from '../core/database.mjs';
import { readWalFrameHeader, readWalHeader, walChecksum } from '../core/wal.mjs';

export async function scanWal(wal, { pageSize, budgets, signal } = {}) {
  checkCancelled(signal);
  const length = sourceLength(wal, 'wal');
  const limits = { ...DEFAULT_BUDGETS, ...budgets };
  if (!Object.values(limits).every(isByteCount) || length > limits.maxWalBytes) {
    throw new DiagnosticError('BUDGET_EXCEEDED', 'wal');
  }

  let header = null;
  let validEnd = 0;
  let diagnostic = null;
  const frames = [];
  const commits = [];

  try {
    const decoded = await readWalHeader(wal, { signal });
    if (decoded.pageSize !== pageSize) {
      throw new DiagnosticError('WAL_GEOMETRY', 'wal', byteSpan(8, 4));
    }
    const { wordOrder, salts } = decoded;
    header = { pageSize, wordOrder, salts };
    validEnd = decoded.span.length;
    let seed = decoded.checksum;

    while (validEnd < length) {
      checkCancelled(signal);
      if (frames.length >= limits.maxFrames) throw new DiagnosticError('BUDGET_EXCEEDED', 'wal');

      const frame = await readWalFrameHeader(wal, frames.length + 1, pageSize, { signal });
      const { frameNumber, pageNumber, databaseSize, frameSpan, headerSpan, payloadSpan } = frame;
      if (pageNumber === 0 || pageNumber > MAX_PAGE_NUMBER) {
        throw new DiagnosticError('WAL_FRAME_PAGE', 'wal', byteSpan(headerSpan.offset, 4));
      }
      if (databaseSize > MAX_PAGE_NUMBER) {
        throw new DiagnosticError('WAL_GEOMETRY', 'wal', byteSpan(headerSpan.offset + 4, 4));
      }
      if (!sameWords(frame.salts, salts)) {
        throw new DiagnosticError('WAL_FRAME_SALT', 'wal', byteSpan(headerSpan.offset + 8, 8));
      }

      const payload = await readExact(wal, payloadSpan.offset, payloadSpan.length, { kind: 'wal', signal });
      const checksum = walChecksum(payload, wordOrder, walChecksum(frame.checksumInput, wordOrder, seed));
      if (!sameWords(checksum, frame.checksum)) {
        throw new DiagnosticError('WAL_FRAME_CHECKSUM', 'wal', byteSpan(headerSpan.offset + 16, 8));
      }
      seed = checksum;
      frames.push({ frameNumber, pageNumber, databaseSize, frameSpan, payloadSpan });
      if (databaseSize !== 0) commits.push({ frameNumber, databaseSize });
      validEnd = frameSpan.offset + frameSpan.length;
    }
  } catch (error) {
    if (!(error instanceof DiagnosticError) ||
        error.code === 'CANCELLED' || error.code === 'BUDGET_EXCEEDED') throw error;
    diagnostic = error.toJSON();
  }

  const pendingFrameCount = frames.length - (commits.at(-1)?.frameNumber ?? 0);
  let status = commits.length ? 'commit' : 'no-commit';
  if (pendingFrameCount > 0) status = 'pending';
  if (diagnostic !== null) status = 'corrupt';
  return { version: CONTRACT_VERSION, status, header, frames, commits, pendingFrameCount, validEnd, diagnostic };
}

function sameWords(left, right) {
  return left[0] === right[0] && left[1] === right[1];
}
