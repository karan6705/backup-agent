/** Tool mapping and the pieces of the launch config that are pure functions. */
import { describe, it, expect } from 'vitest';
import { mapClaudeToolCall } from '../claude/tools.js';
import { claudeEnv, hookCommand } from '../claude/launch.js';

describe('mapClaudeToolCall', () => {
  it.each([
    ['Bash', { command: 'ls', description: 'x' }, { kind: 'command', command: 'ls', cwd: '/w' }],
    ['Write', { file_path: '/w/a.ts', content: 'x' }, { kind: 'file_write', path: '/w/a.ts', cwd: '/w' }],
    ['Edit', { file_path: '/w/a.ts', old_string: 'a', new_string: 'b' }, { kind: 'file_write', path: '/w/a.ts', cwd: '/w' }],
    ['MultiEdit', { file_path: '/w/a.ts', edits: [] }, { kind: 'file_write', path: '/w/a.ts', cwd: '/w' }],
    ['NotebookEdit', { notebook_path: '/w/n.ipynb' }, { kind: 'file_write', path: '/w/n.ipynb', cwd: '/w' }],
    ['Read', { file_path: '/w/a.ts' }, { kind: 'file_read', path: '/w/a.ts', cwd: '/w' }],
    ['Grep', { pattern: 'x' }, { kind: 'file_read', path: '.', cwd: '/w' }],
    ['Glob', { pattern: '*.ts', path: '/etc' }, { kind: 'file_read', path: '/etc', cwd: '/w' }],
    ['WebFetch', { url: 'https://example.com', prompt: 'x' }, { kind: 'network', url: 'https://example.com' }],
    ['mcp__team-board__post_message', { to: 'codex' }, { kind: 'board', tool: 'post_message' }],
    ['mcp__other__do_thing', {}, { kind: 'mcp', server: 'other', tool: 'do_thing' }],
    ['SomethingNew', { a: 1 }, { kind: 'other_tool', tool: 'SomethingNew' }],
    ['Bash', { cmd: 'ls' }, { kind: 'other_tool', tool: 'Bash' }],
    ['Write', { file_path: 42 }, { kind: 'other_tool', tool: 'Write' }],
    ['Read', null, { kind: 'other_tool', tool: 'Read' }],
  ])('%s %j', (tool, input, action) => {
    expect(mapClaudeToolCall(tool, input, '/w')).toEqual(action);
  });
});

describe('hookCommand', () => {
  it('single-quotes absolute paths', () => {
    expect(hookCommand('/usr/local/bin/node', '/opt/My App (1)/hook-client.js')).toBe("'/usr/local/bin/node' '/opt/My App (1)/hook-client.js'");
  });

  it.each(["/a/it's/node", '/a/$(id)/node', '/a/`id`/node', '/a/x;y/node', 'relative/node', '/a/x|y'])('refuses %j', (bad) => {
    expect(() => hookCommand(bad, '/opt/hook-client.js')).toThrow(/refusing/);
    expect(() => hookCommand('/usr/bin/node', bad)).toThrow(/refusing/);
  });
});

describe('claudeEnv', () => {
  it('keeps locale variables and drops everything not on the list', () => {
    const env = claudeEnv({ endpoint: '/run/h.sock', token: 'a'.repeat(64) }, { HOME: '/h', LC_ALL: 'C', NODE_OPTIONS: '--require /evil.js', ANTHROPIC_API_KEY: 'k' });
    expect(env).toEqual({ HOME: '/h', LC_ALL: 'C', AR_HOOK_ENDPOINT: '/run/h.sock', AR_HOOK_TOKEN: 'a'.repeat(64), AR_HOOK_TIMEOUT_MS: String(16 * 60_000) });
  });
});
