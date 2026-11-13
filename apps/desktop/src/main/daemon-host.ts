/**
 * The room daemon in an Electron utilityProcess (packages/daemon/src/service/
 * host.ts has the other side). Rooms keep running while no window is open;
 * quitting the app asks the daemon for its ordered stop and waits for it, so
 * every audit event is written before the log closes.
 *
 * The main process assigns request ids itself, so a renderer cannot answer
 * for another request or collide with one.
 */

import { utilityProcess, type UtilityProcess } from 'electron';
import { API_VERSION, type ApiResponse, type ApiStream, type StatusResult } from '@agent-rooms/protocol';

type Outbound =
  | { type: 'ready'; status: StatusResult }
  | { type: 'response'; response: ApiResponse }
  | { type: 'stream'; message: ApiStream }
  | { type: 'stopped' }
  | { type: 'fatal'; message: string };

export interface DaemonHostOptions {
  /** The staged daemon's dist/service/host-main.js. */
  entry: string;
  env: Record<string, string>;
  log: (line: string) => void;
}

export class DaemonHost {
  private child: UtilityProcess | undefined;
  private nextId = 1;
  private readonly pending = new Map<number, (r: ApiResponse) => void>();
  private readonly streamListeners = new Set<(m: ApiStream) => void>();
  private ready: Promise<StatusResult> | undefined;
  private stopping: Promise<void> | undefined;

  constructor(private readonly options: DaemonHostOptions) {}

  /** Start the daemon; resolves with its status once it is ready. */
  start(): Promise<StatusResult> {
    this.ready ??= new Promise((resolve, reject) => {
      const child = utilityProcess.fork(this.options.entry, [], { env: this.options.env, serviceName: 'Agent Rooms daemon', stdio: 'pipe' });
      this.child = child;
      child.stdout?.on('data', (d: Buffer) => this.options.log(String(d).trimEnd()));
      child.stderr?.on('data', (d: Buffer) => this.options.log(String(d).trimEnd()));
      child.on('message', (m: Outbound) => {
        switch (m?.type) {
          case 'ready':
            resolve(m.status);
            return;
          case 'fatal':
            reject(new Error(`the daemon could not start: ${m.message}`));
            return;
          case 'response': {
            const done = this.pending.get(m.response.id);
            this.pending.delete(m.response.id);
            done?.(m.response);
            return;
          }
          case 'stream':
            for (const l of this.streamListeners) l(m.message);
            return;
          case 'stopped':
            this.options.log('daemon stopped');
            return;
        }
      });
      child.on('exit', (code) => {
        this.options.log(`daemon exited (${code})`);
        for (const [id, done] of this.pending) done({ v: API_VERSION, id, ok: false, error: { code: 'failed', message: 'the daemon is not running' } });
        this.pending.clear();
        this.child = undefined;
        reject(new Error(`the daemon exited before it was ready (${code})`));
      });
    });
    return this.ready;
  }

  /** One API request; the daemon parses and checks it. */
  async request(method: string, params: unknown): Promise<ApiResponse> {
    await this.start();
    const child = this.child;
    const id = this.nextId++;
    if (!child || this.stopping) return { v: API_VERSION, id, ok: false, error: { code: 'failed', message: 'the daemon is not running' } };
    return new Promise((resolve) => {
      this.pending.set(id, resolve);
      child.postMessage({ type: 'request', request: { v: API_VERSION, id, method, params } });
    });
  }

  onStream(listener: (m: ApiStream) => void): () => void {
    this.streamListeners.add(listener);
    return () => this.streamListeners.delete(listener);
  }

  /** Ordered stop: the daemon stops its agents, waits for installs, closes its log, then exits. */
  stop(timeoutMs = 60_000): Promise<void> {
    this.stopping ??= new Promise((resolve) => {
      const child = this.child;
      if (!child) return resolve();
      const timer = setTimeout(() => {
        this.options.log('the daemon did not stop in time; ending it');
        child.kill();
      }, timeoutMs);
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
      child.postMessage({ type: 'shutdown' });
    });
    return this.stopping;
  }
}
