/**
 * Secret scrubbing (docs/ARCHITECTURE.md rule 9). Every message, log line and relay
 * payload passes through here before it is written or sent, and the event
 * store scrubs before it hashes, so a raw secret never reaches disk or the
 * hash chain.
 *
 * Two passes:
 * 1. Named patterns for credentials with a known shape (AWS, GitHub, OpenAI,
 *    Anthropic, xAI, Slack, Stripe, Google, npm, JWTs, PEM private keys),
 *    plus `NAME=value` assignments whose name says secret (.env files,
 *    config, shell exports) and passwords inside URLs.
 * 2. An entropy check for long random-looking tokens no pattern names.
 *
 * Patterns run on RE2, which matches in linear time, so text an agent wrote
 * cannot stall the store with a pathological input. The patterns here are
 * written for this project in the style of gitleaks rules; none are copied.
 */

import RE2 from 're2';

export interface ScrubResult {
  text: string;
  /** Labels of what was redacted, in order. Never the secret itself. */
  findings: string[];
}

export const redaction = (label: string) => `[REDACTED:${label}]`;

interface NamedPattern {
  label: string;
  re: RE2;
  /** Capture groups kept around the secret, e.g. the variable name in `KEY=secret`. */
  keep?: { before: number; after?: number };
  /** Return false to leave a match alone, given the redacted part. */
  isSecret?: (secret: string) => boolean;
}

function pattern(
  label: string,
  source: string,
  keep?: NamedPattern['keep'],
  flags = 'g',
  isSecret?: NamedPattern['isSecret'],
): NamedPattern {
  return { label, re: new RE2(source, flags), keep, isSecret };
}

/** `"max_tokens": 100000` or `token: true` names a secret-ish key but holds no secret. */
const NOT_A_SECRET_VALUE = /^(?:[0-9.]+|true|false|null|none|undefined|required|optional)$/i;

// Order matters: a more specific shape must run before a broader one that
// would also match it (Anthropic's `sk-ant-` before OpenAI's `sk-`).
const NAMED: NamedPattern[] = [
  pattern('private-key', '-----BEGIN[A-Z ]*PRIVATE KEY-----[\\s\\S]*?-----END[A-Z ]*PRIVATE KEY-----'),
  pattern('aws-access-key-id', '\\b(?:AKIA|ASIA|ABIA|ACCA)[A-Z0-9]{16}\\b'),
  pattern('github-token', '\\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36,255}\\b'),
  pattern('github-token', '\\bgithub_pat_[A-Za-z0-9_]{22,255}\\b'),
  pattern('anthropic-key', '\\bsk-ant-[A-Za-z0-9_-]{20,}'),
  pattern('openai-key', '\\bsk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{20,}'),
  pattern('xai-key', '\\bxai-[A-Za-z0-9_-]{20,}'),
  pattern('slack-token', '\\bxox[abposr]-[A-Za-z0-9-]{10,}'),
  pattern('stripe-key', '\\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{20,}'),
  pattern('google-api-key', '\\bAIza[0-9A-Za-z_-]{35}'),
  pattern('npm-token', '\\bnpm_[A-Za-z0-9]{36}\\b'),
  pattern('jwt', '\\beyJ[A-Za-z0-9_-]{8,}\\.eyJ[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}'),
  // scheme://user:password@host keeps the user and host.
  pattern('url-password', '([a-zA-Z][a-zA-Z0-9+.-]*://[^\\s:/@]+:)[^\\s@/]+(@)', { before: 1, after: 2 }),
  // Authorization: Bearer <token>
  pattern(
    'bearer-token',
    '(authorization\\s*[:=]\\s*["\']?(?:bearer|token)\\s+)[A-Za-z0-9._~+/=-]{8,}',
    { before: 1 },
    'gi',
  ),
  // NAME=value / NAME: value / "name": "value" where the name says secret.
  pattern(
    'secret-assignment',
    '(\\b[a-z0-9_.-]*(?:secret|token|passw(?:or)?d|pwd|api[_-]?key|access[_-]?key|private[_-]?key|client[_-]?secret|credential)s?[a-z0-9_.-]*["\']?\\s*[:=]\\s*["\']?)[^\\s"\'#,;()[\\]{}]{6,}',
    { before: 1 },
    'gi',
    (value) => !NOT_A_SECRET_VALUE.test(value),
  ),
];

