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
