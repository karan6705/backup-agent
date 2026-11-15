/**
 * Everything from the daemon is parsed with the protocol's schemas before
 * the page uses it. Results get the schemas' fallbacks for missing optional
 * fields (a daemon one version older or newer still shows what it can). A
 * list keeps the items that parse; an event that does not parse becomes an
 * "unreadable" placeholder in its place, so one bad event never hides the
 * rest of a room.
 */

import { ApiStream, StoredEvent } from '@agent-rooms/protocol';

/** Anything with a zod-style safeParse (every protocol schema). */
interface Schema<T> {
  safeParse(value: unknown): { success: true; data: T } | { success: false };
}

/** An event the page could not read: shown as "couldn't display this item" at its place. */
export interface UnreadableEvent {
  unreadable: true;
  seq: number;
  id: string;
  room_id: string;
  ts: string;
  type: string;
}

export type TimelineEvent = StoredEvent | UnreadableEvent;

export const isUnreadable = (e: TimelineEvent): e is UnreadableEvent => 'unreadable' in e;

const str = (v: unknown, fallback = '') => (typeof v === 'string' ? v.slice(0, 200) : fallback);

/** One stored event, or a placeholder when it does not match the schema (undefined when it has no usable seq). */
export function parseEvent(raw: unknown): TimelineEvent | undefined {
  const parsed = StoredEvent.safeParse(raw);
  if (parsed.success) return parsed.data;
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  if (typeof r.seq !== 'number' || !Number.isInteger(r.seq) || r.seq < 1) return undefined;
  return { unreadable: true, seq: r.seq, id: str(r.id, `seq-${r.seq}`), room_id: str(r.room_id), ts: str(r.ts), type: str(r.type, 'unknown') };
}

/** A result parsed with its schema; throws a short, plain error when it cannot be read at all. */
export function parseResult<T>(schema: Schema<T>, value: unknown, what: string): T {
  const r = schema.safeParse(value);
  if (r.success) return r.data;
  throw new Error(`The background service sent ${what} this window cannot read. A rebuild may be needed.`);
}

/** A list result: the items that parse, the rest dropped (a list that is not an array reads as empty). */
export function parseList<T>(schema: Schema<T>, value: unknown): T[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((v) => {
    const r = schema.safeParse(v);
    return r.success ? [r.data] : [];
  });
}

/**
 * One stream message. An event that does not parse still reaches the
 * timeline as a placeholder (when its room and seq can be read); anything
 * else that does not parse is dropped.
 */
export function parseStream(raw: unknown): ApiStream | { stream: 'unreadable-event'; event: UnreadableEvent } | undefined {
  const r = ApiStream.safeParse(raw);
  if (r.success) return r.data;
  const m = (raw && typeof raw === 'object' ? raw : {}) as { stream?: unknown; event?: unknown };
  if (m.stream === 'event') {
    const e = parseEvent(m.event);
    if (e && isUnreadable(e) && e.room_id) return { stream: 'unreadable-event', event: e };
  }
  return undefined;
}
