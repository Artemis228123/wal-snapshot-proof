import { DiagnosticError } from './contracts.mjs';
import { byteSpan, checkedAdd, checkedMultiply, dataView, isByteCount, isPageSize, readExact } from './bytes.mjs';

export const WAL_HEADER_BYTES = 32;
export const WAL_FRAME_HEADER_BYTES = 24;
export const WAL_VERSION = 3007000;

function validatePageSize(pageSize) {
  if (!isPageSize(pageSize)) throw new DiagnosticError('WAL_GEOMETRY', 'wal', byteSpan(8, 4));
}

export function walChecksum(bytes, wordOrder, seed = [0, 0]) {
  if (!(bytes instanceof Uint8Array) || bytes.length % 8 !== 0 ||
      (wordOrder !== 'little' && wordOrder !== 'big') ||
      !Array.isArray(seed) || seed.length !== 2 ||
      ![seed[0], seed[1]].every(word => Number.isInteger(word) && word >= 0 && word <= 0xffffffff)) {
    throw new TypeError('Invalid WAL checksum input.');
  }
  const view = dataView(bytes);
  const littleEndian = wordOrder === 'little';
  let [first, second] = seed;
  for (let offset = 0; offset < bytes.length; offset += 8) {
    first = (first + view.getUint32(offset, littleEndian) + second) >>> 0;
    second = (second + view.getUint32(offset + 4, littleEndian) + first) >>> 0;
  }
  return [first, second];
}

export async function readWalHeader(source, { signal } = {}) {
  const bytes = await readExact(source, 0, WAL_HEADER_BYTES, { kind: 'wal', signal });
  const view = dataView(bytes);
  const magic = view.getUint32(0);
  if (magic !== 0x377f0682 && magic !== 0x377f0683) {
    throw new DiagnosticError('WAL_MAGIC', 'wal', byteSpan(0, 4));
  }
  const version = view.getUint32(4);
  if (version !== WAL_VERSION) throw new DiagnosticError('WAL_VERSION', 'wal', byteSpan(4, 4));

  const pageSize = view.getUint32(8);
  validatePageSize(pageSize);
  const wordOrder = magic === 0x377f0682 ? 'little' : 'big';
  const checksum = [view.getUint32(24), view.getUint32(28)];
  const expected = walChecksum(bytes.subarray(0, 24), wordOrder);
  if (checksum[0] !== expected[0] || checksum[1] !== expected[1]) {
    throw new DiagnosticError('WAL_HEADER_CHECKSUM', 'wal', byteSpan(24, 8));
  }

  return {
    span: byteSpan(0, WAL_HEADER_BYTES), magic, version, pageSize, wordOrder,
    checkpointSequence: view.getUint32(12),
    salts: [view.getUint32(16), view.getUint32(20)],
    checksum,
  };
}

export function frameSpans(frameNumber, pageSize) {
  validatePageSize(pageSize);
  if (!isByteCount(frameNumber) || frameNumber === 0) throw new DiagnosticError('UNSAFE_RANGE', 'wal');
  const frameLength = WAL_FRAME_HEADER_BYTES + pageSize;
  const offset = checkedAdd(
    WAL_HEADER_BYTES, checkedMultiply(frameNumber - 1, frameLength, 'wal'), 'wal',
  );
  return {
    frameSpan: byteSpan(offset, frameLength, 'wal'),
    headerSpan: byteSpan(offset, WAL_FRAME_HEADER_BYTES, 'wal'),
    payloadSpan: byteSpan(offset + WAL_FRAME_HEADER_BYTES, pageSize, 'wal'),
  };
}

export async function readWalFrameHeader(source, frameNumber, pageSize, { signal } = {}) {
  const spans = frameSpans(frameNumber, pageSize);
  const { offset, length } = spans.headerSpan;
  const bytes = await readExact(source, offset, length, { kind: 'wal', signal });
  const view = dataView(bytes);
  return {
    frameNumber, ...spans,
    pageNumber: view.getUint32(0),
    databaseSize: view.getUint32(4),
    salts: [view.getUint32(8), view.getUint32(12)],
    checksum: [view.getUint32(16), view.getUint32(20)],
    checksumInput: Uint8Array.from(bytes.subarray(0, 8)),
  };
}
