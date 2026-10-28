/** An event and its projection updates commit together or not at all. */
import { describe, it, expect, vi } from 'vitest';
import * as path from 'node:path';
import type { StoredEvent } from '@agent-rooms/protocol';
import { ROOM, message, tempDir } from './fixtures.js';

vi.mock('../store/projections.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../store/projections.js')>();
  return {
    ...real,
    applyEvent: (db: Parameters<typeof real.applyEvent>[0], e: StoredEvent) => {
      if (e.type === 'message' && e.payload.body === 'boom') throw new Error('projection failed');
      real.applyEvent(db, e);
    },
  };
});

const { EventStore } = await import('../store/event-store.js');

describe('append is one transaction', () => {
  it('rolls the event back when its projection update fails after the insert', () => {
    const store = EventStore.open(path.join(tempDir(), 'rooms.db'));
    const first = store.append(message('fine')).event;
    expect(() => store.append(message('boom'))).toThrow('projection failed');
    expect(store.events(ROOM).map((e) => e.id)).toEqual([first.id]);
    expect(store.snapshotProjections().messages).toHaveLength(1);
    // The chain head did not move: the next event links to the first.
    expect(store.append(message('after')).event).toMatchObject({ seq: 2, prev_hash: first.hash });
    expect(store.verifyChain()).toEqual({ ok: true, events: 2 });
    store.close();
  });
});
