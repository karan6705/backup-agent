/**
 * The credential leak scan the live tests run at the end of a room.
 *
 * It looks for token shapes, so a leak shows without us ever reading codex's
 * stored login, in everything of ours a token could reach: events, the
 * database bytes, log lines, the daemon's data folder, and the worktrees.
 *
 * In a worktree it skips folders a package manager installs (an approved
 * `npm install zod` brings zod's own JWT-shaped test fixtures). Every other
 * file in the worktree, so every file an agent wrote, is still scanned.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Daemon } from '../daemon.js';
import { databaseFiles } from '../store/db.js';
import { OTHER_ROOM, ROOM } from './fixtures.js';

/** JWTs (ChatGPT access and id tokens), the OAuth field names, and refresh tokens. */
export const TOKEN_SHAPES = [/eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\./, /"(access|refresh|id)_token"/, /\brt_[A-Za-z0-9_-]{20,}/];

/** Folders package managers fill with third-party code. Skipped in worktrees only, at any depth. */
export const DEPENDENCY_DIRS: ReadonlySet<string> = new Set([
  'node_modules',
  'bower_components',
  'jspm_packages',
  '.pnpm-store',
  '.yarn',
  '.venv',
  'venv',
  '__pypackages__',
]);

/** Every regular file under `dir`, not following links, leaving out folders named in `skip`. */
export function filesUnder(dir: string, skip: ReadonlySet<string> = new Set()): string[] {
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!skip.has(entry.name)) out.push(...filesUnder(full, skip));
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

/** A worktree's files without installed dependencies: what the agents wrote, plus the repo itself. */
export function worktreeFiles(worktree: string): string[] {
  return filesUnder(worktree, DEPENDENCY_DIRS);
}

/** Findings for one text: each token shape it matches, and each known secret it holds. */
export function leaksIn(where: string, text: string, secrets: string[] = []): string[] {
  const found: string[] = [];
  for (const shape of TOKEN_SHAPES) if (shape.test(text)) found.push(`${where} matches ${shape}`);
  for (const secret of secrets) if (text.includes(secret)) found.push(`${where} holds the API key`);
  return found;
}

/** Findings for files read as raw bytes. */
export function leaksInFiles(files: string[], secrets: string[] = []): string[] {
  return files.flatMap((f) => leaksIn(f, fs.readFileSync(f).toString('latin1'), secrets));
}

/** Everything of ours a token could leak into: events, the database bytes, log lines, our data folder, and the worktrees. */
export function leakScan(daemon: Daemon, logs: string[], worktrees: string[], secrets: string[] = []): string[] {
  const found: string[] = [];
  for (const room of [ROOM, OTHER_ROOM]) found.push(...leaksIn(`events ${room}`, JSON.stringify(daemon.store.events(room)), secrets));
  const dbFiles = databaseFiles(path.join(daemon.dataDir, 'rooms.db')).filter((x) => fs.existsSync(x));
  found.push(...leaksInFiles(dbFiles, secrets));
  found.push(...leaksIn('logs', logs.join('\n'), secrets));
  found.push(...leaksInFiles([...filesUnder(daemon.dataDir), ...worktrees.flatMap(worktreeFiles)], secrets));
  return found;
}
