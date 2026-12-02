import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

export function queueReference(db) {
  const integrity = db.prepare('PRAGMA integrity_check').all().map(row => row.integrity_check);
  const columns = db.prepare("SELECT name FROM pragma_table_info('jobs') ORDER BY cid").all();
  const rows = db.prepare('SELECT * FROM jobs ORDER BY id').all().map(row =>
    columns.map(({ name }) => row[name]));
  const job = db.prepare('SELECT id, name, state, attempts FROM jobs WHERE id = 42').get();
  return { integrity, rows: rows.length, rowSha256: sha256(JSON.stringify(rows)), job: { ...job } };
}

export function readQueueReference(path) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return queueReference(db);
  } finally {
    db.close();
  }
}
