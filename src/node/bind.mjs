import { readFile } from 'node:fs/promises';

export async function bindModules() {
  const [database, analysis, planner, emitter] = await Promise.all([
    import('../core/database.mjs'),
    load('../analysis/scan.mjs'),
    load('../export/plan.mjs'),
    load('../export/emit.mjs'),
  ]);
  return {
    readDatabaseHeader: database.readDatabaseHeader,
    scanWal: analysis.scanWal,
    planExport: planner.planExport,
    emitSnapshot: emitter.emitSnapshot,
  };
}

async function load(path) {
  const url = new URL(path, import.meta.url);
  try {
    await readFile(url);
  } catch (error) {
    if (error.code === 'ENOENT') return import('./workbench/engine.mjs');
    throw error;
  }
  return import(url);
}
