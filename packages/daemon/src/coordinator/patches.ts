/**
 * Unfinished work of failed or stopped tasks, saved as patches before their
 * worktrees are removed (the cleanup the owner approved on 2026-11-15):
 *
 * - `<dataDir>/patches/<room>/<task>.patch` plus a small `.json` with what it
 *   is. Folders 0700, files 0600: readable only by the owner.
 * - Kept 7 days, then deleted (prune(), run at start and every hour); the
 *   owner can delete one sooner from the room.
 * - Scanned with the secret scrubber's named patterns when saved. The patch
 *   is kept exactly as the agent left it (it is the owner's to read); a hit
 *   only sets `secretWarning`, and the room says so without showing the match.
 *   No entropy pass: a binary patch and git object ids would always trip it.
 * - Never applied anywhere by the daemon.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { UUID_RE, type PatchWire } from '@agent-rooms/protocol';
import { scrubText } from '../security/scrub.js';

export const PATCH_KEEP_MS = 7 * 24 * 60 * 60_000;

interface PatchMeta {
  taskId: string;
  agent: string;
  title: string;
  savedAt: string;
  files: number;
  bytes: number;
  /** Labels of what looked like secrets (never the matches). */
  findings: string[];
}

const ownerDir = (dir: string) => {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
};

/** Write a file only the owner can read, replacing any earlier one atomically. */
function writePrivate(file: string, data: string): void {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, data, { mode: 0o600, flag: 'w' });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, file);
}

export class PatchStore {
  readonly dir: string;

  constructor(
    dataDir: string,
    private readonly now: () => Date = () => new Date(),
  ) {
    this.dir = path.join(dataDir, 'patches');
  }

  private paths(roomId: string, taskId: string) {
    if (!UUID_RE.test(roomId) || !UUID_RE.test(taskId)) throw new Error('patch ids must be lower-case UUIDs');
    const room = path.join(this.dir, roomId);
    return { room, patch: path.join(room, `${taskId}.patch`), meta: path.join(room, `${taskId}.json`) };
  }

  /** Save a task's unfinished work. Returns what the room is told. */
  save(roomId: string, taskId: string, info: { agent: string; title: string }, patch: string, files: string[]): PatchWire {
    const p = this.paths(roomId, taskId);
    ownerDir(this.dir);
    ownerDir(p.room);
    const findings = [...new Set(scrubText(patch, { entropy: false }).findings)];
    const meta: PatchMeta = { taskId, agent: info.agent, title: info.title.slice(0, 200), savedAt: this.now().toISOString(), files: files.length, bytes: Buffer.byteLength(patch), findings };
    writePrivate(p.patch, patch);
    writePrivate(p.meta, `${JSON.stringify(meta)}\n`);
    return this.wire(meta, p.patch);
  }

  list(roomId: string): PatchWire[] {
    if (!UUID_RE.test(roomId)) return [];
    const room = path.join(this.dir, roomId);
    if (!fs.existsSync(room)) return [];
    return fs
      .readdirSync(room)
      .filter((f) => f.endsWith('.json'))
      .flatMap((f) => {
        try {
          const meta = JSON.parse(fs.readFileSync(path.join(room, f), 'utf8')) as PatchMeta;
          const file = path.join(room, `${meta.taskId}.patch`);
          return UUID_RE.test(meta.taskId) && fs.existsSync(file) ? [this.wire(meta, file)] : [];
        } catch {
          return [];
        }
      })
      .sort((a, b) => b.savedAt.localeCompare(a.savedAt));
  }

  /** Delete one patch now. False when there was none. */
  delete(roomId: string, taskId: string): boolean {
    const p = this.paths(roomId, taskId);
    const had = fs.existsSync(p.patch) || fs.existsSync(p.meta);
    fs.rmSync(p.patch, { force: true });
    fs.rmSync(p.meta, { force: true });
    return had;
  }

  /** Delete every patch older than 7 days. Returns how many. */
  prune(): number {
    if (!fs.existsSync(this.dir)) return 0;
    let n = 0;
    for (const roomId of fs.readdirSync(this.dir).filter((d) => UUID_RE.test(d))) {
      for (const p of this.list(roomId)) {
        if (Date.parse(p.expiresAt) <= this.now().getTime()) n += this.delete(roomId, p.taskId) ? 1 : 0;
      }
    }
    return n;
  }

  private wire(meta: PatchMeta, file: string): PatchWire {
    return {
      taskId: meta.taskId,
      agent: meta.agent,
      title: meta.title,
      savedAt: meta.savedAt,
      expiresAt: new Date(Date.parse(meta.savedAt) + PATCH_KEEP_MS).toISOString(),
      files: meta.files,
      bytes: meta.bytes,
      secretWarning: meta.findings.length > 0,
      path: file,
    };
  }
}
