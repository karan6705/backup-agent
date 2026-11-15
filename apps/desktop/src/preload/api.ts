/**
 * What the page may call: exactly the typed API, nothing else. No
 * ipcRenderer, no Node, no channel names the page chooses. Kept apart from
 * the contextBridge call so a test can check the surface.
 */

import type { ApiResponse, ApiStream } from '@agent-rooms/protocol';

export interface AgentRoomsBridge {
  /** One API request (protocol/src/api.ts); the daemon checks it. */
  request(method: string, params?: unknown): Promise<ApiResponse>;
  /** Every stream message (events, cards, notices). Returns an unsubscribe function. */
  onStream(listener: (message: ApiStream) => void): () => void;
  /** Ask the owner for a folder with the system's own folder picker (run by the main process). Undefined when they cancel. */
  pickFolder(): Promise<string | undefined>;
}

interface IpcLike {
  invoke(channel: string, ...args: unknown[]): Promise<unknown>;
  on(channel: string, listener: (event: unknown, ...args: unknown[]) => void): void;
  removeListener(channel: string, listener: (event: unknown, ...args: unknown[]) => void): void;
}

export function createBridge(ipc: IpcLike): AgentRoomsBridge {
  return Object.freeze({
    request: (method: string, params?: unknown) => {
      if (typeof method !== 'string') return Promise.reject(new Error('method must be a string'));
      // Structured clone strips functions and prototypes; the daemon parses the rest.
      return ipc.invoke('api:request', method, params ?? {}) as Promise<ApiResponse>;
    },
    onStream: (listener: (message: ApiStream) => void) => {
      if (typeof listener !== 'function') throw new Error('listener must be a function');
      // The page never sees the IPC event object (it carries sender details).
      const wrapped = (_event: unknown, message: unknown) => listener(message as ApiStream);
      ipc.on('api:stream', wrapped);
      return () => ipc.removeListener('api:stream', wrapped);
    },
    // No arguments: the page cannot choose where the picker starts or what it says.
    pickFolder: async () => {
      const picked = await ipc.invoke('dialog:pick-folder');
      return typeof picked === 'string' ? picked : undefined;
    },
  });
}
