import { afterAll } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as net from 'node:net';

/** A short temp folder: Unix socket paths must stay under ~100 bytes. */
const made: string[] = [];
afterAll(() => {
  for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

export function shortTempDir(): string {
  const base = process.platform === 'darwin' ? '/tmp' : os.tmpdir();
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(base, 'ar-')));
  made.push(dir);
  return dir;
}

/** Send one raw line to a socket and read the whole reply. */
export function rawRequest(endpoint: string, data: string | Buffer, opts: { end?: boolean } = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    const s = net.createConnection(endpoint);
    let out = '';
    s.setEncoding('utf8');
    s.on('connect', () => (opts.end === false ? s.write(data) : s.end(data)));
    s.on('data', (d: string) => (out += d));
    s.on('end', () => resolve(out));
    s.on('error', reject);
  });
}

export const preToolUse = (tool: string, toolInput: unknown, cwd = '/work') => ({
  session_id: 's1',
  prompt_id: 'p1',
  transcript_path: '/x',
  cwd,
  permission_mode: 'default',
  effort: 'medium',
  hook_event_name: 'PreToolUse',
  tool_name: tool,
  tool_input: toolInput,
  tool_use_id: 'toolu_1',
});
