/**
 * A room's timeline for the page: every event, paged in, then followed on
 * the stream. The daemon's event log is the only source; this only mirrors
 * it. Cards and agent activity live in ../live.ts.
 */

import type { StoredEvent } from '@agent-rooms/protocol';
import { useEffect, useState } from 'react';
import { api, onStream } from './api';

/** Every event of a room, in order: history first, then live. */
export function useRoomEvents(roomId: string): { events: StoredEvent[]; error?: string } {
  const [events, setEvents] = useState<StoredEvent[]>([]);
  const [error, setError] = useState<string>();
  useEffect(() => {
    let live = true;
    setEvents([]);
    setError(undefined);
    const seen = new Map<number, StoredEvent>();
    const publish = () => live && setEvents([...seen.values()].sort((a, b) => a.seq - b.seq));
    // Subscribe first, so nothing committed while history loads is missed; dedupe by seq.
    const off = onStream((m) => {
      if (m.stream !== 'event' || m.event.room_id !== roomId) return;
      seen.set(m.event.seq, m.event);
      publish();
    });
    void (async () => {
      try {
        let after = 0;
        for (;;) {
          const page = await api.timeline(roomId, after, 500);
          for (const e of page.events) seen.set(e.seq, e);
          if (page.events.length < 500) break;
          after = page.nextSeq;
        }
        publish();
      } catch (err) {
        if (live) setError((err as Error).message);
      }
    })();
    return () => {
      live = false;
      off();
    };
  }, [roomId]);
  return { events, ...(error ? { error } : {}) };
}

/** Seconds until an ISO time, updated every second; never below 0. */
export function useSecondsLeft(iso: string): number {
  const left = () => Math.max(0, Math.round((Date.parse(iso) - Date.now()) / 1000));
  const [s, setS] = useState(left);
  useEffect(() => {
    const t = setInterval(() => setS(left()), 1000);
    return () => clearInterval(t);
  }, [iso]);
  return s;
}
