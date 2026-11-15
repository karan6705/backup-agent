#!/usr/bin/env node
/* global console, process */
/**
 * Export what the app would be shown for every room of a database, for the
 * desktop replay test (apps/desktop/src/renderer/src/__tests__/replay.test.tsx):
 *
 *   node packages/daemon/scripts/replay-export.mjs ~/.agent-rooms/rooms.db <empty folder>
 *   AR_REPLAY_JSON=<folder>/api.json pnpm --filter @agent-rooms/desktop test
 *
 * It never opens the given database: it copies it (with its -wal and -shm
 * files) into the folder first and works on the copy only. Needs the daemon
 * built (pnpm --filter @agent-rooms/daemon build). The export holds room
 * content (messages, paths); keep it out of the repository.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { EventStore } from '../dist/store/event-store.js';
import { roomPlans } from '../dist/coordinator/plan.js';

const [source, outDir] = process.argv.slice(2);
if (!source || !outDir) {
  console.error('usage: replay-export.mjs <rooms.db> <empty folder>');
  process.exit(2);
}
const src = fs.realpathSync(source);
const out = path.resolve(outDir);
fs.mkdirSync(out, { recursive: true });
if (fs.realpathSync(out) === path.dirname(src)) throw new Error('the output folder must not be the database folder');
if (fs.readdirSync(out).length > 0) throw new Error('the output folder must be empty');

const copy = path.join(out, 'rooms.db');
for (const suffix of ['', '-wal', '-shm']) {
  if (fs.existsSync(src + suffix)) fs.copyFileSync(src + suffix, copy + suffix, fs.constants.COPYFILE_EXCL);
}

const store = EventStore.open(copy);
try {
  const rooms = store.rooms().map(({ roomId, firstPin, lastSeq, settings }) => {
    const pin = firstPin.type === 'repo' ? firstPin.payload : undefined;
    const planWaiting = roomPlans(store, roomId).some((p) => p.status === 'proposed');
    return { roomId, repo: pin?.repo ?? '', ...(settings ? { room: settings } : {}), createdAt: firstPin.ts, lastSeq, ...(planWaiting ? { planWaiting } : {}) };
  });
  const perRoom = {};
  for (const { roomId } of rooms) {
    perRoom[roomId] = {
      events: store.eventsPage(roomId, 0, 1_000_000),
      plans: roomPlans(store, roomId).map(({ eventId: _e, ...p }) => p),
      budgets: store.read.budgets(roomId).map((b) => ({ agent: b.agent, turns: b.turns, inputTokens: b.inputTokens, outputTokens: b.outputTokens, costUsd: b.costUsd })),
    };
  }
  fs.writeFileSync(path.join(out, 'api.json'), JSON.stringify({ rooms, perRoom }));
  console.log(`${rooms.length} rooms, ${Object.values(perRoom).reduce((n, r) => n + r.events.length, 0)} events -> ${path.join(out, 'api.json')}`);
} finally {
  store.close();
}
