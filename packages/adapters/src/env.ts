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

export function agentEnv(set: Record<string, string>, source: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) {
    if (value !== undefined && (PASSED_THROUGH.has(key) || key.startsWith('LC_'))) env[key] = value;
  }
  return { ...env, ...set };
}
