/** The sandboxed preload: exposes the typed API as window.agentRooms (./api.ts), nothing else. */
import { contextBridge, ipcRenderer } from 'electron';
import { createBridge } from './api.js';

contextBridge.exposeInMainWorld('agentRooms', createBridge(ipcRenderer));
