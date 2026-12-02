import { DiagnosticError } from './contracts.mjs';
import { byteSpan, dataView, isPageSize, readExact, sourceLength } from './bytes.mjs';

export const DATABASE_HEADER_BYTES = 100;
export const MAX_PAGE_NUMBER = 0xfffffffe;
const signature = new TextEncoder().encode('SQLite format 3\0');

export async function readDatabaseHeader(source, { signal } = {}) {
  const kind = 'database';
  const bytes = await readExact(source, 0, DATABASE_HEADER_BYTES, { kind, signal });
  const view = dataView(bytes);
  function fail(code, offset, length) {
    throw new DiagnosticError(code, kind, byteSpan(offset, length));
  }

  if (!signature.every((byte, index) => bytes[index] === byte)) fail('DATABASE_MAGIC', 0, 16);
  const encodedSize = view.getUint16(16);
  const pageSize = encodedSize === 1 ? 65536 : encodedSize;
  if (!isPageSize(pageSize)) fail('DATABASE_GEOMETRY', 16, 2);

  const writeVersion = bytes[18];
  const readVersion = bytes[19];
  if (writeVersion !== 1 && writeVersion !== 2) fail('DATABASE_VERSION', 18, 1);
  if (readVersion !== 1 && readVersion !== 2) fail('DATABASE_VERSION', 19, 1);

  const reservedBytes = bytes[20];
  const usableSize = pageSize - reservedBytes;
  if (usableSize < 480) fail('DATABASE_GEOMETRY', 20, 1);
  if (bytes[21] !== 64 || bytes[22] !== 32 || bytes[23] !== 32) {
    fail('DATABASE_GEOMETRY', 21, 3);
  }

  const length = sourceLength(source, kind);
  const remainder = length % pageSize;
  if (remainder !== 0) fail('DATABASE_GEOMETRY', length - remainder, remainder);
  const physicalPageCount = length / pageSize;
  if (physicalPageCount > MAX_PAGE_NUMBER) fail('DATABASE_GEOMETRY', 0, length);

  const changeCounter = view.getUint32(24);
  const headerPageCount = view.getUint32(28);
  const versionValidFor = view.getUint32(92);
  const headerPageCountAuthoritative = headerPageCount !== 0 && changeCounter === versionValidFor;
  if (headerPageCountAuthoritative && headerPageCount > physicalPageCount) {
    fail('DATABASE_GEOMETRY', 28, 4);
  }

  return {
    span: byteSpan(0, DATABASE_HEADER_BYTES),
    pageSize, reservedBytes, usableSize, writeVersion, readVersion,
    physicalPageCount, changeCounter, headerPageCount, versionValidFor,
    headerPageCountAuthoritative,
    pageCount: headerPageCountAuthoritative ? headerPageCount : physicalPageCount,
  };
}
