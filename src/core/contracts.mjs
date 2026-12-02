export const CONTRACT_VERSION = 1;

export const EVIDENCE = Object.freeze({
  STRUCTURAL: 'structural',
  ATTESTED: 'attested',
  MANIFEST: 'manifest',
});

export const DEFAULT_BUDGETS = Object.freeze({
  maxWalBytes: 512 * 1024 * 1024,
  maxFrames: 1_000_000,
  maxOutputBytes: 512 * 1024 * 1024,
  maxInspectionBytes: 64 * 1024,
});

/**
 * @typedef {{offset: number, length: number}} ByteSpan
 * @typedef {{length: number, read(offset: number, length: number,
 *   options?: {signal?: AbortSignal}): Promise<Uint8Array>}} ByteSource
 * @typedef {{write(bytes: Uint8Array, options?: {signal?: AbortSignal}): Promise<void>}} ByteSink
 */

const messages = Object.freeze({
  INVALID_SOURCE: 'Invalid byte source.',
  UNSAFE_RANGE: 'Byte span exceeds safe integer bounds.',
  SHORT_READ: 'Source ended before the requested range was complete.',
  READ_FAILED: 'Source read failed.',
  INVALID_READ: 'Source returned an invalid read result.',
  CANCELLED: 'Operation cancelled.',
  DATABASE_MAGIC: 'Invalid SQLite database signature.',
  DATABASE_VERSION: 'Unsupported SQLite database format version.',
  DATABASE_GEOMETRY: 'Invalid SQLite database geometry.',
  WAL_MAGIC: 'Invalid SQLite WAL magic.',
  WAL_VERSION: 'Unsupported SQLite WAL format version.',
  WAL_GEOMETRY: 'Invalid SQLite WAL page geometry.',
  WAL_HEADER_CHECKSUM: 'Invalid WAL header checksum.',
  WAL_FRAME_CHECKSUM: 'Invalid WAL frame checksum.',
  WAL_FRAME_SALT: 'WAL frame salts do not match the generation.',
  WAL_FRAME_PAGE: 'Invalid WAL frame page number.',
  BUDGET_EXCEEDED: 'Resource budget exceeded.',
  EVIDENCE_REQUIRED: 'Capture evidence is insufficient for this export.',
  COMMIT_NOT_FOUND: 'Requested validated WAL commit was not found.',
  CAPTURE_NOT_FOUND: 'Requested capture is no longer available.',
  MISSING_PAGE: 'No eligible source exists for a required output page.',
  WRITE_FAILED: 'Output sink write failed.',
});

export class DiagnosticError extends Error {
  constructor(code, source, span = null) {
    const known = Object.hasOwn(messages, code);
    super(known ? messages[code] : 'Operation failed.');
    this.name = 'DiagnosticError';
    this.code = known ? code : 'UNKNOWN';
    this.source = ['database', 'wal', 'output'].includes(source) ? source : null;
    this.span = span === null ? null : Object.freeze({ offset: span.offset, length: span.length });
  }

  toJSON() {
    return { code: this.code, message: this.message, source: this.source, span: this.span };
  }
}

export function checkCancelled(signal) {
  if (signal?.aborted) throw new DiagnosticError('CANCELLED', null);
}
