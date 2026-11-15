// @vitest-environment jsdom
/**
 * Every screen of every room renders from each earlier version's data, and
 * from a newer daemon's (unknown fields, values and event types show as
 * "couldn't display this item", never a broken window). With AR_REPLAY_JSON
 * set, an export of a copy of a real database is rendered too
 * (packages/daemon/scripts/replay-export.mjs).
 */
import * as fs from 'node:fs';
import { StoredEvent } from '@agent-rooms/protocol';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ItemBoundary } from '../ErrorBoundary';
import { parseEvent, parseStream } from '../lib/parse';
import { OLD_EVENTS, VERSIONS } from './fixtures/versions';
import { renderEveryScreen, type Recording } from './replay-harness';

afterEach(cleanup);

describe('data from every version', () => {
  it('every event an earlier version wrote still parses', () => {
    const bad = OLD_EVENTS.flatMap((e) => {
      const r = StoredEvent.safeParse(e);
      return r.success ? [] : [`${(e as { type: string }).type} seq ${(e as { seq: number }).seq}: ${r.error.issues[0]?.message}`];
    });
    expect(bad).toEqual([]);
  });

  for (const [version, { rec, unreadable }] of Object.entries(VERSIONS)) {
    it(`renders every room and tab from ${version} data`, async () => {
      const { errors, itemErrors, messages } = await renderEveryScreen(rec);
      expect(errors).toEqual([]);
      expect(itemErrors).toBe(unreadable);
      const conversation = Object.values(rec.perRoom).flatMap((r) => r.events).filter((e) => (e as { type: string; payload: { from?: string } }).type === 'message' && (e as { payload: { from?: string } }).payload.from !== 'coordinator');
      expect(messages).toBe(conversation.length - unreadable + (version === 'newer' ? 1 : 0));
    });
  }

  it('the agents panel works when room.agents has no profile (the 2026-11-13 crash)', async () => {
    const { errors } = await renderEveryScreen(VERSIONS.m5!.rec);
    expect(errors).toEqual([]);
    expect(screen.getAllByText('Add what this agent is good at').length).toBeGreaterThan(0);
  });
});

describe('tasks', () => {
  it('shows a merged task, a failed check with its output, and the apply history', async () => {
    const { errors } = await renderEveryScreen(VERSIONS.m8!.rec);
    expect(errors).toEqual([]);
    const states = screen.getAllByTestId('task-state');
    expect(states.map((s) => s.getAttribute('data-status'))).toEqual(['done', 'failed']);
    expect(states[0]!.textContent).toContain("In the room's integration branch at bbbbbbbb.");
    expect(states[1]!.textContent).toContain('README.md has no text matching the pattern');
    expect(await screen.findByTestId('apply-panel')).toBeTruthy();
    expect(screen.getByTestId('apply-row').textContent).toContain('undone');
  });

  it('shows each task\'s state, why it stopped, Retry, and the saved patch with its warning and Delete now', async () => {
    const { errors } = await renderEveryScreen(VERSIONS.m7!.rec);
    expect(errors).toEqual([]);
    // The harness ends on the plan tab of the last room.
    const states = screen.getAllByTestId('task-state');
    expect(states.map((s) => s.getAttribute('data-status'))).toEqual(['stopped', 'stopped']);
    expect(states[0]!.textContent).toContain('Stopped by you.');
    expect(screen.getAllByTestId('task-retry')).toHaveLength(2);
    expect(screen.getByTestId('saved-work').textContent).toContain('Delete now');
    expect(screen.getByTestId('patch-secret-warning').textContent).toContain('looks like a secret');
    expect(screen.queryByTestId('plan-run')).toBeNull();
  });
});

describe('build stamps', () => {
  it('a service from another build shows "Rebuild needed" instead of the rooms', async () => {
    const rec = { ...VERSIONS.m6!.rec, status: { version: '0.0.0', build: 'development', egressEnforced: false, stamp: 'abc123+1234' } };
    const { errors } = await renderEveryScreen({ ...rec, rooms: [] });
    expect(errors).toEqual([]);
    await screen.findByTestId('rebuild-needed');
    expect(screen.getByTestId('rebuild-needed').textContent).toContain('pnpm --filter @agent-rooms/desktop app');
    expect(screen.queryByTestId('room-list')).toBeNull();
  });

  it('the same build runs normally', async () => {
    await renderEveryScreen({ ...VERSIONS.m6!.rec, status: { version: '0.0.0', build: 'development', egressEnforced: false, stamp: 'test' } });
    expect(screen.queryByTestId('rebuild-needed')).toBeNull();
    expect(screen.getAllByTestId('room-item').length).toBe(2);
  });
});

describe('parsing', () => {
  it('an event that does not parse becomes a placeholder at its place; one without a seq is dropped', () => {
    expect(parseEvent({ seq: 7, id: 'x', room_id: 'r', ts: 't', type: 'merge' })).toMatchObject({ unreadable: true, seq: 7, type: 'merge' });
    expect(parseEvent({ type: 'message' })).toBeUndefined();
    expect(parseStream({ v: 1, stream: 'event', event: { seq: 3, room_id: 'r', type: 'x' } })).toMatchObject({ stream: 'unreadable-event' });
    expect(parseStream({ v: 1, stream: 'card', card: { requestId: 1 } })).toBeUndefined();
  });

  it('one item that throws while rendering shows a note; its neighbours still render', () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const Boom = () => {
      throw new Error('bad item');
    };
    render(
      <ul>
        <ItemBoundary as="li">
          <Boom />
        </ItemBoundary>
        <li>next item</li>
      </ul>,
    );
    expect(screen.getByTestId('item-error').textContent).toBe("Couldn't display this item.");
    expect(screen.getByText('next item')).toBeTruthy();
    vi.restoreAllMocks();
  });
});

const recorded = process.env.AR_REPLAY_JSON;

describe('a recorded database', () => {
  it.runIf(!!recorded)('renders every room of the export in AR_REPLAY_JSON', async () => {
    const rec = JSON.parse(fs.readFileSync(recorded!, 'utf8')) as Recording;
    const { errors, itemErrors, messages } = await renderEveryScreen(rec);
    expect(errors).toEqual([]);
    expect(itemErrors).toBe(0);
    expect(messages).toBeGreaterThan(0);
  });
});
