import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as net from 'node:net';

/** A short temp folder: Unix socket paths must stay under ~100 bytes. */
export function shortTempDir(): string {
  const base = process.platform === 'darwin' ? '/tmp' : os.tmpdir();
  return fs.realpathSync(fs.mkdtempSync(path.join(base, 'ar-')));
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
