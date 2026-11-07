#!/usr/bin/env node
// A stand-in for `claude -p --input-format stream-json --output-format stream-json`
// that follows the behavior verified against claude 2.1.301 (see
// tools/compat-sweep/compat-matrix.json): it runs every PreToolUse command hook
// from --settings through a shell, blocks on exit 2, on a deny decision, and
// (with onFailure "block") on any other failure, and performs a tool only when
// the hook allows it.
//
// A user message whose text is `DO <json>` asks for one tool call:
//   DO {"tool":"Write","input":{"file_path":"/abs/x","content":"hi"}}
// Supported tools: Write (writes the file), Bash (runs nothing; records only).
// At start it writes its argv and env to fake-claude-record.json beside the
// working folder (the env allowlist would drop any variable naming a file).

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import readline from 'node:readline';
import { randomUUID } from 'node:crypto';

const argv = process.argv.slice(2);
const flag = (name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);
fs.writeFileSync(`${process.cwd()}/../fake-claude-record.json`, JSON.stringify({ argv, env: process.env }));
const settings = JSON.parse(flag('--settings') ?? '{}');
const hooks = settings.disableAllHooks ? [] : (settings.hooks?.PreToolUse ?? []).flatMap((m) => m.hooks ?? []);
const sessionId = randomUUID();
const out = (o) => process.stdout.write(JSON.stringify(o) + '\n');
// Test knobs, read from beside the working folder (the env allowlist drops variables).
let knobs = {};
try { knobs = JSON.parse(fs.readFileSync(`${process.cwd()}/../fake-claude-knobs.json`, 'utf8')); } catch {}
const mcpConfig = flag('--mcp-config');
const ours = mcpConfig ? Object.keys(JSON.parse(mcpConfig.trim().startsWith('{') ? mcpConfig : fs.readFileSync(mcpConfig, 'utf8')).mcpServers ?? {}) : [];
// What the real CLI would list: our servers, plus the owner's connectors unless --strict-mcp-config.
const servers = [...ours, ...(argv.includes('--strict-mcp-config') ? [] : ['claude.ai Gmail']), ...(knobs.extraMcpServers ?? [])];
// The real CLI sends system/init when a turn starts; this one also sends it at launch, so start() is quick.
const init = () => out({ type: 'system', subtype: 'init', session_id: sessionId, cwd: process.cwd(), tools: (flag('--tools') ?? '').split(','), permissionMode: 'default', claude_code_version: '2.1.301-fake', mcp_servers: servers.map((name) => ({ name, status: 'connected' })) });
init();

function runHooks(tool, input, toolUseId) {
  const hookInput = { session_id: sessionId, prompt_id: randomUUID(), transcript_path: '/dev/null', cwd: process.cwd(), permission_mode: 'default', effort: 'medium', hook_event_name: 'PreToolUse', tool_name: tool, tool_input: input, tool_use_id: toolUseId };
  for (const h of hooks) {
    const r = spawnSync('/bin/sh', ['-c', h.command], { input: JSON.stringify(hookInput), env: process.env, encoding: 'utf8', timeout: (h.timeout ?? 600) * 1000 });
    if (r.status === 2) return { allowed: false, reason: r.stderr };
    let decision;
    try { decision = JSON.parse(r.stdout || '{}').hookSpecificOutput; } catch { decision = undefined; }
    if (r.status !== 0 || r.error) {
      if (h.onFailure === 'block') return { allowed: false, reason: 'hook failed' };
      continue;
    }
    if (decision?.permissionDecision === 'deny') return { allowed: false, reason: decision.permissionDecisionReason };
    if (decision?.permissionDecision === 'allow') return { allowed: true };
  }
  // No decision: with --permission-prompts none, a tool that would prompt is denied.
  return { allowed: false, reason: 'no decision; prompts are off' };
}

let interrupted = false;
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.type === 'control_request' && msg.request?.subtype === 'interrupt') {
    interrupted = true;
    out({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: { still_queued: [] } } });
    return;
  }
  if (msg.type !== 'user') return;
  init();
  out({ ...msg, isReplay: true });
  const text = msg.message.content.map((c) => c.text ?? '').join('');
  const denials = [];
  if (text.startsWith('DO ')) {
    const { tool, input } = JSON.parse(text.slice(3));
    const id = `toolu_${randomUUID().slice(0, 8)}`;
    out({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id, name: tool, input }] } });
    const verdict = runHooks(tool, input, id);
    if (verdict.allowed && tool === 'Write') fs.writeFileSync(input.file_path, input.content);
    if (!verdict.allowed) denials.push({ tool_name: tool, tool_use_id: id, tool_input: input });
    out({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, is_error: !verdict.allowed, content: verdict.allowed ? 'ok' : `PreToolUse:${tool} hook error: ${verdict.reason}` }] } });
  } else if (text.startsWith('SLOW')) {
    // Stay busy until interrupted.
    const wait = setInterval(() => {
      if (!interrupted) return;
      clearInterval(wait);
      interrupted = false;
      out({ type: 'result', subtype: 'error_during_execution', is_error: true, user_message_uuids: [msg.uuid], terminal_reason: 'aborted_streaming', session_id: sessionId, total_cost_usd: 0 });
    }, 10);
    return;
  } else {
    // Text arrives as partial deltas first (--include-partial-messages), then as the whole message.
    out({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: `echo: ${text}` } } });
    out({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: `echo: ${text}` }] } });
  }
  out({ type: 'result', subtype: 'success', is_error: false, result: 'done', user_message_uuids: [msg.uuid], permission_denials: denials, terminal_reason: 'completed', session_id: sessionId, total_cost_usd: 0.001 });
});
