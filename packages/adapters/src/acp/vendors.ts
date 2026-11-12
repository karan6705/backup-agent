/**
 * How the daemon launches each ACP agent, verified against the installed
 * binaries (tools/compat-sweep/compat-matrix.json, 2026-11-11). For every
 * vendor:
 *
 * - The config home is never the owner's: a fresh folder per session for API
 *   keys, or one persistent app-owned folder for a subscription login, made
 *   by the daemon. The config files in it are ours, rewritten every launch.
 * - Project files that could add MCP servers, hooks, plugins or permissions
 *   are switched off by the vendor's own setting, or the launch is refused
 *   when the worktree has them (projectConfigFound).
 * - The only MCP server is the Team Board, passed on session/new.
 * - Auto-update, telemetry where it can be turned off, and the vendors'
 *   imports of other tools' config (Claude, Cursor) are off.
 * - API keys go into this one child's environment, never a file or argv.
 * - Login (subscription mode) is the binary's own; we never read its tokens.
 *
 * Nothing here is parsed from agent output.
 */

import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { TEAM_BOARD_SERVER } from '@agent-rooms/protocol';
import { agentEnv } from '../env.js';

export type AcpVendor = 'grok' | 'opencode' | 'gemini' | 'agy';
export const ACP_VENDORS: readonly AcpVendor[] = ['grok', 'opencode', 'gemini', 'agy'];

/** apiKey: the key from our keychain in this child's env. subscription: the binary's own login in an app-owned home. */
export type AcpAuthMode = 'apiKey' | 'subscription';

/** The versions the launch settings below were verified against. */
export const ACP_VERIFIED_VERSIONS: Record<AcpVendor, string> = {
  grok: '1.0.70',
  opencode: '1.19.5',
  gemini: '0.68.0',
  agy: '1.5.6',
};

/** Which vendors have a subscription mode at all. agy keeps Google sign-ins in the shared macOS Keychain, opencode is a harness. */
export const ACP_SUBSCRIPTION: Record<AcpVendor, boolean> = { grok: true, opencode: false, gemini: true, agy: false };

/** The env var the vendor reads its API key from (opencode: the chosen provider's). */
export const ACP_KEY_ENV: Record<Exclude<AcpVendor, 'opencode'>, string> = {
  grok: 'XAI_API_KEY',
  gemini: 'GEMINI_API_KEY',
  agy: 'GEMINI_API_KEY',
};

/** OpenCode providers we can give a key to, and the env var each reads. */
export const OPENCODE_PROVIDER_ENV = { openai: 'OPENAI_API_KEY', anthropic: 'ANTHROPIC_API_KEY', xai: 'XAI_API_KEY', google: 'GOOGLE_GENERATIVE_AI_API_KEY' } as const;
export type OpencodeProvider = keyof typeof OPENCODE_PROVIDER_ENV;

export interface AcpLaunchInput {
  vendor: AcpVendor;
  auth: AcpAuthMode;
  /** The vendor's config home for this session (see the module comment). */
  vendorHome: string;
  tempDir: string;
  /** The API key (apiKey mode). Never logged. */
  apiKey?: string;
  /** opencode only: the provider the key belongs to, and the model (provider/model). */
  opencode?: { provider: OpencodeProvider; model: string };
  model?: string;
}

export interface AcpLaunch {
  args: string[];
  env: Record<string, string>;
  /** The ACP auth method to authenticate with, or none (opencode reads its key from the env). */
  authMethod?: string;
  /** Session modes this vendor may report; anything else (yolo, autoEdit, bypass) ends the session. */
  allowedModes?: string[];
}

/** Files and folders in a worktree that would change a vendor's settings, MCP servers, hooks or plugins. */
export const PROJECT_CONFIG: Record<AcpVendor, string[]> = {
  // Folder trust gates .grok/ and .mcp.json (verified); we never grant trust. Listed so the owner sees why grok would ignore them.
  grok: [],
  // OPENCODE_DISABLE_PROJECT_CONFIG turns these off (verified).
  opencode: [],
  // Gemini must run trusted (its stdio MCP gate), so a project .gemini/ is refused instead.
  gemini: ['.gemini'],
  // agy's workspace customizations have no trust gate.
  agy: ['.agents', '.agent', '_agents', '_agent'],
};

/** The project config a worktree has for this vendor, if any. The launch is refused when this is not empty. */
export function projectConfigFound(vendor: AcpVendor, worktree: string): string[] {
  return PROJECT_CONFIG[vendor].filter((name) => fs.existsSync(path.join(worktree, name)));
}

function write(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, content, { mode: 0o600 });
  fs.chmodSync(file, 0o600);
}

/** grok's config.toml: no MCP servers, no auto-update, and no Claude, Cursor or Codex imports. */
export const GROK_CONFIG_TOML = [
  '[cli]',
  'auto_update = false',
  '',
  ...(['claude', 'cursor'] as const).flatMap((tool) => [
    `[compat.${tool}]`,
    ...['skills', 'rules', 'agents', 'mcps', 'hooks', 'sessions'].map((cell) => `${cell} = false`),
    '',
  ]),
  '[compat.codex]',
  'sessions = false',
  '',
].join('\n');

/** Gemini system settings: they override user and workspace settings. */
export function geminiSystemSettings(): object {
  return {
    general: { enableAutoUpdate: false },
    security: { disableYoloMode: true, disableAlwaysAllow: true, enablePermanentToolApproval: false, folderTrust: { enabled: true } },
    admin: { secureModeEnabled: true, extensions: { enabled: false } },
    mcp: { allowed: [TEAM_BOARD_SERVER] },
    hooksConfig: { enabled: false },
    skills: { enabled: false },
    advanced: { ignoreLocalEnv: true },
    experimental: { autoMemory: false },
  };
}

