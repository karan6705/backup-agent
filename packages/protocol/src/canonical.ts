/**
 * Canonical JSON (RFC 8785) and the event hash chain.
 *
 * Each event's hash covers every field but `hash` itself, including
 * `prev_hash`, so changing, removing or reordering an event breaks every hash
 * after it. A room's first event chains from GENESIS_HASH.
 */

import { createHash } from 'node:crypto';
import type { StoredEvent } from './events.js';

export const GENESIS_HASH = '0'.repeat(64);

/**
 * RFC 8785 serialisation of a JSON value: object keys sorted by UTF-16 code
 * unit, no whitespace, ECMAScript number and string formatting. Object keys
 * whose value is `undefined` are omitted, as JSON.stringify does.
 */
export function canonicalJson(value: unknown): string {
  if (value === null) return 'null';
  switch (typeof value) {
    case 'boolean':
    case 'string':
      return JSON.stringify(value);
    case 'number':
      if (!Number.isFinite(value)) throw new Error('canonical JSON cannot represent a non-finite number');
      return JSON.stringify(value);
    case 'object': {
      if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
      const entries = Object.entries(value as Record<string, unknown>)
        .filter(([, v]) => v !== undefined)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
      return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
    }
    default:
      throw new Error(`canonical JSON cannot represent a ${typeof value}`);
  }
}

/** sha256 hex over the canonical form of the event without its `hash`. */
export function eventHash(event: Omit<StoredEvent, 'hash'> | StoredEvent): string {
  const rest: Record<string, unknown> = { ...event };
  delete rest.hash;
  return createHash('sha256').update(canonicalJson(rest)).digest('hex');
}
