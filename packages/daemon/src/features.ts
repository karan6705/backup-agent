/**
 * Feature flags. Each vendor's subscription mode (the owner's own plan,
 * signed in through the vendor's own CLI) sits behind its own flag, so one
 * can be turned off overnight if a vendor's policy changes (docs/ARCHITECTURE.md). For
 * now the flags are local: on for development, and for a release build only
 * the ones a vendor allows. A remote flag service replaces the defaults
 * before launch (docs/TODO.md).
 *
 * Fails closed: every build is a release build unless it is explicitly
 * marked as development (AR_BUILD=development, set only by the repo's own
 * dev scripts). A missing or misspelled value gets release defaults.
 */

export type SubscriptionVendor = 'claude' | 'codex' | 'grok' | 'gemini';

export interface FeatureFlags {
  subscription: Record<SubscriptionVendor, boolean>;
}

/** Why a vendor's subscription mode is off in a release build. Shown to the owner. */
export const SUBSCRIPTION_PENDING_NOTE: Partial<Record<SubscriptionVendor, string>> = {
  codex: 'Pending OpenAI approval.',
  grok: 'Pending written confirmation from xAI.',
  gemini: 'Google no longer serves Gemini CLI on personal Google logins ("migrate to Antigravity", seen 2026-11-12). Use a Gemini API key.',
};

export type BuildKind = 'development' | 'release';

/** Development only when AR_BUILD is exactly "development"; anything else, including unset, is a release. */
export function buildKind(env: NodeJS.ProcessEnv = process.env): BuildKind {
  return env.AR_BUILD === 'development' ? 'development' : 'release';
}

export function defaultFeatureFlags(build: BuildKind = buildKind()): FeatureFlags {
  const dev = build === 'development';
  return {
    subscription: {
      // Allowed through the owner's own unmodified `claude` CLI and login.
      claude: true,
      codex: dev,
      grok: dev,
      // Gemini CLI's own Google login. agy has no subscription mode (its login sits in the shared macOS Keychain).
      // Off everywhere: Google refuses Gemini CLI on personal logins (2026-11-12). Kept as a flag
      // so it can come back if that changes. agy has no subscription mode (shared macOS Keychain).
      gemini: false,
    },
  };
}

export function resolveFeatureFlags(overrides: { subscription?: Partial<Record<SubscriptionVendor, boolean>> } = {}, build?: BuildKind): FeatureFlags {
  const base = defaultFeatureFlags(build);
  return { subscription: { ...base.subscription, ...overrides.subscription } };
}

export class SubscriptionDisabledError extends Error {
  constructor(readonly vendor: SubscriptionVendor) {
    const note = SUBSCRIPTION_PENDING_NOTE[vendor];
    super(`${vendor} subscription mode is turned off${note ? `. ${note}` : ''}`);
    this.name = 'SubscriptionDisabledError';
  }
}

export function assertSubscription(flags: FeatureFlags, vendor: SubscriptionVendor): void {
  if (!flags.subscription[vendor]) throw new SubscriptionDisabledError(vendor);
}

/**
 * Agents turned off for now, with the reason the app shows. A disabled agent
 * is listed but cannot be added to a new room, and never starts in chat (or,
 * from M7, on a task). Remove an entry only after its problem is fixed and
 * checked in a model turn.
 */
export const DISABLED_AGENTS: Readonly<Partial<Record<string, string>>> = {
  // 2026-11-13: agy 1.5.6 ran `cat README.md` without session/request_permission in chat runs (docs/TODO.md).
  agy: 'Temporarily disabled: it ran some commands without asking first. See docs/TODO.md.',
};

export const disabledReason = (vendor: string): string | undefined => DISABLED_AGENTS[vendor];
