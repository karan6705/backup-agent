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

export async function readSecretLine(input: NodeJS.ReadableStream, output: NodeJS.WritableStream, prompt: string): Promise<string> {
  output.write(prompt);
  const rl = readline.createInterface({ input, terminal: false });
  const tty = input as NodeJS.ReadStream;
  if (tty.isTTY) tty.setRawMode?.(false);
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
      say((err as Error).message);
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
