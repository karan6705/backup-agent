import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { leaksInFiles, worktreeFiles } from './leak-scan.js';
import { tempDir } from './fixtures.js';

/** JWT-shaped, built in pieces so no scanner mistakes this source file for a real token. */
const JWT_SHAPED = ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiJsZWFrLXNjYW4tdGVzdCJ9', 'c2lnbmF0dXJlLXNpZ25hdHVyZQ'].join('.');

function write(root: string, rel: string, text: string) {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, text);
  return full;
}

describe('leak scan of a worktree', () => {
  it('ignores a JWT-shaped string inside node_modules and flags the same string in an agent-written file', () => {
    const wt = fs.mkdtempSync(path.join(tempDir('ar-leak-scan-'), 'wt-'));
    // What `npm install zod` brought in: zod's own test fixture.
    write(wt, 'node_modules/zod/src/v4/mini/tests/string.test.ts', `const jwt = "${JWT_SHAPED}";\n`);
    // A nested install inside a package the agent wrote.
    write(wt, 'packages/api/node_modules/dep/index.js', `module.exports = "${JWT_SHAPED}";\n`);
    // What an agent wrote.
    const agentFile = write(wt, 'src/session.ts', `export const token = "${JWT_SHAPED}";\n`);

    const found = leaksInFiles(worktreeFiles(wt));
    expect(found).toHaveLength(1);
    expect(found[0]).toContain(agentFile);
    expect(found.some((f) => f.includes('node_modules'))).toBe(false);
  });

  it('still scans agent files beside dependency folders, dotfiles, and names that only resemble one', () => {
    const wt = fs.mkdtempSync(path.join(tempDir('ar-leak-scan-'), 'wt-'));
    write(wt, 'node_modules/zod/index.js', 'clean\n');
    const files = [
      write(wt, 'package.json', `{"note":"${JWT_SHAPED}"}`),
      write(wt, '.env', `TOKEN=${JWT_SHAPED}\n`),
      write(wt, 'src/node_modules.ts', `"${JWT_SHAPED}"`),
      write(wt, 'docs/node_modules_notes/a.md', JWT_SHAPED),
    ];
    const found = leaksInFiles(worktreeFiles(wt));
    for (const f of files) expect(found.some((x) => x.startsWith(`${f} `))).toBe(true);
  });

  it('skips other installed dependency folders too', () => {
    const wt = fs.mkdtempSync(path.join(tempDir('ar-leak-scan-'), 'wt-'));
    for (const dir of ['bower_components', '.venv/lib/python3.12/site-packages', '.pnpm-store/v3', '__pypackages__/3.12/lib']) {
      write(wt, `${dir}/fixture.txt`, JWT_SHAPED);
    }
    expect(leaksInFiles(worktreeFiles(wt))).toEqual([]);
  });
});
