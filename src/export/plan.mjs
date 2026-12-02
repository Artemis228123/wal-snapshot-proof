import { byteSpan, checkedMultiply, isByteCount, isPageSize } from '../core/bytes.mjs';
import { CONTRACT_VERSION, DEFAULT_BUDGETS, DiagnosticError, EVIDENCE, checkCancelled } from '../core/contracts.mjs';
import { MAX_PAGE_NUMBER } from '../core/database.mjs';
import { frameSpans } from '../core/wal.mjs';
import { buildRevisionIndex } from './revisions.mjs';

function captureEvidence(attestation, manifest) {
  const attested = attestation?.stableMatchedPair === true;
  const isDigest = value => typeof value === 'string' && value.length === 64 && /^[0-9a-f]+$/u.test(value);
  // The adapter must verify the manifest against independently trusted records.
  const verified = attested && manifest?.version === CONTRACT_VERSION &&
    isDigest(manifest.databaseSha256) && isDigest(manifest.walSha256) &&
    typeof manifest.baselineCaptureMethod === 'string' && manifest.baselineCaptureMethod.trim() !== '';
  return {
    level: verified ? EVIDENCE.MANIFEST : attested ? EVIDENCE.ATTESTED : EVIDENCE.STRUCTURAL,
    attestation: attested ? { stableMatchedPair: true } : null,
    manifest: verified ? {
      version: manifest.version,
      databaseSha256: manifest.databaseSha256,
      walSha256: manifest.walSha256,
      baselineCaptureMethod: manifest.baselineCaptureMethod,
    } : null,
  };
}

export async function planExport(databaseHeader, scan, {
  commitFrameNumber, attestation, manifest, budgets, signal, revisionIndex,
} = {}) {
  checkCancelled(signal);
  const evidence = captureEvidence(attestation, manifest);
  const newest = scan.commits.at(-1);
  const selected = commitFrameNumber === undefined ? newest :
    scan.commits.find(entry => entry.frameNumber === commitFrameNumber);
  const commit = selected ? {
    frameNumber: selected.frameNumber, databaseSize: selected.databaseSize,
  } : null;
  const blocked = (code, source = null, span = null) => ({
    version: CONTRACT_VERSION, status: 'blocked', commit, evidence,
    diagnostic: new DiagnosticError(code, source, span).toJSON(),
  });

  const limits = { ...DEFAULT_BUDGETS, ...budgets };
  if (!Object.keys(DEFAULT_BUDGETS).every(key => isByteCount(limits[key]))) {
    return blocked('BUDGET_EXCEEDED');
  }
  if (scan.diagnostic?.code === 'BUDGET_EXCEEDED' ||
      scan.frames.length > limits.maxFrames || scan.validEnd > limits.maxWalBytes) {
    return blocked('BUDGET_EXCEEDED', 'wal');
  }
  if (!commit) return blocked('COMMIT_NOT_FOUND');
  if (evidence.level === EVIDENCE.STRUCTURAL ||
      (selected !== newest && evidence.level !== EVIDENCE.MANIFEST)) {
    return blocked('EVIDENCE_REQUIRED');
  }

  const { pageSize, pageCount } = databaseHeader;
  if (!isPageSize(pageSize) || !isByteCount(pageCount) || pageCount > MAX_PAGE_NUMBER) {
    return blocked('DATABASE_GEOMETRY', 'database');
  }
  if (scan.header?.pageSize !== pageSize) return blocked('WAL_GEOMETRY', 'wal');
  if (!isByteCount(commit.databaseSize) || commit.databaseSize === 0 ||
      commit.databaseSize > MAX_PAGE_NUMBER ||
      !isByteCount(commit.frameNumber) || commit.frameNumber === 0) {
    return blocked('UNSAFE_RANGE', 'output');
  }
  const outputBytes = checkedMultiply(commit.databaseSize, pageSize, 'output');
  if (outputBytes > limits.maxOutputBytes) return blocked('BUDGET_EXCEEDED', 'output');

  const index = revisionIndex ?? buildRevisionIndex(scan);

  const pages = [];
  for (let pageNumber = 1; pageNumber <= commit.databaseSize; pageNumber++) {
    if (signal && pageNumber > 1 && (pageNumber - 1) % 1024 === 0) {
      await new Promise(resolve => setTimeout(resolve, 0));
    }
    checkCancelled(signal);
    const frame = index.lookup(pageNumber, commit.frameNumber);
    checkCancelled(signal);
    const offset = (pageNumber - 1) * pageSize;
    if (frame) {
      const frameNumber = frame.frameNumber;
      if (frame.pageNumber !== pageNumber || !isByteCount(frameNumber) || frameNumber === 0 ||
          frameNumber > commit.frameNumber || scan.frames[frameNumber - 1]?.pageNumber !== pageNumber) {
        return blocked('MISSING_PAGE', 'output', byteSpan(offset, pageSize));
      }
      const { payloadSpan } = frameSpans(frameNumber, pageSize);
      if (frame.payloadSpan?.offset !== payloadSpan.offset || frame.payloadSpan?.length !== pageSize ||
          payloadSpan.offset + pageSize > scan.validEnd) {
        return blocked('MISSING_PAGE', 'output', byteSpan(offset, pageSize));
      }
      pages.push({ pageNumber, source: 'wal', frameNumber, ...payloadSpan });
    } else if (pageNumber <= pageCount && index.baseEligible(pageNumber, commit.frameNumber)) {
      pages.push({ pageNumber, source: 'database', frameNumber: null, offset, length: pageSize });
    } else {
      checkCancelled(signal);
      return blocked('MISSING_PAGE', 'output', byteSpan(offset, pageSize));
    }
  }
  checkCancelled(signal);
  return { version: CONTRACT_VERSION, status: 'ready', commit, pageSize, outputBytes, evidence, pages };
}
