import { readDatabaseHeader } from '../../core/database.mjs';
import { DEFAULT_BUDGETS, DiagnosticError } from '../../core/contracts.mjs';
import { readExact } from '../../core/bytes.mjs';
import * as standalone from './engine.mjs';

const runtime = fetch('/capture/runtime.json').then(response => response.json());
const operations = new Map();
let capture;

function source(blob) {
  return {
    length: blob.size,
    async read(offset, length) {
      return new Uint8Array(await blob.slice(offset, offset + length).arrayBuffer());
    },
  };
}

async function digest(blob) {
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', await blob.arrayBuffer()));
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}

async function analyze(request, signal) {
  const routes = await runtime;
  const { scanWal } = routes.includes('/analysis/scan.mjs') ? await import('/analysis/scan.mjs') : standalone;
  const sources = { database: source(request.database), wal: source(request.wal) };
  const databaseHeader = await readDatabaseHeader(sources.database, { signal });
  const scan = await scanWal(sources.wal, { pageSize: databaseHeader.pageSize, signal });
  let oracle = null;
  if (request.demo) {
    const response = await fetch('/capture/queue.json', { signal });
    const expected = await response.json();
    const [database, wal] = await Promise.all([digest(request.database), digest(request.wal)]);
    if (database === expected.manifest.databaseSha256 && wal === expected.manifest.walSha256 &&
        scan.commits.at(-1)?.frameNumber === expected.commitFrameNumber) oracle = expected;
  }
  if (signal.aborted) throw new DiagnosticError('CANCELLED', null);
  capture = { id: request.id, sources };
  return { version: 1, databaseHeader, scan, plan: null, oracle };
}

self.addEventListener('message', async ({ data: request }) => {
  const { id, type } = request;
  const reply = { version: 1, id };
  const controller = new AbortController();
  const { signal } = controller;
  operations.set(id, controller);
  try {
    let result;
    let transfer = [];
    if (type === 'cancel') {
      operations.get(request.targetId)?.abort();
      result = { targetId: request.targetId };
    } else if (type === 'analyze') {
      result = await analyze(request, signal);
    } else if (type === 'inspect') {
      if (request.captureId !== capture?.id || !['database', 'wal'].includes(request.source)) {
        throw new DiagnosticError('CAPTURE_NOT_FOUND', null);
      }
      const { offset, length } = request;
      if (length > DEFAULT_BUDGETS.maxInspectionBytes) throw new DiagnosticError('BUDGET_EXCEEDED', null);
      const bytes = await readExact(capture.sources[request.source], offset, length, { kind: request.source, signal });
      result = { captureId: request.captureId, source: request.source, span: { offset, length }, bytes: bytes.buffer };
      transfer = [result.bytes];
    } else {
      throw new DiagnosticError('UNKNOWN', null);
    }
    self.postMessage({ ...reply, type: 'result', result }, transfer);
  } catch (error) {
    const diagnostic = signal.aborted ? new DiagnosticError('CANCELLED', null) :
      error instanceof DiagnosticError ? error : new DiagnosticError('UNKNOWN', null);
    self.postMessage({ ...reply, type: 'error', diagnostic: diagnostic.toJSON() });
  } finally {
    operations.delete(id);
  }
});
