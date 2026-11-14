#!/usr/bin/env node
// A scripted stand-in for `claude` in the app's end-to-end test, so the room
// screen shows a real conversation without a model: it answers the version
// and sign-in checks, then speaks stream-json like
// adapters/fixtures/fake-claude.mjs. Every tool call goes through the
// PreToolUse hooks from --settings (our policy engine), as the real CLI does.
//
// - A message mentioning "build" asks to run `npm run build` (not on the
//   read-only list, so a card the owner answers), then reports the result.
// - Anything else reads README.md (allowed: read-only), then answers.

import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import readline from 'node:readline';
import { setTimeout } from 'node:timers';

const argv = process.argv.slice(2);
if (argv[0] === '--version') {
  process.stdout.write('2.1.321 (Claude Code)\n');
  process.exit(0);
}
if (argv[0] === 'auth' && argv[1] === 'status') {
  process.stdout.write(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', subscriptionType: 'max' }) + '\n');
  process.exit(0);
}

const flag = (name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);
const settings = JSON.parse(flag('--settings') ?? '{}');
const hooks = (settings.hooks?.PreToolUse ?? []).flatMap((m) => m.hooks ?? []);
const mcp = flag('--mcp-config');
const servers = mcp ? Object.keys(JSON.parse(fs.readFileSync(mcp, 'utf8')).mcpServers ?? {}) : [];
const sessionId = randomUUID();
const out = (o) => process.stdout.write(JSON.stringify(o) + '\n');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const init = () =>
  out({ type: 'system', subtype: 'init', session_id: sessionId, cwd: process.cwd(), tools: (flag('--tools') ?? '').split(','), permissionMode: flag('--permission-mode') ?? 'default', claude_code_version: '2.1.321', mcp_servers: servers.map((name) => ({ name, status: 'connected' })) });
init();

function allowed(tool, input, id) {
  const hookInput = { session_id: sessionId, prompt_id: randomUUID(), transcript_path: '/dev/null', cwd: process.cwd(), permission_mode: flag('--permission-mode') ?? 'default', effort: 'medium', hook_event_name: 'PreToolUse', tool_name: tool, tool_input: input, tool_use_id: id };
  for (const h of hooks) {
    const r = spawnSync('/bin/sh', ['-c', h.command], { input: JSON.stringify(hookInput), env: process.env, encoding: 'utf8', timeout: (h.timeout ?? 600) * 1000 });
    if (r.status === 2) return false;
    let d;
    try {
      d = JSON.parse(r.stdout || '{}').hookSpecificOutput;
    } catch {
      d = undefined;
    }
    if (r.status !== 0) return false;
    if (d?.permissionDecision === 'deny') return false;
    if (d?.permissionDecision === 'allow') return true;
  }
  return false;
}

async function say(text) {
  for (const word of text.match(/\S+\s*|\s+/g) ?? []) {
    out({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: word } } });
    await sleep(25);
  }
  out({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } });
}

function tool(name, input) {
  const id = `toolu_${randomUUID().slice(0, 8)}`;
  out({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] } });
  const ok = allowed(name, input, id);
  out({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, is_error: !ok, content: ok ? 'ok' : 'denied' }] } });
  return ok;
}

let queue = Promise.resolve();
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.type !== 'user') return;
  queue = queue.then(async () => {
    init();
    const text = msg.message.content.map((c) => c.text ?? '').join('');
    if (/\bbuild/i.test(text)) {
      await say("Sure. I'll run the build to see where things stand.");
      const ran = tool('Bash', { command: 'npm run build', description: 'Build the app' });
      await say(ran ? '\n\nThe build finished cleanly, with no warnings. The output is in `dist/`.' : "\n\nOkay, I won't run it.");
    } else {
      tool('Read', { file_path: path.join(process.cwd(), 'README.md') });
      await sleep(300);
      await say(
        "This is a small todo app. `src/todo.js` keeps the list in memory and `src/server.js` serves it over HTTP.\n\nLogin would fit best as a new **src/auth.js** module, with a session check in front of the routes in `src/server.js`. I can draft a plan for it when you're ready.",
      );
    }
    out({ type: 'result', subtype: 'success', is_error: false, result: 'done', user_message_uuids: [msg.uuid], permission_denials: [], terminal_reason: 'completed', session_id: sessionId, total_cost_usd: 0, usage: { input_tokens: 1840, output_tokens: 96 } });
  });
});
