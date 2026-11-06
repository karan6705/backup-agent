/**
 * Opening the room database: owner-only permissions, WAL, one writer.
 */

import Database from 'better-sqlite3';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { DB_SCHEMA_VERSION, EVENTS_DDL, PROJECTION_DDL, PROJECTION_TABLES } from './schema.js';

export type Db = Database.Database;

export class DatabaseLockedError extends Error {
  constructor(file: string) {
    super(`${file} is open in another daemon; only one writer may hold a room database`);
    this.name = 'DatabaseLockedError';
  }
}

const OWNER_ONLY_FILE = 0o600;
const OWNER_ONLY_DIR = 0o700;

/** The database file and its WAL, which SQLite creates beside it. */
export function databaseFiles(file: string): string[] {
  return [file, `${file}-wal`, `${file}-shm`];
}

function tightenPermissions(file: string): void {
  for (const f of databaseFiles(file)) {
    if (fs.existsSync(f)) fs.chmodSync(f, OWNER_ONLY_FILE);
  }
}

/**
 * Open (creating if needed) the room database.
 *
 * - The directory is 0700 and the database file is created 0600 before SQLite
 *   touches it. SQLite gives the WAL the database file's mode; the modes are
 *   checked again after the first write as a backstop.
 * - `locking_mode=EXCLUSIVE` is set before WAL is enabled, so the first write
 *   takes a lock this connection keeps until it closes. A second daemon on the
 *   same file fails at once (busy_timeout 0) instead of interleaving writes.
 * - `synchronous=FULL`: an appended event survives power loss once append returns.
 */
export interface OpenedDatabase {
  db: Db;
  /** The database was on an older schema: its projection tables were dropped and need a rebuild. */
  projectionsDropped: boolean;
}

export function openDatabase(file: string): OpenedDatabase {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: OWNER_ONLY_DIR });
  fs.chmodSync(dir, OWNER_ONLY_DIR);
  if (!fs.existsSync(file)) fs.closeSync(fs.openSync(file, 'wx', OWNER_ONLY_FILE));
  tightenPermissions(file);

  const db = new Database(file, { timeout: 0 });
  let projectionsDropped = false;
  try {
    db.pragma('locking_mode = EXCLUSIVE');
    db.pragma('journal_mode = WAL');
    db.pragma('synchronous = FULL');
    db.pragma('foreign_keys = ON');
    projectionsDropped = migrate(db);
  } catch (err) {
    db.close();
    if ((err as { code?: string }).code === 'SQLITE_BUSY') throw new DatabaseLockedError(file);
    throw err;
  }
  tightenPermissions(file);
  return { db, projectionsDropped };
}

/** Returns true when an older database's projection tables were dropped. */
function migrate(db: Db): boolean {
  const version = db.pragma('user_version', { simple: true }) as number;
  if (version > DB_SCHEMA_VERSION) {
    throw new Error(`room database schema ${version} is newer than this daemon (${DB_SCHEMA_VERSION})`);
  }
  // Projections hold nothing the log does not, so an older schema's tables
  // are dropped here and rebuilt from the events by the caller.
  const stale = version > 0 && version < DB_SCHEMA_VERSION;
  // Always a write, even when there is nothing to migrate: it takes the
  // exclusive lock now rather than at the first append.
  db.transaction(() => {
    if (stale) for (const table of PROJECTION_TABLES) db.exec(`DROP TABLE IF EXISTS ${table}`);
    db.exec(EVENTS_DDL);
    db.exec(PROJECTION_DDL);
    db.pragma(`user_version = ${DB_SCHEMA_VERSION}`);
  }).immediate();
  return stale;
}
