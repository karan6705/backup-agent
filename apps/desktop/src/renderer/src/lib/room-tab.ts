import { create } from 'zustand';

/** Which part of a room is showing: the chat or the plan board. */
export const useRoomTab = create<{ tab: 'chat' | 'plan'; set(tab: 'chat' | 'plan'): void }>((set) => ({ tab: 'chat', set: (tab) => set({ tab }) }));
