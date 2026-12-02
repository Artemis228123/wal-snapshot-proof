import { DiagnosticError, checkCancelled } from './contracts.mjs';

export function isByteCount(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

export function checkedAdd(left, right, source = null) {
  if (!isByteCount(left) || !isByteCount(right) || !isByteCount(left + right)) {
    throw new DiagnosticError('UNSAFE_RANGE', source);
  }
  return left + right;
}

export function checkedMultiply(left, right, source = null) {
  if (!isByteCount(left) || !isByteCount(right) || !isByteCount(left * right)) {
    throw new DiagnosticError('UNSAFE_RANGE', source);
  }
  return left * right;
}

export function byteSpan(offset, length, source = null) {
  checkedAdd(offset, length, source);
  return { offset, length };
}

export function sourceLength(source, kind = null) {
  if (!isByteCount(source?.length) || typeof source.read !== 'function') {
    throw new DiagnosticError('INVALID_SOURCE', kind);
  }
  return source.length;
}

export async function readExact(source, offset, length, { kind = null, signal } = {}) {
  checkCancelled(signal);
  const span = byteSpan(offset, length, kind);
  const size = sourceLength(source, kind);
  if (offset + length > size) {
    const missing = Math.max(offset, size);
    throw new DiagnosticError('SHORT_READ', kind, byteSpan(missing, offset + length - missing));
  }
  if (length === 0) return new Uint8Array();
  let bytes;
  try {
    bytes = await source.read(offset, length, { signal });
  } catch {
    checkCancelled(signal);
    throw new DiagnosticError('READ_FAILED', kind, span);
  }
  checkCancelled(signal);
  if (!(bytes instanceof Uint8Array) || bytes.length > length) {
    throw new DiagnosticError('INVALID_READ', kind, span);
  }
  if (bytes.length < length) {
    throw new DiagnosticError('SHORT_READ', kind, byteSpan(offset + bytes.length, length - bytes.length));
  }
  return bytes;
}

export function dataView(bytes) {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

export function isPageSize(value) {
  return Number.isInteger(value) && value >= 512 && value <= 65536 && (value & (value - 1)) === 0;
}
