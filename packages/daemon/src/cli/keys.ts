/**
 * Store, check or remove an API key in the OS keychain:
 *
 *   pnpm --filter @agent-rooms/daemon keys set openai     (paste the key, then Enter)
 *   pnpm --filter @agent-rooms/daemon keys status
 *   pnpm --filter @agent-rooms/daemon keys delete openai
 *
 * The key is read from stdin, never from the command line (which other
 * processes can see), and is never printed.
 */

import * as readline from 'node:readline';
import { API_KEYS, ApiKeys, isApiKeyName } from '../keychain.js';

/**
 * Read one line without showing it. On a terminal, echo is off (raw mode):
 * nothing typed or pasted is written back, Backspace edits, Enter ends,
 * Ctrl-C or Ctrl-D cancels. Piped input is read as a plain line.
 */
export async function readSecretLine(input: NodeJS.ReadableStream, output: NodeJS.WritableStream, prompt: string): Promise<string> {
  output.write(prompt);
  const tty = input as NodeJS.ReadStream;
  if (tty.isTTY && typeof tty.setRawMode === 'function') {
    return new Promise((resolve) => {
      let value = '';
      tty.setRawMode(true);
      tty.resume();
      const done = (result: string) => {
        tty.setRawMode(false);
        tty.pause();
        tty.off('data', onData);
        output.write('\n');
        resolve(result);
      };
      const onData = (chunk: Buffer) => {
        for (const ch of chunk.toString('utf8')) {
          if (ch === '\r' || ch === '\n') return done(value);
          if (ch === '\u0003' || ch === '\u0004') return done('');
          if (ch === '\u007f' || ch === '\b') value = value.slice(0, -1);
          else if (ch >= ' ') value += ch;
        }
      };
      tty.on('data', onData);
    });
  }
  const rl = readline.createInterface({ input, terminal: false });
  for await (const line of rl) {
    rl.close();
    output.write('\n');
    return line;
  }
  return '';
}

export async function keysCommand(argv: string[], io: { input: NodeJS.ReadableStream; output: NodeJS.WritableStream }, keys = new ApiKeys()): Promise<number> {
  const [command, name] = argv;
  const say = (line: string) => io.output.write(`${line}\n`);
  if (command === 'status') {
    for (const [n, def] of Object.entries(API_KEYS)) say(`${n}: ${keys.has(n as never) ? 'stored' : 'not stored'} (${def.label})`);
    return 0;
  }
  if ((command === 'set' || command === 'delete') && name && isApiKeyName(name)) {
    if (command === 'delete') {
      say(keys.delete(name) ? `${name}: removed from the keychain` : `${name}: was not stored`);
      return 0;
    }
    const value = await readSecretLine(io.input, io.output, `Paste the ${API_KEYS[name].label} API key and press Enter: `);
    try {
      keys.set(name, value);
    } catch (err) {
      // Our own messages never include the key; a keyring error might, so it is cut out in any case.
      const message = err instanceof Error ? err.message : 'could not store the key';
      const trimmed = value.trim();
      say(trimmed.length >= 4 ? message.split(trimmed).join('[the key]').split(value).join('[the key]') : message);
      return 1;
    }
    say(`${name}: stored in the keychain`);
    return 0;
  }
  say(`usage: keys status | keys set <${Object.keys(API_KEYS).join('|')}> | keys delete <name>`);
  return 2;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  process.exitCode = await keysCommand(process.argv.slice(2), { input: process.stdin, output: process.stdout });
}
