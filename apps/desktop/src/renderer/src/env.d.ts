import type { AgentRoomsBridge } from '../../preload/api';

declare global {
  /** This page's build stamp (electron.vite.config.ts). */
  const __AR_STAMP__: string;
  interface Window {
    agentRooms: AgentRoomsBridge;
  }
}
export {};
