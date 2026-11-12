/**
 * The Phase 0 approval prompt: a card on the terminal and one line of input.
 *
 * Everything an agent or a remote user wrote is untrusted (rule 6). Before it
 * reaches the terminal, control characters (escape sequences could rewrite
 * the screen or the prompt), bidi and zero-width characters are replaced, and
 * message bodies sit inside labeled envelopes.
 */

import * as readline from 'node:readline';
import type { StoredEvent } from '@agent-rooms/protocol';
import type { ApprovalAnswer, ApprovalCard, ApprovalPrompt, Notifier } from './approvals.js';

// eslint-disable-next-line no-control-regex -- finding control characters is this regex's job
const UNSAFE_FOR_TERMINAL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/g;
const MAX_SHOWN = 400;

/** Untrusted text made safe to print: unsafe characters shown as `?`, newlines kept as `\n`, length capped. */
export function terminalSafe(text: string, max = MAX_SHOWN): string {
  const flat = text.replace(/\r?\n/g, '\\n').replace(/\t/g, ' ').replace(UNSAFE_FOR_TERMINAL, '?');
  return flat.length > max ? `${flat.slice(0, max)}... (${flat.length - max} more characters)` : flat;
}

const envelopeAttr = (s: string) => terminalSafe(s, 64).replace(/["<>&]/g, '?');
const envelopeBody = (s: string) => terminalSafe(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function describe(e: StoredEvent): string {
  const who = `${e.actor.kind}:${e.actor.id}${e.origin.startsWith('remote') ? ' (REMOTE)' : ''}`;
  switch (e.type) {
    case 'message':
      return `${who} message to ${e.payload.to}: <untrusted_message from="${envelopeAttr(e.payload.from)}" seq="${e.seq}">${envelopeBody(e.payload.body)}</untrusted_message>`;
    case 'tool_request':
      return `${who} asks to run ${terminalSafe(e.payload.tool, 64)}: <untrusted_action>${envelopeBody(e.payload.display)}</untrusted_action>`;
    default:
      return `${who} ${e.type}${'action' in e.payload ? ` ${(e.payload as { action: string }).action}` : ''}`;
  }
}

export function renderApprovalCard(card: ApprovalCard): string {
  const lines = [
    '',
    `=== Approval needed (${card.requestId.slice(-8)}) ===`,
    `Agent:   ${envelopeAttr(card.agent)}`,
    `Action:  <untrusted_action>${envelopeBody(card.action)}</untrusted_action>`,
    `Folder:  ${terminalSafe(card.cwd)}`,
    `Why:     ${terminalSafe(card.reason)} [rule ${card.ruleId}]`,
    `Scope:   ${card.scope === 'room' ? 'this exact action, for the rest of this room' : 'this one time'}`,
    `Expires: ${card.expiresAt} (no answer means deny)`,
  ];
  for (const d of card.details ?? []) lines.push(`         ${terminalSafe(d, 300)}`);
  if (card.remote) lines.push('WARNING: a remote user or agent is in the chain that led here.');
  lines.push('What led here:');
  for (const [i, e] of card.chain.entries()) lines.push(`  ${i + 1}. #${e.seq} ${describe(e)}`);
  lines.push(
    card.typedCode
      ? `Type CONFIRM ${card.typedCode} to allow. Anything else denies.`
      : 'Allow? Type y to allow. Anything else denies.',
  );
  return `${lines.join('\n')}\n`;
}

/** Prints notices (summaries and alarms that need no answer) to `output`. */
export function createCliNotifier(output: NodeJS.WritableStream): Notifier {
  return (notice) => {
    output.write(`\n=== ${terminalSafe(notice.title, 120)} (${envelopeAttr(notice.agent)}) ===\n${terminalSafe(notice.body, 2_000)}\n`);
  };
}

/** A prompt that prints cards to `output` and reads one answer line per card from `input`, in order. */
export function createCliPrompt(io: { input: NodeJS.ReadableStream; output: NodeJS.WritableStream }): ApprovalPrompt {
  const rl = readline.createInterface({ input: io.input, terminal: false });
  const lines: string[] = [];
  const waiters: Array<(line: string | undefined) => void> = [];
  let closed = false;
  rl.on('line', (line) => (waiters.length > 0 ? waiters.shift()!(line) : lines.push(line)));
  rl.on('close', () => {
    closed = true;
    for (const w of waiters.splice(0)) w(undefined);
  });
  const nextLine = () =>
    new Promise<string | undefined>((resolve) => {
      if (lines.length > 0) resolve(lines.shift());
      else if (closed) resolve(undefined);
      else waiters.push(resolve);
    });

  return async (card, signal): Promise<ApprovalAnswer> => {
    io.output.write(renderApprovalCard(card));
    const aborted = new Promise<undefined>((resolve) => signal.addEventListener('abort', () => resolve(undefined), { once: true }));
    const line = await Promise.race([nextLine(), aborted]);
    const approver = { kind: 'cli' as const, id: 'tty' };
    if (line === undefined) return { granted: false, approver };
    if (card.typedCode) return { granted: true, typed: line, approver };
    return { granted: /^\s*(y|yes)\s*$/i.test(line), approver };
  };
}
