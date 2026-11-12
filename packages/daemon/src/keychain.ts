/**
 * API keys (rule 3): stored only in the OS keychain (macOS Keychain, Windows
 * Credential Manager, the Secret Service on Linux) through @napi-rs/keyring,
 * and handed only to the one agent that needs it. A key is never written to
 * a file, a log line or an event: this module has no logging, and its
 * errors never include a key.
 */

import { Entry } from '@napi-rs/keyring';

export const KEYCHAIN_SERVICE = 'agent-rooms';

/** The keys the daemon knows how to use, and what each must look like. */
export const API_KEYS = {
  openai: { label: 'OpenAI (Codex)', pattern: /^sk-[A-Za-z0-9_-]{20,}$/ },
  xai: { label: 'xAI (Grok)', pattern: /^xai-[A-Za-z0-9_-]{20,}$/ },
  // Google AI Studio issues two formats: the older AIza... and the newer AQ.<letters, digits, - and _>.
  google: { label: 'Google Gemini API (Gemini CLI, Antigravity)', pattern: /^(AIza[A-Za-z0-9_-]{30,}|AQ\.[A-Za-z0-9_-]{40,})$/ },
  anthropic: { label: 'Anthropic (Claude, API key mode)', pattern: /^sk-ant-[A-Za-z0-9_-]{20,}$/ },
} as const;
export type ApiKeyName = keyof typeof API_KEYS;

export function isApiKeyName(name: string): name is ApiKeyName {
  return Object.prototype.hasOwnProperty.call(API_KEYS, name);
}

/** Where secrets live. The OS keychain in the daemon; an in-memory map in tests. */
export interface SecretStore {
  get(name: string): string | undefined;
  set(name: string, value: string): void;
  delete(name: string): boolean;
}

export function osKeychain(service = KEYCHAIN_SERVICE): SecretStore {
  return {
    get: (name) => new Entry(service, name).getPassword() ?? undefined,
    set: (name, value) => new Entry(service, name).setPassword(value),
    delete: (name) => new Entry(service, name).deletePassword(),
  };
}

export class ApiKeys {
  constructor(private readonly store: SecretStore = osKeychain()) {}

  has(name: ApiKeyName): boolean {
    return this.store.get(name) !== undefined;
  }

  /** The key, for the one agent process that needs it. Never log or record it. */
  get(name: ApiKeyName): string | undefined {
    return this.store.get(name);
  }

  set(name: ApiKeyName, value: string): void {
    const key = value.trim();
    if (!API_KEYS[name].pattern.test(key)) throw new Error(`that does not look like an ${API_KEYS[name].label} API key`);
    this.store.set(name, key);
  }

  delete(name: ApiKeyName): boolean {
    return this.store.delete(name);
  }
}
