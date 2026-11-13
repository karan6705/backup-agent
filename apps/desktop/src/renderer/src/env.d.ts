import type { AgentRoomsBridge } from '../../preload/api';

declare global {
  interface Window {
    agentRooms: AgentRoomsBridge;
  }
}
export {};
