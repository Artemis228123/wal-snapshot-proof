import { readFile } from 'node:fs/promises';

function readCapture(name) {
  return readFile(new URL('./capture/' + name, import.meta.url));
}

export async function readDemoRecord() {
  return JSON.parse(await readCapture('queue.json'));
}

export async function makeDemoCapture() {
  const [database, wal, metadata] = await Promise.all([
    readCapture('database.bin'), readCapture('wal.bin'), readDemoRecord(),
  ]);
  return { database, wal, ...metadata };
}