/** Candidate tokens for the entropy check. `.` splits hostnames and file names into short parts. */
const TOKEN = new RE2('[A-Za-z0-9+/_=-]{24,}', 'g');
/** A path segment that reads as a word (`src`, `components`, `Button`), as random keys almost never have. */
const WORD_SEGMENT = /^(?:[A-Z]?[a-z]{2,}|[A-Z]{2,})$/;
const ALREADY_REDACTED = /^\[REDACTED:/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX = /^[0-9a-f]+$/i;

/** Minimum Shannon entropy, in bits per character, for an unnamed token to count as a secret. */
export const ENTROPY_THRESHOLD = 4.0;

export function shannonEntropy(s: string): number {
  const counts = new Map<string, number>();
  for (const ch of s) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let h = 0;
  for (const n of counts.values()) {
    const p = n / s.length;
    h -= p * Math.log2(p);
  }
  return h;
}

/**
 * Random-looking: long, mixes upper case, lower case and digits, and has high
 * entropy. Hex digests (git SHAs, sha256) and UUIDs are ids, not secrets.
 * Identifiers like `ButtonGroupWithLabels` have no digits and pass, and a
 * slash-separated token with a word-like segment is a path.
 */
export function looksRandom(token: string): boolean {
  if (UUID.test(token) || HEX.test(token)) return false;
  if (token.includes('/') && token.split('/').some((part) => WORD_SEGMENT.test(part))) return false;
  if (!/[a-z]/.test(token) || !/[A-Z]/.test(token) || !/[0-9]/.test(token)) return false;
  return shannonEntropy(token) >= ENTROPY_THRESHOLD;
}

export interface ScrubOptions {
  /** Run the entropy pass. Off for structural ids (vendor tool-call ids look random by design). */
  entropy?: boolean;
}

export function scrubText(input: string, options: ScrubOptions = {}): ScrubResult {
  const findings: string[] = [];
  let text = input;
  for (const { label, re, keep, isSecret } of NAMED) {
    text = re.replace(text, (...args: unknown[]) => {
      const groups = args as string[];
      const match = groups[0]!;
      const before = keep ? groups[keep.before]! : '';
      const after = keep?.after ? groups[keep.after]! : '';
      if (isSecret && !isSecret(match.slice(before.length, match.length - after.length))) return match;
      findings.push(label);
      return `${before}${redaction(label)}${after}`;
    });
  }
  if (options.entropy !== false) {
    text = TOKEN.replace(text, (token: string, offset: number, whole: string) => {
      if (ALREADY_REDACTED.test(token) || !looksRandom(token)) return token;
      // The value of an id field inside JSON text (a vendor payload kept for audit): `"tool_use_id":"toolu_..."`.
      if (isIdValueAt(whole, offset)) return token;
      findings.push('high-entropy');
      return redaction('high-entropy');
    });
  }
  return { text, findings };
}

/** Keys whose string values are ids chosen by a vendor or by us, not free text. */
const STRUCTURAL_KEYS = new Set(['vendor_ref', 'vendor_session_ref', 'id', 'hash', 'prev_hash']);
/** tool_use_id, request_id, itemId, callId, toolCallId, threadId, turnId and the like. */
const ID_KEY = /^(?:id|[A-Za-z0-9_]*_id|[a-z][A-Za-z0-9]*Id)$/;
const isStructural = (key: string | undefined) => key !== undefined && (STRUCTURAL_KEYS.has(key) || ID_KEY.test(key));
/** A JSON key and the opening quote of its string value, right before a token (escaped quotes too, for JSON inside JSON). */
const JSON_KEY_BEFORE = /\\?"([A-Za-z0-9_]{1,64})\\?"\s*:\s*\\?"$/;

/**
 * Whether the token at `offset` is the whole string value of an id key in
 * JSON text. Only the entropy pass skips it; the named credential patterns
 * have already run over it.
 */
function isIdValueAt(text: string, offset: number): boolean {
  const key = JSON_KEY_BEFORE.exec(text.slice(Math.max(0, offset - 80), offset))?.[1];
  return key !== undefined && isStructural(key);
}

/**
 * Scrub every string inside a JSON value. Named patterns run everywhere; the
 * entropy pass is skipped for structural id fields.
 */
export function scrubDeep<T>(value: T, findings: string[] = [], key?: string): T {
  if (typeof value === 'string') {
    const r = scrubText(value, { entropy: !isStructural(key) });
    findings.push(...r.findings);
    return r.text as T;
  }
  if (Array.isArray(value)) return value.map((v) => scrubDeep(v, findings, key)) as T;
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = scrubDeep(v, findings, k);
    return out as T;
  }
  return value;
}
