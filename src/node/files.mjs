import { createHash, randomUUID } from 'node:crypto';
import { link, open, unlink } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { DiagnosticError, checkCancelled } from '../core/contracts.mjs';
import { readExact } from '../core/bytes.mjs';

export async function withSources(paths, signal, use) {
  const handles = [];
  try {
    const sources = {};
    for (const kind of ['database', 'wal']) {
      checkCancelled(signal);
      let handle;
      let stat;
      try {
        handle = await open(paths[kind], 'r');
        handles.push(handle);
        stat = await handle.stat();
      } catch {
        throw new DiagnosticError('READ_FAILED', kind);
      }
      if (!stat.isFile() || !Number.isSafeInteger(stat.size)) throw new DiagnosticError('INVALID_SOURCE', kind);
      sources[kind] = {
        length: stat.size,
        async read(offset, length, { signal } = {}) {
          const bytes = Buffer.allocUnsafe(length);
          let received = 0;
          while (received < length) {
            checkCancelled(signal);
            const { bytesRead } = await handle.read(bytes, received, length - received, offset + received);
            if (!bytesRead) break;
            received += bytesRead;
          }
          checkCancelled(signal);
          return bytes.subarray(0, received);
        },
      };
    }
    return await use(sources);
  } finally {
    await Promise.all(handles.map(handle => handle.close()));
  }
}

export async function digest(source, kind, signal) {
  const hash = createHash('sha256');
  for (let offset = 0; offset < source.length; offset += 1024 * 1024) {
    const bytes = await readExact(source, offset, Math.min(1024 * 1024, source.length - offset), { kind, signal });
    hash.update(bytes);
  }
  checkCancelled(signal);
  return hash.digest('hex');
}

export async function publish(destination, plan, sources, emitSnapshot, signal) {
  checkCancelled(signal);
  const target = resolve(destination);
  const temporary = resolve(dirname(target), '.wal-proof-' + randomUUID() + '.tmp');
  const hash = createHash('sha256');
  let handle;
  let created = false;
  let total = 0;
  const sink = {
    async write(bytes) {
      if (bytes.length > plan.outputBytes - total) throw new DiagnosticError('WRITE_FAILED', 'output');
      for (let offset = 0; offset < bytes.length;) {
        checkCancelled(signal);
        const { bytesWritten } = await handle.write(bytes, offset, bytes.length - offset);
        if (!bytesWritten) throw new DiagnosticError('WRITE_FAILED', 'output');
        offset += bytesWritten;
      }
      total += bytes.length;
      hash.update(bytes);
    },
  };

  try {
    handle = await open(temporary, 'wx', 0o600);
    created = true;
    const { bytesWritten, pagesWritten } = await emitSnapshot(plan, sources, sink, { signal });
    if (total !== plan.outputBytes || bytesWritten !== total || pagesWritten !== plan.commit.databaseSize) {
      throw new DiagnosticError('WRITE_FAILED', 'output');
    }
    checkCancelled(signal);
    await handle.sync();
    await handle.close();
    handle = null;
    checkCancelled(signal);
    // The exclusive hard link is the publication point. An existing name always wins.
    await link(temporary, target);
    return { version: 1, plan, bytesWritten, pagesWritten, sha256: hash.digest('hex') };
  } finally {
    try {
      await handle?.close();
    } finally {
      if (created) await unlink(temporary);
    }
  }
}
