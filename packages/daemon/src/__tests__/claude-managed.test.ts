/** Warnings about Claude Code managed settings that outrank the daemon's --settings. */
import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { claudeManagedDir, inspectClaudeManagedSettings } from '../agents/claude-managed.js';
import { startDaemon } from '../daemon.js';
import { tempDir } from './fixtures.js';

function managedDir(files: Record<string, string>) {
  const dir = tempDir('ar-managed-');
  for (const [name, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), content);
  }
  return dir;
}

describe('inspectClaudeManagedSettings', () => {
  it('uses the documented system folders', () => {
    expect(claudeManagedDir('darwin')).toBe('/Library/Application Support/ClaudeCode');
    expect(claudeManagedDir('linux')).toBe('/etc/claude-code');
    expect(claudeManagedDir('win32')).toBe('C:\\Program Files\\ClaudeCode');
  });

  it('reports watched keys by name from the file, drop-ins and managed MCP, never their values', () => {
    const dir = managedDir({
      'managed-settings.json': JSON.stringify({ hooks: {}, permissions: { allow: ['Bash'] }, model: 'x', env: { SECRET_TOKEN: 'planted-value' } }),
      'managed-settings.d/20-mcp.json': JSON.stringify({ allowedMcpServers: [], theme: 'dark' }),
      'managed-settings.d/10-hooks.json': JSON.stringify({ disableAllHooks: true }),
      'managed-mcp.json': JSON.stringify({ mcpServers: { corp: {} } }),
    });
    const report = inspectClaudeManagedSettings(dir, []);
    expect(report.findings).toEqual([
      { source: path.join(dir, 'managed-settings.json'), keys: ['env', 'hooks', 'permissions'] },
      { source: path.join(dir, 'managed-settings.d', '10-hooks.json'), keys: ['disableAllHooks'] },
      { source: path.join(dir, 'managed-settings.d', '20-mcp.json'), keys: ['allowedMcpServers'] },
      { source: path.join(dir, 'managed-mcp.json'), keys: ['mcpServers'] },
    ]);
    expect(JSON.stringify(report)).not.toContain('planted-value');
  });

  it('reports a source it cannot parse, finds an MDM profile, and is quiet when nothing is there', () => {
    const dir = managedDir({ 'managed-settings.json': '{ not json' });
    const profiles = managedDir({ 'com.anthropic.claudecode.plist': '<plist/>' });
    expect(inspectClaudeManagedSettings(dir, [profiles])).toMatchObject({
      unreadable: [path.join(dir, 'managed-settings.json')],
      profiles: [path.join(profiles, 'com.anthropic.claudecode.plist')],
    });
    expect(inspectClaudeManagedSettings(tempDir(), [tempDir()])).toEqual({ findings: [], unreadable: [], profiles: [] });
  });

  it('warns at daemon startup', async () => {
    const warnings: Array<[string, unknown]> = [];
    const logger = { info() {}, error() {}, warn: (m: string, f?: unknown) => void warnings.push([m, f]) };
    const daemon = await startDaemon({
      dataDir: path.join(tempDir(), 'data'),
      logger,
      claudeManaged: { dir: managedDir({ 'managed-settings.json': JSON.stringify({ hooks: {} }) }), profileDirs: [] },
    });
    await daemon.stop();
    expect(warnings[0]?.[0]).toMatch(/managed settings outrank the daemon/);
    expect(JSON.stringify(warnings[0]?.[1])).toContain('hooks');
  });
});
