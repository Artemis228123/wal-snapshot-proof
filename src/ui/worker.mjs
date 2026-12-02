import { readExact } from '../core/bytes.mjs';
import { CONTRACT_VERSION, DEFAULT_BUDGETS, DiagnosticError, checkCancelled } from '../core/contracts.mjs';
import { readDatabaseHeader } from '../core/database.mjs';
import * as sampleAdapter from './sample-adapter.mjs';
import { queue } from './queue-demo.mjs';

export function blobSource(blob) {
  if (!(blob instanceof Blob)) throw new DiagnosticError('INVALID_SOURCE', null);
  return {
    length: blob.size,
    async read(offset, length, { signal } = {}) {
      checkCancelled(signal);
      return new Uint8Array(await blob.slice(offset, offset + length).arrayBuffer());
    },
  };
}

function budgetsFor(overrides) {
  const budgets = { ...DEFAULT_BUDGETS };
  for (const key of Object.keys(budgets)) {
    if (overrides?.[key] === undefined) continue;
    const value = overrides[key];
    if (!Number.isSafeInteger(value) || value < 0) throw new DiagnosticError('BUDGET_EXCEEDED', null);
    budgets[key] = value;
  }
  return budgets;
}

async function verifiedManifest(database, wal, signal) {
  // Only attempt full-file hashing for blobs the size of the bundled capture.
  if (database.size !== queue.database.length / 4 * 3 - (queue.database.match(/=+$/)?.[0].length ?? 0) ||
      wal.size !== queue.wal.length / 4 * 3 - (queue.wal.match(/=+$/)?.[0].length ?? 0)) return null;
  const digest = async blob => {
    const bytes = await blob.slice().arrayBuffer();
    checkCancelled(signal);
    const hash = await crypto.subtle.digest('SHA-256', bytes);
    checkCancelled(signal);
    return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
  };
  const [databaseSha256, walSha256] = await Promise.all([digest(database), digest(wal)]);
  return databaseSha256 === queue.manifest.databaseSha256 && walSha256 === queue.manifest.walSha256
    ? queue.manifest : null;
}

export function createWorkerHandler(post, adapter = sampleAdapter) {
  const active = new Map();
  let capture;
  let newestSuccessfulAnalysis = -1;
  let analysisSequence = 0;

  async function analyze(request, signal) {
    const sequence = analysisSequence++;
    const { id, database, wal, commitFrameNumber } = request;
    const sources = { database: blobSource(database), wal: blobSource(wal) };
    const budgets = budgetsFor(request.budgets);
    const attestation = request.attestation?.stableMatchedPair === true ? { stableMatchedPair: true } : null;
    const databaseHeader = await readDatabaseHeader(sources.database, { signal });
    const scan = await adapter.scanWal(sources.wal, { pageSize: databaseHeader.pageSize, budgets, signal });
    const manifest = await verifiedManifest(database, wal, signal);
    const options = { budgets, attestation, manifest, commitFrameNumber, signal };
    const plan = await adapter.planExport(databaseHeader, scan, options);
    checkCancelled(signal);
    if (sequence > newestSuccessfulAnalysis) {
      capture = { id, sources, databaseHeader, scan, budgets, attestation, manifest };
      newestSuccessfulAnalysis = sequence;
    }
    return { version: 1, databaseHeader, scan, plan };
  }

  async function operate(request, signal) {
    if (request.type === 'analyze') return analyze(request, signal);
    const pinned = capture;
    if (!pinned || pinned.id !== request.captureId) throw new DiagnosticError('CAPTURE_NOT_FOUND', null);
    const { id: captureId, sources, databaseHeader, scan, budgets, attestation, manifest } = pinned;
    if (request.type === 'inspect') {
      const { source, offset, length } = request;
      if (source !== 'database' && source !== 'wal') throw new DiagnosticError('INVALID_SOURCE', null);
      if (length > budgets.maxInspectionBytes) throw new DiagnosticError('BUDGET_EXCEEDED', source);
      const bytes = await readExact(sources[source], offset, length, { kind: source, signal });
      return { captureId, source, span: { offset, length }, bytes: bytes.buffer };
    }
    if (request.type !== 'export') throw new DiagnosticError('INVALID_SOURCE', null);
    const plan = await adapter.planExport(databaseHeader, scan, {
      budgets, attestation, manifest, commitFrameNumber: request.commitFrameNumber, signal,
    });
    if (plan.status !== 'ready') {
      const { code, source, span } = plan.diagnostic;
      throw new DiagnosticError(code, source, span);
    }
    const chunks = [];
    let size = 0;
    const failWrite = () => new DiagnosticError('WRITE_FAILED', 'output');
    const sink = {
      async write(bytes) {
        checkCancelled(signal);
        size += bytes.length;
        if (size > plan.outputBytes || size > budgets.maxOutputBytes) throw failWrite();
        chunks.push(bytes);
      },
    };
    const { bytesWritten, pagesWritten } = await adapter.emitSnapshot(plan, sources, sink, { signal });
    checkCancelled(signal);
    const snapshot = new Blob(chunks, { type: 'application/octet-stream' });
    if (bytesWritten !== plan.outputBytes || pagesWritten !== plan.commit.databaseSize ||
        snapshot.size !== bytesWritten) throw failWrite();
    return { captureId, plan, bytesWritten, pagesWritten, snapshot };
  }

  return async request => {
    if (request?.version !== CONTRACT_VERSION || !Number.isSafeInteger(request.id) || request.id < 0) return;
    const { id } = request;
    const resultReply = result => post({ version: 1, id, type: 'result', result }, result.bytes ? [result.bytes] : []);
    if (request.type === 'cancel') {
      active.get(request.targetId)?.abort();
      resultReply({ targetId: request.targetId });
      return;
    }
    const controller = new AbortController();
    active.set(id, controller);
    try {
      const result = await operate(request, controller.signal);
      checkCancelled(controller.signal);
      resultReply(result);
    } catch (error) {
      const diagnostic = error instanceof DiagnosticError ? error : new DiagnosticError('UNKNOWN', null);
      post({ version: 1, id, type: 'error', diagnostic: diagnostic.toJSON() }, []);
    } finally {
      active.delete(id);
    }
  };
}

if (typeof WorkerGlobalScope !== 'undefined' && globalThis instanceof WorkerGlobalScope) {
  const handle = createWorkerHandler((message, transfer) => postMessage(message, transfer));
  addEventListener('message', event => handle(event.data));
}
