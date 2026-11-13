/**
 * The environment every agent CLI is launched with (rule 3). One short list,
 * shared by every adapter: what a CLI needs to run as the owner (HOME for its
 * own login, PATH, locale, temp, the Windows equivalents) and nothing else.
 * No API key meant for another agent, no proxy or base URL, no variable that
 * changes a CLI's behavior behind the daemon's back. An adapter adds only the
 * variables it sets on purpose (its hook endpoint and token, and later the
 * one API key that agent is given from the keychain).
 */

const PASSED_THROUGH = new Set([
  'HOME',
  'USER',
  'LOGNAME',
  'PATH',
  'SHELL',
  'LANG',
  'TMPDIR',
  'TMP',
  'TEMP',
  'TERM',
  // Windows equivalents.
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'APPDATA',
  'LOCALAPPDATA',
  'SystemRoot',
  'SYSTEMROOT',
  'windir',
  'ComSpec',
  'PATHEXT',
]);

/**
 * Variables that change how a Node or Electron binary starts (run Electron
 * as plain Node, preload code, open an inspector). Never in an agent's or an
 * install's environment: not passed through (the allowlist above), and
 * refused if our own code tries to set one.
 */
const RUNTIME_VARIABLE = /^(?:ELECTRON_|NODE_OPTIONS$|NODE_INSPECT|NODE_REPL_EXTERNAL_MODULE$)/;

export function agentEnv(set: Record<string, string>, source: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const bad = Object.keys(set).filter((k) => RUNTIME_VARIABLE.test(k));
  if (bad.length > 0) throw new Error(`refusing to give an agent ${bad.join(', ')}`);
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) {
    if (value !== undefined && (PASSED_THROUGH.has(key) || key.startsWith('LC_')) && !RUNTIME_VARIABLE.test(key)) env[key] = value;
  }
  return { ...env, ...set };
}

/**
 * Credential files and folders, relative to the home folder, that every
 * agent's own sandbox denies reading (Claude's sandbox.credentials, Codex's
 * permission profile). The daemon adds its own data folder.
 */
export const SANDBOXED_CREDENTIAL_PATHS = [
  '.ssh',
  '.aws',
  '.gnupg',
  '.kube',
  '.docker/config.json',
  '.netrc',
  '.npmrc',
  '.pypirc',
  '.git-credentials',
  '.config/gh',
  '.config/gcloud',
  '.azure',
  '.claude.json',
  '.claude/.credentials.json',
  '.codex',
  '.grok',
  '.config/opencode',
  '.local/share/opencode',
  // Gemini CLI's Google sign-in (gemini-credentials.json, oauth_creds.json) and agy's data.
  '.gemini',
];
