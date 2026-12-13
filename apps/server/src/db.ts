/* The library database: SQLite (node:sqlite, built into Node 22.13+), one file in the data
 * directory. Documents, their clean-ups, recordings and companions; recording segments are files
 * next to it (store.ts) with their sizes indexed here. Migrations are numbered and run once. */
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const MIGRATIONS: string[] = [
  `CREATE TABLE documents (
     id TEXT PRIMARY KEY,
     -- the file, stored once by its hash; one document per file (per owner, once there are users)
     sha256 TEXT NOT NULL UNIQUE,
     name TEXT NOT NULL, size INTEGER NOT NULL, kind TEXT NOT NULL,
     title TEXT NOT NULL, author TEXT NOT NULL DEFAULT '', words INTEGER NOT NULL,
     toc TEXT NOT NULL DEFAULT '[]', cover TEXT,
     added_at INTEGER NOT NULL, last_opened INTEGER NOT NULL, finished_at INTEGER,
     pos_index INTEGER, pos_at INTEGER,
     last_cleanup_id TEXT, last_recording_id TEXT
   );
   CREATE TABLE cleanups (
     id TEXT PRIMARY KEY,
     document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
     name TEXT NOT NULL, origin TEXT NOT NULL,
     created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
     rev INTEGER NOT NULL DEFAULT 1, marks INTEGER NOT NULL DEFAULT 0,
     map TEXT
   );
   CREATE INDEX cleanups_doc ON cleanups(document_id);
   CREATE TABLE recordings (
     id TEXT PRIMARY KEY,
     document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
     cleanup_id TEXT REFERENCES cleanups(id) ON DELETE CASCADE,
     voice TEXT NOT NULL, ks REAL NOT NULL, format TEXT NOT NULL,
     created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
     meta TEXT
   );
   CREATE INDEX recordings_doc ON recordings(document_id);
   CREATE TABLE segments (
     recording_id TEXT NOT NULL REFERENCES recordings(id) ON DELETE CASCADE,
     key TEXT NOT NULL, size INTEGER NOT NULL,
     PRIMARY KEY (recording_id, key)
   ) WITHOUT ROWID;`,
  // companion documents: summaries, notes, attached files (stored in files/ by their hash)
  `CREATE TABLE companions (
     id TEXT PRIMARY KEY,
     document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
     kind TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL DEFAULT '',
     sha256 TEXT, file_kind TEXT, scope TEXT,
     created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, rev INTEGER NOT NULL DEFAULT 1
   );
   CREATE INDEX companions_doc ON companions(document_id);
   CREATE INDEX companions_sha ON companions(sha256);`,
];

export function openDb(dataDir: string): DatabaseSync {
  mkdirSync(dataDir, { recursive: true });
  const db = new DatabaseSync(join(dataDir, 'reader.db'));
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  const version = (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
  for (let v = version; v < MIGRATIONS.length; v++) {
    db.exec('BEGIN');
    try {
      db.exec(MIGRATIONS[v]);
      db.exec(`PRAGMA user_version = ${v + 1}`);
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  }
  return db;
}
