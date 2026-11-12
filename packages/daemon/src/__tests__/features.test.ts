import { describe, it, expect } from 'vitest';
import { assertSubscription, buildKind, defaultFeatureFlags, resolveFeatureFlags } from '../features.js';

describe('feature flags', () => {
  it('turn every subscription mode on for development', () => {
    expect(defaultFeatureFlags('development').subscription).toEqual({ claude: true, codex: true, grok: true, gemini: false });
  });

  it('turn Codex, Grok and Gemini subscription off by default in a release build', () => {
    expect(defaultFeatureFlags('release').subscription).toEqual({ claude: true, codex: false, grok: false, gemini: false });
  });

  it('treat every build as a release unless it is explicitly marked as development', () => {
    expect(buildKind({ AR_BUILD: 'development' })).toBe('development');
    expect(buildKind({})).toBe('release');
    expect(buildKind({ AR_BUILD: 'release' })).toBe('release');
    for (const v of ['', 'dev', 'Development', 'development ', 'true', '1']) expect(buildKind({ AR_BUILD: v })).toBe('release');
    expect(buildKind({ NODE_ENV: 'development' })).toBe('release');
  });

  it('give an unset environment release defaults', () => {
    expect(defaultFeatureFlags(buildKind({})).subscription).toEqual({ claude: true, codex: false, grok: false, gemini: false });
    const saved = process.env.AR_BUILD;
    delete process.env.AR_BUILD;
    try {
      expect(resolveFeatureFlags().subscription).toEqual({ claude: true, codex: false, grok: false, gemini: false });
    } finally {
      if (saved !== undefined) process.env.AR_BUILD = saved;
    }
  });

  it('take overrides per vendor', () => {
    expect(resolveFeatureFlags({ subscription: { claude: false } }, 'development').subscription).toEqual({ claude: false, codex: true, grok: true, gemini: false });
  });

  it('explain why a mode is off', () => {
    const off = defaultFeatureFlags('release');
    expect(() => assertSubscription(off, 'codex')).toThrow('codex subscription mode is turned off. Pending OpenAI approval.');
    expect(() => assertSubscription(off, 'grok')).toThrow('grok subscription mode is turned off. Pending written confirmation from xAI.');
    expect(() => assertSubscription(off, 'claude')).not.toThrow();
  });
});