/** OpenCode's inline config: our permissions come last in every agent's rules, and the last match wins (verified). */
export function opencodeConfig(o: { provider: OpencodeProvider; model: string }): object {
  if (!o.model.startsWith(`${o.provider}/`)) throw new Error(`opencode model ${o.model} is not a ${o.provider} model`);
  return {
    $schema: 'https://opencode.ai/config.json',
    autoupdate: false,
    share: 'disabled',
    model: o.model,
    small_model: o.model,
    enabled_providers: [o.provider],
    permission: { '*': 'ask', edit: 'ask', bash: 'ask', webfetch: 'ask', external_directory: 'deny' },
  };
}

/** Writes the vendor's config into its home and returns how to launch it. */
export function prepareAcpLaunch(input: AcpLaunchInput): AcpLaunch {
  const { vendor, auth, vendorHome, tempDir } = input;
  if (auth === 'subscription' && !ACP_SUBSCRIPTION[vendor]) throw new Error(`${vendor} has no subscription mode`);
  if (auth === 'apiKey' && !input.apiKey) throw new Error(`${vendor} needs an API key in apiKey mode`);
  fs.mkdirSync(vendorHome, { recursive: true, mode: 0o700 });
  fs.chmodSync(vendorHome, 0o700);
  const base = { TMPDIR: tempDir };
  const key = (name: string): Record<string, string> => (auth === 'apiKey' ? { [name]: input.apiKey! } : {});

  switch (vendor) {
    case 'grok': {
      write(path.join(vendorHome, 'config.toml'), GROK_CONFIG_TOML);
      // Folder trust lives here; a grant from an earlier session must not carry over.
      fs.rmSync(path.join(vendorHome, 'trusted_folders.toml'), { force: true });
      return {
        args: ['agent', '--no-leader', ...(input.model ? ['--model', input.model] : []), 'stdio'],
        env: { ...base, GROK_HOME: vendorHome, GROK_DISABLE_AUTOUPDATER: '1', ...key(ACP_KEY_ENV.grok) },
        authMethod: auth === 'apiKey' ? 'xai.api_key' : 'grok.com',
      };
    }
    case 'opencode': {
      if (!input.opencode) throw new Error('opencode needs a provider and model');
      const xdg = (name: string) => path.join(vendorHome, name);
      return {
        args: ['acp'],
        env: {
          ...base,
          XDG_CONFIG_HOME: xdg('config'),
          XDG_DATA_HOME: xdg('data'),
          XDG_CACHE_HOME: xdg('cache'),
          XDG_STATE_HOME: xdg('state'),
          OPENCODE_DISABLE_PROJECT_CONFIG: '1',
          OPENCODE_DISABLE_CLAUDE_CODE: '1',
          OPENCODE_DISABLE_EXTERNAL_SKILLS: '1',
          OPENCODE_PURE: '1',
          OPENCODE_DISABLE_AUTOUPDATE: '1',
          // Its local HTTP server answers anyone without this (verified).
          OPENCODE_SERVER_PASSWORD: randomBytes(24).toString('base64url'),
          OPENCODE_CONFIG_CONTENT: JSON.stringify(opencodeConfig(input.opencode)),
          ...key(OPENCODE_PROVIDER_ENV[input.opencode.provider]),
        },
      };
    }
    case 'gemini': {
      const settings = path.join(vendorHome, 'system-settings.json');
      write(settings, `${JSON.stringify(geminiSystemSettings(), null, 2)}\n`);
      fs.rmSync(path.join(vendorHome, '.gemini', 'trustedFolders.json'), { force: true });
      return {
        args: ['--acp', '--allowed-mcp-server-names', TEAM_BOARD_SERVER, ...(input.model ? ['--model', input.model] : [])],
        env: {
          ...base,
          GEMINI_CLI_HOME: vendorHome,
          GEMINI_CLI_SYSTEM_SETTINGS_PATH: settings,
          GEMINI_FORCE_FILE_STORAGE: 'true',
          // Trusted for this session only (its stdio MCP gate); the launch refuses a project .gemini/.
          GEMINI_CLI_TRUST_WORKSPACE: 'true',
          ...key(ACP_KEY_ENV.gemini),
        },
        authMethod: auth === 'apiKey' ? 'gemini-api-key' : 'oauth-personal',
        allowedModes: ['default', 'plan'],
      };
    }
    case 'agy': {
      write(path.join(vendorHome, 'config', 'config.json'), `${JSON.stringify({ plugins: { swarm: { enabled: false } } }, null, 2)}\n`);
      return {
        // `agy acp` has no --model flag (1.5.6); the model stays agy's default.
        args: ['acp', '--gemini-dir', vendorHome, '--disable-telemetry', '--include-default-customizations=false'],
        env: { ...base, ...key(ACP_KEY_ENV.agy) },
        authMethod: 'gemini-api-key',
      };
    }
  }
}

/**
 * The full child environment: the shared core (../env.ts) plus what the
 * vendor launch sets. Nothing else passes through, so no GROK_*, OPENCODE_*,
 * GEMINI_* or provider key from the daemon's own environment reaches the agent.
 */
export function acpEnv(launch: AcpLaunch, source: NodeJS.ProcessEnv = process.env): Record<string, string> {
  return agentEnv(launch.env, source);
}
