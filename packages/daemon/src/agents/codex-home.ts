/**
 * The persistent CODEX_HOME for Codex subscription mode holds codex's own
 * ChatGPT login (auth.json, written by codex as 0600; verified on 0.165.0).
 * Before every sign-in and every subscription session we make sure that:
 *
 * - the folder is a real folder (not a link) and owner-only (0700);
 * - Time Machine leaves it out of backups (`tmutil addexclusion`, a sticky
 *   exclusion stored on the folder itself; no admin rights needed). On macOS
 *   27 addexclusion writes the exclusion at once but then takes about 11 s to
 *   exit, so we ask `tmutil isexcluded` first (well under a second) and judge
 *   the result by asking again, not by addexclusion's exit;
 * - auth.json, if codex has written one, is a plain file readable only by the
 *   owner. We look at its metadata (lstat) and fix its mode; we never open it.
 */

import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Logger } from '../logger.js';

export const TMUTIL = '/usr/bin/tmutil';

export interface SecureCodexHomeOptions {
  /** The tmutil binary; null skips the backup exclusion (tests). Ignored off macOS. */
  tmutil?: string | null;
  logger?: Pick<Logger, 'warn'>;
  platform?: NodeJS.Platform;
  /** The vendor's login files inside the home, checked by metadata only. Default codex's auth.json. */
  credentialFiles?: string[];
}

export async function secureCodexHome(home: string, options: SecureCodexHomeOptions = {}): Promise<void> {
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  const st = fs.lstatSync(home);
  if (!st.isDirectory()) throw new Error(`${home} must be a folder, not a link or file`);
  if (st.uid !== process.getuid?.()) throw new Error(`${home} belongs to another user`);
  fs.chmodSync(home, 0o700);

  for (const name of options.credentialFiles ?? ['auth.json']) {
    const file = path.join(home, name);
    const a = lstatOrNull(file);
    if (!a) continue;
    if (!a.isFile()) throw new Error(`${file} must be a plain file, not a link`);
    if ((a.mode & 0o077) !== 0) {
      fs.chmodSync(file, 0o600);
      options.logger?.warn('a login file was readable by others; set it to owner-only', { file });
    }
  }

  const tmutil = options.tmutil === undefined ? TMUTIL : options.tmutil;
  if ((options.platform ?? process.platform) === 'darwin' && tmutil) {
    if (await isExcluded(tmutil, home)) return;
    let error: unknown;
    try {
      await run(tmutil, ['addexclusion', home], ADD_EXCLUSION_TIMEOUT_MS);
    } catch (err) {
      error = err;
    }
    if (!(await isExcluded(tmutil, home))) {
      options.logger?.warn('could not exclude the login folder from Time Machine backups', {
        folder: home,
        error: error === undefined ? 'tmutil still reports the folder as included' : String(error),
      });
    }
  }
}

function lstatOrNull(file: string): fs.Stats | null {
  try {
    return fs.lstatSync(file);
  } catch {
    return null;
  }
}

/** addexclusion's slow exit (about 11 s on macOS 27) must fit well inside this. */
const ADD_EXCLUSION_TIMEOUT_MS = 60_000;

/** `tmutil isexcluded` prints `[Excluded]  <path>` or `[Included]  <path>`. Anything else counts as not excluded. */
async function isExcluded(tmutil: string, folder: string): Promise<boolean> {
  try {
    return (await run(tmutil, ['isexcluded', folder], 10_000)).trimStart().startsWith('[Excluded]');
  } catch {
    return false;
  }
}

function run(bin: string, args: string[], timeout: number): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { shell: false, timeout }, (err, stdout) => (err ? reject(err) : resolve(String(stdout))));
  });
}

/**
 * The same protections for any app-owned login home: grok's GROK_HOME
 * (auth.json) and gemini's GEMINI_CLI_HOME (.gemini/gemini-credentials.json).
 */
export const secureLoginHome = secureCodexHome;
