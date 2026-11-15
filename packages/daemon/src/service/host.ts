/**
 * The daemon behind a message port: in the app, Electron's utilityProcess
 * (its parentPort), so rooms keep running with the window closed; in tests,
 * a stand-in port. One protocol both ways:
 *
 *   main -> daemon: { type: 'request', request }  (an ApiRequest)
 *                   { type: 'shutdown' }           (ordered stop, then exit)
 *   daemon -> main: { type: 'ready', status }
 *                   { type: 'response', response } (an ApiResponse)
 *                   { type: 'stream', message }    (an ApiStream)
 *                   { type: 'stopped' }
 *                   { type: 'fatal', message }     (could not start)
 *
 * Every request is answered (DaemonApi.handle never throws); shutdown waits
 * for Daemon.stop(), so every audit event is written before the log closes.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AgentStatus, ApiResponse, ApiStream, StatusResult } from '@agent-rooms/protocol';
import { startDaemon, type Daemon, type DaemonOptions } from '../daemon.js';
import { buildKind } from '../features.js';
import { agentStatus } from './agents.js';
import { DaemonApi } from './api.js';
import { Dispatcher, type DispatcherOptions } from '../coordinator/dispatcher.js';
import { Integrator, type IntegratorOptions } from '../coordinator/integrator.js';
import { ChatService, type ChatServiceOptions } from '../chat/chat-service.js';
import { chatReadiness, type Readiness } from '../chat/start.js';
import { createUiNotifier, createUiPrompt } from './ui-prompt.js';

export type HostInbound = { type: 'request'; request: unknown } | { type: 'shutdown' };
export type HostOutbound =
  | { type: 'ready'; status: StatusResult }
  | { type: 'response'; response: ApiResponse }
  | { type: 'stream'; message: ApiStream }
  | { type: 'stopped' }
  | { type: 'fatal'; message: string };

export interface HostPort {
  post(message: HostOutbound): void;
  onMessage(listener: (message: unknown) => void): void;
}

export interface HostOptions {
  daemon?: Partial<DaemonOptions>;
  /** Tests: the agent status check. */
  agentStatus?: () => Promise<AgentStatus[]>;
  /** Tests: chat mode with stand-in agents; false turns chat mode off. */
  chat?: ChatServiceOptions | false;
  /** Tests: the readiness check. */
  readiness?: (vendor: AgentStatus['vendor']) => Promise<Readiness>;
  /** The dispatcher's options (tests: a stand-in starter), or false for none. */
  dispatcher?: DispatcherOptions | false;
  /** The integrator's options (tests: a stand-in check runner). Off when the dispatcher is. */
  integrator?: IntegratorOptions;
}

/** The daemon's own package version. */
export function daemonVersion(): string {
  const pkg = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../package.json');
  return (JSON.parse(fs.readFileSync(pkg, 'utf8')) as { version: string }).version;
}

/**
 * The build stamp the app's staging script wrote next to the staged daemon
 * (STAGED.json: commit plus a hash of uncommitted changes). Read once at
 * start, so it names the code this process is running. Absent outside the app.
 */
export function daemonStamp(): string | undefined {
  try {
    const file = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../STAGED.json');
    const stamp = (JSON.parse(fs.readFileSync(file, 'utf8')) as { stamp?: unknown }).stamp;
    return typeof stamp === 'string' && stamp.length <= 128 ? stamp : undefined;
  } catch {
    return undefined;
  }
}

export interface Host {
  daemon: Daemon;
  api: DaemonApi;
  chat?: ChatService;
  dispatcher?: Dispatcher;
  integrator?: Integrator;
  /** Resolves after the ordered stop. */
  stopped: Promise<void>;
}

/** Start the daemon on `port`. Resolves once it is ready (or rejects after posting `fatal`). */
export async function runHost(port: HostPort, options: HostOptions = {}): Promise<Host> {
  let daemon: Daemon;
  try {
    daemon = await startDaemon({ ...options.daemon });
  } catch (err) {
    port.post({ type: 'fatal', message: (err as Error).message.slice(0, 2_000) });
    throw err;
  }
  const build = buildKind();
  const stamp = daemonStamp();
  const chat = options.chat === false ? undefined : new ChatService(daemon, options.chat ?? {});
  const dispatcher = options.dispatcher === false ? undefined : new Dispatcher(daemon, options.dispatcher ?? {});
  const integrator = dispatcher ? new Integrator(daemon, dispatcher, options.integrator ?? {}) : undefined;
  const api = new DaemonApi(daemon, {
    ...(chat ? { chat } : {}),
    readiness: options.readiness ?? ((vendor) => chatReadiness(daemon, vendor)),
    version: daemonVersion(),
    build,
    ...(stamp ? { stamp } : {}),
    ...(dispatcher ? { dispatcher } : {}),
    ...(integrator ? { integrator } : {}),
    // M1 turns this on when the proxy enforces every agent's network.
    egressEnforced: () => false,
    agentStatus: options.agentStatus ?? (() => agentStatus()),
  });
  daemon.approvals.setPrompt(createUiPrompt(api));
  daemon.approvals.setNotifier(createUiNotifier(api));
  api.subscribe((message) => port.post({ type: 'stream', message }));

  let resolveStopped: () => void = () => undefined;
  const stopped = new Promise<void>((r) => (resolveStopped = r));
  let stopping = false;
  port.onMessage((raw) => {
    const m = (raw && typeof raw === 'object' ? raw : {}) as Partial<HostInbound>;
    if (m.type === 'request') {
      void api.handle((m as { request: unknown }).request).then((response) => port.post({ type: 'response', response }));
    } else if (m.type === 'shutdown' && !stopping) {
      stopping = true;
      // Running checks, task agents (stopped and cleaned up), then chat agents and their checkouts, while the event log is open; then the ordered stop.
      integrator?.stop();
      void (dispatcher?.stop() ?? Promise.resolve())
        .then(() => chat?.stop())
        .then(() => {
          api.close();
          return daemon.stop();
        })
        .then(() => {
        port.post({ type: 'stopped' });
        resolveStopped();
      });
    }
  });
  // Tasks a crash or quit left half done are failed and cleaned up (their work saved as patches).
  // Then finished tasks go back through the integrator.
  if (dispatcher)
    void dispatcher
      .recover()
      .catch((err: Error) => daemon.logger.warn('dispatcher recovery failed', { error: err.message }))
      .then(() => integrator?.recover())
      .catch((err: Error) => daemon.logger.warn('integrator recovery failed', { error: err.message }));
  port.post({ type: 'ready', status: { version: daemonVersion(), build, egressEnforced: false, ...(stamp ? { stamp } : {}) } });
  return { daemon, api, ...(chat ? { chat } : {}), ...(dispatcher ? { dispatcher } : {}), ...(integrator ? { integrator } : {}), stopped };
}
