// Small WAL generations with one committed page and a second physical frame.
export const vectorVersion = 1;

const header = {
  pageSize: 512, wordOrder: 'little', salts: [17, 29],
};
const first = {
  frameNumber: 1, pageNumber: 1, databaseSize: 2,
  frameSpan: { offset: 32, length: 536 }, payloadSpan: { offset: 56, length: 512 },
};
const second = {
  frameNumber: 2, pageNumber: 2, databaseSize: 0,
  frameSpan: { offset: 568, length: 536 }, payloadSpan: { offset: 592, length: 512 },
};
const commit = { frameNumber: 1, databaseSize: 2 };
const attestation = { stableMatchedPair: true };

export const committedScan = {
  version: vectorVersion, status: 'commit', header,
  frames: [first], commits: [commit], pendingFrameCount: 0,
  validEnd: 568, diagnostic: null,
};
export const pendingScan = {
  ...committedScan, status: 'pending',
  frames: [first, second], pendingFrameCount: 1, validEnd: 1104,
};
export const corruptScan = {
  ...committedScan, status: 'corrupt',
  diagnostic: {
    code: 'WAL_FRAME_CHECKSUM', message: 'Invalid WAL frame checksum.',
    source: 'wal', span: { offset: 584, length: 8 },
  },
};

export const readyPlan = {
  version: vectorVersion, status: 'ready', commit, pageSize: 512, outputBytes: 1024,
  evidence: { level: 'attested', attestation, manifest: null },
  pages: [
    { pageNumber: 1, source: 'wal', frameNumber: 1, offset: 56, length: 512 },
    { pageNumber: 2, source: 'database', frameNumber: null, offset: 512, length: 512 },
  ],
};
export const evidenceBlockedPlan = {
  version: vectorVersion, status: 'blocked', commit,
  evidence: { level: 'structural', attestation: null, manifest: null },
  diagnostic: {
    code: 'EVIDENCE_REQUIRED', message: 'Capture evidence is insufficient for this export.',
    source: null, span: null,
  },
};

export const vectors = [
  { name: 'commit', tail: 'absent', attestation, scan: committedScan, plan: readyPlan },
  { name: 'pending', tail: 'valid', attestation, scan: pendingScan, plan: readyPlan },
  { name: 'corrupt', tail: 'corrupt', attestation, scan: corruptScan, plan: readyPlan },
  { name: 'evidence-blocked', tail: 'absent', attestation: null, scan: committedScan, plan: evidenceBlockedPlan },
];

// Each example starts with a worker that has completed its analyze request.
export function makeWorkerExportExamples() {
  const database = makeDatabaseBytes();
  const wal = makeWalBytes(512, true, 'valid');
  const analyze = {
    version: vectorVersion, id: 10, type: 'analyze',
    database: new Blob([database]), wal: new Blob([wal]), attestation,
  };
  const request = {
    version: vectorVersion, id: 11, type: 'export', captureId: 10, commitFrameNumber: 1,
  };
  const reply = { version: vectorVersion, id: 11 };
  const snapshot = new Blob([wal.subarray(56, 568), database.subarray(512)], {
    type: 'application/octet-stream',
  });

  return {
    ready: {
      analyze, request,
      reply: {
        ...reply, type: 'result',
        result: { captureId: 10, plan: readyPlan, bytesWritten: 1024, pagesWritten: 2, snapshot },
      },
    },
    evidenceBlocked: {
      analyze: { ...analyze, attestation: null }, request,
      reply: { ...reply, type: 'error', diagnostic: evidenceBlockedPlan.diagnostic },
    },
    stale: {
      analyze: { ...analyze, id: 9 }, request,
      reply: {
        ...reply, type: 'error',
        diagnostic: {
          code: 'CAPTURE_NOT_FOUND', message: 'Requested capture is no longer available.',
          source: null, span: null,
        },
      },
    },
    cancelled: {
      analyze, request,
      cancel: { version: vectorVersion, id: 12, type: 'cancel', targetId: 11 },
      acknowledgement: { version: vectorVersion, id: 12, type: 'result', result: { targetId: 11 } },
      reply: {
        ...reply, type: 'error',
        diagnostic: { code: 'CANCELLED', message: 'Operation cancelled.', source: null, span: null },
      },
    },
  };
}

export function makeDatabaseBytes(pageSize = 512, headerPageCount = 2) {
  const bytes = new Uint8Array(pageSize * 2);
  bytes.set(new TextEncoder().encode('SQLite format 3\0'));
  const view = new DataView(bytes.buffer);
  view.setUint16(16, pageSize === 65536 ? 1 : pageSize);
  bytes.set([2, 2, 0, 64, 32, 32], 18);
  view.setUint32(24, 5);
  view.setUint32(28, headerPageCount);
  view.setUint32(92, 5);
  return bytes;
}

// BigInt arithmetic provides an independent checksum oracle for the fixtures.
function checksum(bytes, little, [first, second] = [0, 0]) {
  let a = BigInt(first);
  let b = BigInt(second);
  const mask = 0xffffffffn;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let i = 0; i < bytes.length; i += 8) {
    a = (a + b + BigInt(view.getUint32(i, little))) & mask;
    b = (a + b + BigInt(view.getUint32(i + 4, little))) & mask;
  }
  return [Number(a), Number(b)];
}

export function makeWalBytes(pageSize, little, tail = 'absent') {
  const stride = 24 + pageSize;
  const bytes = new Uint8Array(32 + stride * (tail === 'absent' ? 1 : 2));
  const view = new DataView(bytes.buffer);
  const words = (offset, list) => list.forEach((word, i) => view.setUint32(offset + i * 4, word));
  words(0, [little ? 0x377f0682 : 0x377f0683, 3007000, pageSize, 3, 17, 29]);
  let seed = checksum(bytes.subarray(0, 24), little);
  words(24, seed);
  for (let offset = 32, page = 1; offset < bytes.length; offset += stride, page++) {
    words(offset, [page, page === 1 ? 2 : 0, 17, 29]);
    const payload = bytes.subarray(offset + 24, offset + stride);
    payload.fill(page * 41);
    seed = checksum(payload, little, checksum(bytes.subarray(offset, offset + 8), little, seed));
    words(offset + 16, seed);
    if (page === 2 && tail === 'corrupt') bytes[offset + 16] ^= 1;
  }
  return bytes;
}

