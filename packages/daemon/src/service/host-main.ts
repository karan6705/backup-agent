/**
 * Entry point for the daemon's Electron utilityProcess. Talks to the app's
 * main process over parentPort (./host.ts has the protocol). The data folder
 * comes from AR_DATA_DIR (set by the app), else ~/.agent-rooms.
 */

import { runHost, type HostOutbound } from './host.js';

interface ParentPort {
  postMessage(message: unknown): void;
  on(event: 'message', listener: (e: { data: unknown }) => void): void;
}

const parentPort = (process as unknown as { parentPort?: ParentPort }).parentPort;
if (!parentPort) {
  process.stderr.write('host-main runs only inside an Electron utilityProcess\n');
  process.exit(2);
}
// The shell (or VS Code) may have set it; children such as the board shim must not inherit it by accident.
delete process.env.ELECTRON_RUN_AS_NODE;

const host = await runHost({
  post: (m: HostOutbound) => parentPort.postMessage(m),
  onMessage: (listener) => parentPort.on('message', (e) => listener(e.data)),
}).catch(() => process.exit(1));
await host.stopped;
process.exit(0);
