/** Rule 3: API keys live only in the OS keychain and are never printed. */
import { describe, it, expect, vi } from 'vitest';
import { PassThrough } from 'node:stream';

const entries = vi.hoisted(() => new Map<string, string>());
const opened = vi.hoisted(() => [] as Array<[string, string]>);
vi.mock('@napi-rs/keyring', () => ({
  Entry: class {
    constructor(
      private readonly service: string,
      private readonly account: string,
    ) {
      opened.push([service, account]);
    }
    getPassword() {
      return entries.get(`${this.service}/${this.account}`) ?? null;
    }
    setPassword(v: string) {
      entries.set(`${this.service}/${this.account}`, v);
    }
    deletePassword() {
      return entries.delete(`${this.service}/${this.account}`);
    }
  },
}));

const { ApiKeys, osKeychain } = await import('../keychain.js');
const { keysCommand } = await import('../cli/keys.js');
const KEY = 'sk-proj-' + 'Ab3Cd5Ef7Gh9Jk2Lm4Np6Qr8St0Uv1Wx';

function io(input = '') {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  let out = '';
  stdout.on('data', (d) => (out += d));
  stdin.end(input);
  return { io: { input: stdin, output: stdout }, out: () => out };
}

describe('ApiKeys', () => {
  it('stores in the OS keychain under the agent-rooms service', () => {
    const keys = new ApiKeys(osKeychain());
    keys.set('openai', KEY);
    expect(opened).toContainEqual(['agent-rooms', 'openai']);
    expect(keys.get('openai')).toBe(KEY);
    expect(keys.delete('openai')).toBe(true);
    expect(keys.has('openai')).toBe(false);
  });

  it('refuses something that is not a key, without echoing it', () => {
    const keys = new ApiKeys(osKeychain());
    try {
      keys.set('openai', 'hunter2-not-a-key');
      expect.unreachable();
    } catch (err) {
      expect((err as Error).message).not.toContain('hunter2');
    }
  });
});

describe('the keys command', () => {
  it('reads the key from stdin, stores it, and never prints it', async () => {
    const { io: streams, out } = io(`${KEY}\n`);
    const keys = new ApiKeys(osKeychain());
    expect(await keysCommand(['set', 'openai'], streams, keys)).toBe(0);
    expect(keys.get('openai')).toBe(KEY);
    expect(out()).not.toContain(KEY);
    expect(out()).toContain('openai: stored in the keychain');
    const status = io();
    await keysCommand(['status'], status.io, keys);
    expect(status.out()).toContain('openai: stored');
    expect(status.out()).not.toContain(KEY);
  });

  it('does not take a key from the command line', async () => {
    const { io: streams, out } = io('');
    expect(await keysCommand(['set', 'openai', KEY], streams, new ApiKeys(osKeychain()))).toBe(1);
    expect(out()).not.toContain(KEY);
  });
});

describe('Google keys and reading a key without echo', () => {
  const AIZA = 'AIza' + 'Sy' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7';
  const AQ = 'AQ.' + 'Ab8RN6' + 'x'.repeat(20) + '-_' + 'Z9y8X7w6V5u4T3s2R1q0P9o8N7m6';

  it('accepts both Google AI Studio formats and refuses others', () => {
    const keys = new ApiKeys(osKeychain('agent-rooms-test-google'));
    expect(() => keys.set('google', AIZA)).not.toThrow();
    expect(() => keys.set('google', AQ)).not.toThrow();
    for (const bad of ['AQ.short', 'AQ:' + 'x'.repeat(50), 'AQ.' + 'x'.repeat(40) + ' y', 'sk-' + 'x'.repeat(40)]) {
      expect(() => keys.set('google', bad)).toThrow('does not look like');
    }
  });

  it('turns echo off on a terminal: nothing typed is shown, Backspace edits, Enter ends', async () => {
    const { readSecretLine } = await import('../cli/keys.js');
    const stdin = Object.assign(new PassThrough(), { isTTY: true, raw: [] as boolean[], setRawMode(on: boolean) { this.raw.push(on); return this; } });
    const stdout = new PassThrough();
    let shown = '';
    stdout.on('data', (d: Buffer) => (shown += d.toString()));
    const read = readSecretLine(stdin as unknown as NodeJS.ReadableStream, stdout, 'Key: ');
    stdin.write(AQ.slice(0, 10));
    stdin.write(`${AQ.slice(10)}Q\u007f`);
    stdin.write('\r');
    expect(await read).toBe(AQ);
    expect(shown).toBe('Key: \n');
    expect(stdin.raw).toEqual([true, false]);
  });

  it('cancels on Ctrl-C without storing anything', async () => {
    const { readSecretLine } = await import('../cli/keys.js');
    const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode() { return this; } });
    const read = readSecretLine(stdin as unknown as NodeJS.ReadableStream, new PassThrough(), '');
    stdin.write('AQ.abc\u0003');
    expect(await read).toBe('');
  });

  it('never repeats the key in an error, even one from the keyring', async () => {
    const throwing = { get: () => undefined, delete: () => false, set: (_n: string, v: string) => { throw new Error(`keyring refused ${v}`); } };
    const streams = io(`${AQ}\n`);
    expect(await keysCommand(['set', 'google'], streams.io, new ApiKeys(throwing))).toBe(1);
    const out = streams.out();
    expect(out).toContain('keyring refused [the key]');
    expect(out).not.toContain(AQ);
  });
});
