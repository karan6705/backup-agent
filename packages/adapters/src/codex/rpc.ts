/**
 * Newline-delimited JSON-RPC 2.0 over a child process's stdio, as `codex
 * app-server --listen stdio://` speaks it. Server-to-client requests go to
 * one handler; a handler that throws answers with an error, which codex
 * treats as a refusal.
 */

import { EventEmitter } from 'node:events';
import * as readline from 'node:readline';
import type { Readable, Writable } from 'node:stream';

export class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
    this.name = 'RpcError';
  }
}

/** -32601: method not found. Every server request we do not handle gets this, i.e. a no. */
export const METHOD_NOT_FOUND = -32601;

type Pending = { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> };

export class JsonRpcPeer extends EventEmitter {
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private requestHandler: ((method: string, params: unknown) => Promise<unknown>) | undefined;
  private closed = false;

  constructor(
    input: Readable,
    private readonly output: Writable,
  ) {
    super();
    readline.createInterface({ input }).on('line', (line) => this.receive(line));
    input.on('close', () => this.close(new Error('the app-server closed its output')));
  }

  /** Server-to-client requests. Return the result, or throw (RpcError) to answer with an error. */
  onRequest(handler: (method: string, params: unknown) => Promise<unknown>): void {
    this.requestHandler = handler;
  }

  request<R>(method: string, params: unknown, timeoutMs = 60_000): Promise<R> {
    if (this.closed) return Promise.reject(new Error('the app-server is gone'));
    const id = this.nextId++;
    return new Promise<R>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} got no answer in ${timeoutMs} ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      this.write({ jsonrpc: '2.0', id, method, params });
    });
  }

  notify(method: string, params?: unknown): void {
    this.write({ jsonrpc: '2.0', method, ...(params === undefined ? {} : { params }) });
  }

  close(reason = new Error('closed')): void {
    if (this.closed) return;
    this.closed = true;
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(reason);
    }
    this.pending.clear();
    this.emit('close');
  }

  private write(message: object): void {
    if (!this.closed) this.output.write(`${JSON.stringify(message)}\n`);
  }

  private receive(line: string): void {
    let m: { id?: number | string; method?: string; params?: unknown; result?: unknown; error?: { code: number; message: string } };
    try {
      m = JSON.parse(line) as typeof m;
    } catch {
      return; // Not a protocol line.
    }
    if (m.method !== undefined && m.id !== undefined) {
      void this.answer(m.id, m.method, m.params);
    } else if (m.method !== undefined) {
      this.emit('notification', m.method, m.params);
    } else if (typeof m.id === 'number' && this.pending.has(m.id)) {
      const p = this.pending.get(m.id)!;
      this.pending.delete(m.id);
      clearTimeout(p.timer);
      if (m.error) p.reject(new RpcError(m.error.code, m.error.message));
      else p.resolve(m.result);
    }
  }

  private async answer(id: number | string, method: string, params: unknown): Promise<void> {
    try {
      if (!this.requestHandler) throw new RpcError(METHOD_NOT_FOUND, `no handler for ${method}`);
      this.write({ jsonrpc: '2.0', id, result: await this.requestHandler(method, params) });
    } catch (err) {
      const code = err instanceof RpcError ? err.code : -32603;
      this.write({ jsonrpc: '2.0', id, error: { code, message: err instanceof Error ? err.message : 'refused' } });
    }
  }
}
