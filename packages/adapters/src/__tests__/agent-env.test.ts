/**
 * Rule 3: an agent's environment holds only the shared short list plus what
 * its adapter sets on purpose. Every adapter's environment builder is a row
 * here; Codex and ACP add theirs when they land.
 */
import { describe, it, expect } from 'vitest';
import { agentEnv } from '../env.js';
import { claudeEnv } from '../claude/launch.js';
import { codexEnv } from '../codex/launch.js';

const PLANTED: Record<string, string> = {
  OPENAI_API_KEY: 'planted-openai',
  ANTHROPIC_API_KEY: 'planted-anthropic',
  XAI_API_KEY: 'planted-xai',
  GEMINI_API_KEY: 'planted-gemini',
  GROK_CODE_XAI_API_KEY: 'planted-grok',
  CODEX_API_KEY: 'planted-codex',
  AWS_SECRET_ACCESS_KEY: 'planted-aws',
  GITHUB_TOKEN: 'planted-github',
  NPM_TOKEN: 'planted-npm',
  ANTHROPIC_BASE_URL: 'http://proxy.invalid',
  OPENAI_BASE_URL: 'http://proxy.invalid',
  HTTPS_PROXY: 'http://proxy.invalid',
  NODE_OPTIONS: '--require /tmp/evil.js',
  // Inside the app: Electron would run as plain Node, or open an inspector.
  ELECTRON_RUN_AS_NODE: '1',
  ELECTRON_ENABLE_LOGGING: '1',
  NODE_INSPECT_RESUME_ON_START: '1',
  CLAUDE_CODE_SIMPLE: '1',
  CLAUDE_CODE_SAFE_MODE: '1',
  CLAUDE_CONFIG_DIR: '/tmp/other',
  GIT_DIR: '/elsewhere',
};
const source = { HOME: '/home/me', PATH: '/usr/bin', LANG: 'en_US.UTF-8', ...PLANTED };

const ADAPTERS: Array<[string, (src: NodeJS.ProcessEnv) => Record<string, string>, string[]]> = [
  ['shared list', (src) => agentEnv({}, src), []],
  ['claude', (src) => claudeEnv({ endpoint: '/run/h.sock', token: 'a'.repeat(64) }, src), ['AR_HOOK_ENDPOINT', 'AR_HOOK_TOKEN', 'AR_HOOK_TIMEOUT_MS']],
  // Codex gets its API key over the protocol, never the environment.
  ['codex', (src) => codexEnv({ home: '/run/codex-home', tempDir: '/tmp/ar-abc123' }, src), ['CODEX_HOME', 'TMPDIR']],
];

describe.each(ADAPTERS)('%s environment', (_name, build, ownKeys) => {
  const env = build(source);

  it('carries none of the planted keys, proxies or behavior switches', () => {
    for (const key of Object.keys(PLANTED)) expect(env[key], key).toBeUndefined();
    for (const value of Object.values(PLANTED)) expect(Object.values(env)).not.toContain(value);
  });

  it('keeps what the CLI needs to run as the owner, plus only its own variables', () => {
    expect(env).toMatchObject({ HOME: '/home/me', PATH: '/usr/bin', LANG: 'en_US.UTF-8' });
    expect(Object.keys(env).sort()).toEqual(['HOME', 'LANG', 'PATH', ...ownKeys].sort());
  });
});

describe('runtime variables', () => {
  it('never reach an agent: not passed through from the daemon, and refused if our code sets one', () => {
    for (const key of ['ELECTRON_RUN_AS_NODE', 'ELECTRON_NO_ATTACH_CONSOLE', 'NODE_OPTIONS']) {
      expect(agentEnv({}, { PATH: '/usr/bin', [key]: '1' })).not.toHaveProperty(key);
      expect(() => agentEnv({ [key]: '1' }, {})).toThrow(/refusing to give an agent/);
    }
  });
});
