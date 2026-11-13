/**
 * The Node binary the daemon starts its own helper processes with: the Team
 * Board shim (launched by each agent CLI), Claude's hook client, and npm for
 * daemon-run installs.
 *
 * Outside Electron that is this process's own Node. Inside the app the
 * daemon runs in Electron's utilityProcess, whose binary is the Electron
 * helper, so the app names a real Node in AR_NODE_BIN: the system `node`
 * for the self-alpha (Stage A), the bundled, signed Node for the beta
 * (Stage B, with Electron's RunAsNode fuse off). Never Electron with
 * ELECTRON_RUN_AS_NODE: that variable would reach npm's install scripts.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';

export class NodeRuntimeError extends Error {}

export function nodeBinary(env: NodeJS.ProcessEnv = process.env, versions: NodeJS.ProcessVersions = process.versions): string {
  const named = env.AR_NODE_BIN;
  if (named) {
    if (!path.isAbsolute(named)) throw new NodeRuntimeError(`AR_NODE_BIN must be an absolute path (got ${named.slice(0, 200)})`);
    try {
      fs.accessSync(named, fs.constants.X_OK);
    } catch {
      throw new NodeRuntimeError(`AR_NODE_BIN is not an executable file: ${named}`);
    }
    return fs.realpathSync(named);
  }
  if (versions.electron) {
    throw new NodeRuntimeError('no Node binary for agents: the app must set AR_NODE_BIN (the daemon runs inside Electron, whose binary is not Node)');
  }
  return process.execPath;
}
