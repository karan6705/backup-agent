/** Token usage per turn (Claude, Codex) and Codex write entries from lease globs. */
import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { claudeUsage } from '../claude/adapter.js';
import { codexTurnUsage } from '../codex/adapter.js';
import { acpUsage } from '../acp/adapter.js';
import { codexSessionOverrides, leaseWriteEntries } from '../codex/launch.js';

describe('token usage', () => {
  it("reads Claude's stream-json result usage: input includes cache reads and writes", () => {
    expect(claudeUsage({ input_tokens: 12, cache_creation_input_tokens: 300, cache_read_input_tokens: 5000, output_tokens: 80 })).toEqual({
      input: 5312,
      output: 80,
      cachedInput: 5000,
    });
    expect(claudeUsage({ output_tokens: 3 })).toEqual({ input: 0, output: 3, cachedInput: 0 });
    expect(claudeUsage(undefined)).toBeUndefined();
    expect(claudeUsage({ input_tokens: -1, output_tokens: 'x' })).toEqual({ input: 0, output: 0, cachedInput: 0 });
  });

  it("reads agy's per-turn session/prompt usage (the shape agy 1.5.6 sent, 2026-11-12)", () => {
    expect(acpUsage({ inputTokens: 2091, outputTokens: 54, cachedReadTokens: 6706, cachedWriteTokens: 0, thoughtTokens: 53, totalTokens: 8851 })).toEqual({
      input: 8797,
      output: 54,
      cachedInput: 6706,
    });
    expect(acpUsage(null)).toBeUndefined();
    expect(acpUsage({ stopReason: 'end_turn' })).toBeUndefined();
  });

  it("turns Codex's thread totals into one turn's tokens", () => {
    const t = (inputTokens: number, cachedInputTokens: number, outputTokens: number) => ({
      totalTokens: inputTokens + outputTokens,
      inputTokens,
      cachedInputTokens,
      cacheWriteInputTokens: 0,
      outputTokens,
      reasoningOutputTokens: 0,
    });
    expect(codexTurnUsage(t(1000, 200, 50), undefined)).toEqual({ input: 1000, output: 50, cachedInput: 200 });
    expect(codexTurnUsage(t(2500, 900, 80), t(1000, 200, 50))).toEqual({ input: 1500, output: 30, cachedInput: 700 });
    expect(codexTurnUsage(undefined, t(1, 1, 1))).toBeUndefined();
  });
});

describe('codex write entries from leases', () => {
  it('keeps exact paths, takes dir/** as the folder, and widens any other wildcard to its leading folder (reported)', () => {
    expect(leaseWriteEntries(['src/**', 'test/**', 'README.md'])).toEqual({ entries: ['README.md', 'src', 'test'], broader: [], folders: ['src', 'test'] });
    expect(leaseWriteEntries(['docs/api/index.md'])).toEqual({ entries: ['docs/api/index.md'], broader: [], folders: ['docs/api'] });
    expect(leaseWriteEntries(['src/*.ts', 'lib/**/x.js'])).toEqual({ entries: ['lib', 'src'], broader: ['src/*.ts', 'lib/**/x.js'], folders: ['lib', 'src'] });
    expect(leaseWriteEntries(['{src,test}/**'])).toEqual({ entries: ['src', 'test'], broader: [], folders: ['src', 'test'] });
    expect(leaseWriteEntries(['**'])).toEqual({ entries: ['.'], broader: [], folders: [] });
    expect(leaseWriteEntries(['*.md', 'src/**'])).toEqual({ entries: ['.'], broader: ['*.md'], folders: [] });
    expect(leaseWriteEntries([])).toEqual({ entries: [], broader: [], folders: [] });
  });

  it('writes them under :workspace_roots with the rest of the worktree read-only (shape verified on codex 0.165.0)', () => {
    const wt = fs.mkdtempSync(path.join(os.tmpdir(), 'ar-cx-'));
    const base = { worktree: wt, tempDir: '/tmp/ar-x', home: '/tmp/ar-home', ownerHome: '/Users/me' };
    const fsTable = (o: string[]) => o[1]!;
    expect(fsTable(codexSessionOverrides({ ...base, leaseWrites: ['README.md', 'src'] }))).toContain('":workspace_roots" = { "." = "read", "README.md" = "write", "src" = "write" }');
    expect(fsTable(codexSessionOverrides({ ...base, leaseWrites: [] }))).toContain('":workspace_roots" = { "." = "read" }');
    expect(fsTable(codexSessionOverrides({ ...base, leaseWrites: ['.'] }))).toContain('":workspace_roots" = { "." = "write" }');
    expect(() => codexSessionOverrides({ ...base, leaseWrites: ['a"b'] })).toThrow(/refusing/);
    fs.rmSync(wt, { recursive: true, force: true });
  });
});
