/**
 * Claude Code's managed (organization) settings outrank everything the daemon
 * passes with --settings, so a managed policy can switch hooks off, add allow
 * rules or MCP servers, or change the sandbox under our feet. At startup the
 * daemon reads the managed locations (system policy files only, never
 * credentials) and warns about any key that touches what keeps agents safe.
 * Only key names are reported: values can hold secrets (env, apiKeyHelper).
 *
 * Locations from the Claude Code docs (managed settings, 2026-11):
 * managed-settings.json, managed-settings.d/*.json and managed-mcp.json in
 * the system folder; on macOS also a com.anthropic.claudecode MDM profile.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';

export function claudeManagedDir(platform: NodeJS.Platform = process.platform): string | undefined {
  if (platform === 'darwin') return '/Library/Application Support/ClaudeCode';
  if (platform === 'linux') return '/etc/claude-code';
  if (platform === 'win32') return 'C:\\Program Files\\ClaudeCode';
  return undefined;
}

/** Keys that change hooks, permissions, MCP servers, the sandbox or what runs with credentials. */
const WATCHED = new Set([
  'hooks',
  'disableAllHooks',
  'allowManagedHooksOnly',
  'permissions',
  'allowManagedPermissionRulesOnly',
  'mcpServers',
  'managedMcpServers',
  'allowedMcpServers',
  'deniedMcpServers',
  'allowAllClaudeAiMcps',
  'enableAllProjectMcpServers',
  'enabledMcpjsonServers',
  'sandbox',
  'apiKeyHelper',
  'env',
  'enabledPlugins',
]);

export interface ManagedFinding {
  source: string;
  /** Watched keys the source sets (names only). */
  keys: string[];
}

export interface ManagedReport {
  findings: ManagedFinding[];
  /** Sources that exist but could not be read or parsed; Claude itself refuses to start on those. */
  unreadable: string[];
  /** MDM profiles found but not inspected. */
  profiles: string[];
}

function inspectFile(file: string, report: ManagedReport, mcpFile = false): void {
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
    report.unreadable.push(file);
    return;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    report.unreadable.push(file);
    return;
  }
  const keys = mcpFile ? ['mcpServers'] : Object.keys(parsed).filter((k) => WATCHED.has(k));
  if (keys.length > 0) report.findings.push({ source: file, keys: keys.sort() });
}

export function inspectClaudeManagedSettings(
  dir: string | undefined = claudeManagedDir(),
  profileDirs: string[] = process.platform === 'darwin' ? ['/Library/Managed Preferences'] : [],
): ManagedReport {
  const report: ManagedReport = { findings: [], unreadable: [], profiles: [] };
  if (dir) {
    inspectFile(path.join(dir, 'managed-settings.json'), report);
    const dropIns = path.join(dir, 'managed-settings.d');
    let names: string[] = [];
    try {
      names = fs.readdirSync(dropIns).filter((n) => n.endsWith('.json') && !n.startsWith('.')).sort();
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') report.unreadable.push(dropIns);
    }
    for (const n of names) inspectFile(path.join(dropIns, n), report);
    inspectFile(path.join(dir, 'managed-mcp.json'), report, true);
  }
  for (const p of profileDirs) {
    for (const candidate of [path.join(p, 'com.anthropic.claudecode.plist'), path.join(p, process.env.USER ?? '', 'com.anthropic.claudecode.plist')]) {
      if (fs.existsSync(candidate)) report.profiles.push(candidate);
    }
  }
  return report;
}
