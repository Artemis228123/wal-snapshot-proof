import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { queueReference, sha256 } from './oracle.mjs';

const fixtures = new URL('../fixtures/', import.meta.url);
const temp = await mkdtemp(join(tmpdir(), 'wal-proof-freeze-'));
const live = join(temp, 'live.sqlite');
const db = new DatabaseSync(live);

async function checkpointHash(name, database, wal, reference) {
  const image = join(temp, name + '.sqlite');
  await writeFile(image, database);
  await writeFile(image + '-wal', wal);
  const sqlite = new DatabaseSync(image);
  try {
    assert.deepEqual(queueReference(sqlite), reference);
    assert.equal(sqlite.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get().busy, 0);
  } finally {
    sqlite.close();
  }
  const bytes = await readFile(image);
  return { imageSha256: sha256(bytes), outputBytes: bytes.length };
}

try {
  db.exec(`
    PRAGMA page_size=4096;
    PRAGMA auto_vacuum=FULL;
    CREATE TABLE jobs(id INTEGER PRIMARY KEY, name TEXT, state TEXT, attempts INTEGER, payload TEXT);
    BEGIN;
    WITH RECURSIVE ids(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM ids WHERE i<256)
    INSERT INTO jobs SELECT i, 'job-' || i, 'queued', 0, hex(zeroblob(1750)) FROM ids;
    UPDATE jobs SET name='rebuild-index' WHERE id=42;
    COMMIT;
    PRAGMA journal_mode=WAL;
    PRAGMA wal_autocheckpoint=0;
  `);
  const database = await readFile(live);
  const cases = {};
  let wal;
  for (const [name, sql] of [
    ['clean', "UPDATE jobs SET state='running', attempts=1"],
    ['replaced', "UPDATE jobs SET state='completed', attempts=2"],
    ['truncated', 'DELETE FROM jobs WHERE id>64'],
  ]) {
    db.exec(sql);
    wal = await readFile(live + '-wal');
    const reference = queueReference(db);
    assert.deepEqual(reference.integrity, ['ok']);
    cases[name] = {
      walBytes: wal.length,
      commitFrameNumber: (wal.length - 32) / (4096 + 24),
      ...await checkpointHash(name, database, wal, reference),
      reference,
    };
  }
  const demoPath = join(temp, 'demo.sqlite');
  await copyFile(new URL('../src/node/capture/database.bin', import.meta.url), demoPath);
  await copyFile(new URL('../src/node/capture/wal.bin', import.meta.url), demoPath + '-wal');
  const demo = new DatabaseSync(demoPath);
  let demoReference;
  try {
    demoReference = queueReference(demo);
    assert.deepEqual(demoReference.integrity, ['ok']);
  } finally {
    demo.close();
  }
  await mkdir(fixtures, { recursive: true });
  const manifest = {
    sqliteVersion: db.prepare('SELECT sqlite_version() AS version').get().version,
    pageSize: 4096,
    databaseBytes: database.length,
    databaseSha256: sha256(database),
    walBytes: wal.length,
    walSha256: sha256(wal),
    cases,
    demoReference,
  };
  await writeFile(new URL('queue-base.bin', fixtures), database);
  await writeFile(new URL('queue-wal.bin', fixtures), wal);
  await writeFile(new URL('queue-reference.json', fixtures), JSON.stringify(manifest, null, 2) + '\n');
} finally {
  db.close();
  await rm(temp, { recursive: true, force: true });
}
