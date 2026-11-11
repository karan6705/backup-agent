import { describe, it, expect } from 'vitest';
import { assertSubscription, buildKind, defaultFeatureFlags, resolveFeatureFlags } from '../features.js';

describe('feature flags', () => {
  it('turn every subscription mode on for development', () => {
    expect(defaultFeatureFlags('development').subscription).toEqual({ claude: true, codex: true, grok: true });
  });

  it('turn Codex and Grok subscription off by default in a release build', () => {
    expect(defaultFeatureFlags('release').subscription).toEqual({ claude: true, codex: false, grok: false });
  });

  it('know a release build only from AR_BUILD=release', () => {
    expect(buildKind({ AR_BUILD: 'release' })).toBe('release');
    expect(buildKind({ NODE_ENV: 'production' })).toBe('development');
    expect(buildKind({})).toBe('development');
  });

  it('take overrides per vendor', () => {
    expect(resolveFeatureFlags({ subscription: { claude: false } }, 'development').subscription).toEqual({ claude: false, codex: true, grok: true });
  });

  it('explain why a mode is off', () => {
    const off = defaultFeatureFlags('release');
    expect(() => assertSubscription(off, 'codex')).toThrow('codex subscription mode is turned off. Pending OpenAI approval.');
    expect(() => assertSubscription(off, 'grok')).toThrow('grok subscription mode is turned off. Pending written confirmation from xAI.');
    expect(() => assertSubscription(off, 'claude')).not.toThrow();
  });
});
