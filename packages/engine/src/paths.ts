/**
 * Where the engine keeps its own state: the session registry, the PID file,
 * workflow runs and the run ledger.
 *
 * The daemon sets AR_DATA_DIR to its data directory; without it this is
 * `~/.agent-rooms`. Resolved at call time, but several modules call it once at
 * load, so set the variable before importing the engine.
 */

import * as os from 'node:os';
import * as path from 'node:path';

export function engineDataDir(): string {
  const root = process.env.AR_DATA_DIR || path.join(os.homedir(), '.agent-rooms');
  return path.join(root, 'engine');
}
