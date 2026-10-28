/**
 * Rule 7 is enforced by lint (eslint.security.js). These cases prove the rules
 * fire, and that the only exemption is cross-spawn inside engine-spawn.ts.
 */
import { describe, it, expect } from 'vitest';
import { ESLint } from 'eslint';
import * as path from 'node:path';

const root = path.resolve(__dirname, '..', '..');
const eslint = new ESLint({ cwd: root });

async function ruleIds(code: string, file = 'src/probe.ts'): Promise<string[]> {
  const [result] = await eslint.lintText(code, { filePath: path.join(root, file) });
  return result!.messages.map((m) => m.ruleId ?? m.message);
}

describe('rule 7 lint bans', () => {
  it('refuses child_process exec and execSync', async () => {
    expect(await ruleIds("import { exec } from 'node:child_process';\nexec('ls');\n")).toContain(
      'no-restricted-imports',
    );
    expect(await ruleIds("import { execSync } from 'child_process';\nexecSync('ls');\n")).toContain(
      'no-restricted-imports',
    );
  });

  it('refuses shell: true', async () => {
    const code = "import { spawn } from 'node:child_process';\nspawn('ls', [], { shell: true });\n";
    expect(await ruleIds(code)).toContain('no-restricted-syntax');
  });

  it('refuses cross-spawn outside the launcher, and allows it inside', async () => {
    const code = "import crossSpawn from 'cross-spawn';\ncrossSpawn('ls', []);\n";
    expect(await ruleIds(code, 'src/persistent-session.ts')).toContain('no-restricted-imports');
    expect(await ruleIds(code, 'src/engine-spawn.ts')).not.toContain('no-restricted-imports');
  });

  it('still refuses a shell inside the launcher', async () => {
    const code = "import { exec } from 'node:child_process';\nexec('ls');\n";
    expect(await ruleIds(code, 'src/engine-spawn.ts')).toContain('no-restricted-imports');
  });

  it('allows execFile with an argument array', async () => {
    const code = "import { execFile } from 'node:child_process';\nexecFile('git', ['status'], () => {});\n";
    expect(await ruleIds(code)).toEqual([]);
  });
});
