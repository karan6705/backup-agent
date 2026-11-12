/** Rule 9: secrets are scrubbed from every message, log line and payload. */
import { describe, it, expect } from 'vitest';
import { looksRandom, scrubDeep, scrubText } from '../security/scrub.js';
import { createLogger } from '../logger.js';
import { dotEnv, fake } from './fixtures.js';

describe('named credential patterns', () => {
  it.each([
    ['AWS access key id', fake.awsAccessKeyId, 'aws-access-key-id'],
    ['GitHub classic token', fake.githubClassic, 'github-token'],
    ['GitHub fine-grained token', fake.githubFineGrained, 'github-token'],
    ['OpenAI key', fake.openai, 'openai-key'],
    ['Anthropic key', fake.anthropic, 'anthropic-key'],
    ['xAI key', fake.xai, 'xai-key'],
    ['Slack token', fake.slack, 'slack-token'],
    ['JWT', fake.jwt, 'jwt'],
    ['PEM private key', fake.pem, 'private-key'],
  ])('redacts a %s', (_what, secret, label) => {
    const { text, findings } = scrubText(`use ${secret} for this`);
    expect(text).not.toContain(secret);
    expect(text).toContain(`[REDACTED:${label}]`);
    expect(findings).toContain(label);
  });

  it('labels an Anthropic key as Anthropic, not OpenAI', () => {
    expect(scrubText(fake.anthropic).findings).toEqual(['anthropic-key']);
  });

  it('redacts a free-standing AWS secret access key by entropy', () => {
    const { text } = scrubText(`the secret is ${fake.awsSecretAccessKey} ok`);
    expect(text).not.toContain(fake.awsSecretAccessKey);
  });

  it('keeps the user and host of a URL and drops its password', () => {
    const { text } = scrubText(`postgres://app:${fake.dbPassword}@db.internal:5432/app`);
    expect(text).toBe('postgres://app:[REDACTED:url-password]@db.internal:5432/app');
  });

  it('keeps the header name of a bearer token', () => {
    expect(scrubText(`Authorization: Bearer ${fake.random}`).text).toBe('Authorization: Bearer [REDACTED:bearer-token]');
  });
});

describe('a .env file', () => {
  const { text, findings } = scrubText(dotEnv);

  it('removes every secret value', () => {
    for (const secret of [
      fake.awsAccessKeyId,
      fake.awsSecretAccessKey,
      fake.openai,
      fake.anthropic,
      fake.xai,
      fake.githubClassic,
      fake.dbPassword,
      fake.random,
    ]) {
      expect(text).not.toContain(secret);
    }
    expect(findings.length).toBeGreaterThanOrEqual(8);
  });

  it('keeps variable names and harmless settings', () => {
    for (const kept of ['NODE_ENV=development', 'PORT=3000', 'LOG_LEVEL=debug', 'OPENAI_API_KEY=', 'SESSION_SECRET=']) {
      expect(text).toContain(kept);
    }
  });
});

describe('what is not a secret', () => {
  it.each([
    ['a git commit SHA', 'commit 3eacb54f0e1d2c3b4a5968778695a4b3c2d1e0f9'],
    ['a sha256 digest', 'hash 9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08'],
    ['a UUID', 'task 0192f1a2-7b3c-7d4e-8f5a-6b7c8d9e0f1a'],
    ['a path', 'edit src/components/ButtonGroupWithLabels.tsx and packages/v2/Button3Group/index.ts'],
    ['an identifier', 'call createAuthenticatedSessionManagerFactory'],
    ['a numeric token count', '{"max_tokens": 100000, "input_tokens": 123456}'],
    ['a boolean setting', 'require_token: true'],
    ['prose', 'Please do not commit the password file to git.'],
  ])('leaves %s alone', (_what, input) => {
    expect(scrubText(input)).toEqual({ text: input, findings: [] });
  });

  it('only flags long, mixed, high-entropy tokens', () => {
    expect(looksRandom(fake.random)).toBe(true);
    expect(looksRandom('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa1A')).toBe(false);
    expect(looksRandom('ButtonGroupWithLabelsAndIcons')).toBe(false);
  });
});

describe('scrubDeep', () => {
  it('scrubs every string in a payload and reports what it removed', () => {
    const findings: string[] = [];
    const out = scrubDeep({ body: `key ${fake.openai}`, argv: ['curl', '-H', `x-api-key: ${fake.xai}`] }, findings);
    expect(JSON.stringify(out)).not.toContain(fake.openai);
    expect(JSON.stringify(out)).not.toContain(fake.xai);
    expect(findings).toEqual(['openai-key', 'xai-key']);
  });

  it('keeps random-looking vendor ids but still removes a named credential in them', () => {
    const id = 'toolu_01' + fake.random;
    expect(scrubDeep({ vendor_ref: id, request_id: id })).toEqual({ vendor_ref: id, request_id: id });
    expect(scrubDeep({ vendor_ref: fake.githubClassic }).vendor_ref).toBe('[REDACTED:github-token]');
  });

  it('keeps vendor id fields inside a raw vendor payload (JSON text), and only those', () => {
    const id = 'toolu_01' + fake.random;
    // Claude's PreToolUse payload, as the tool request keeps it (raw_truncated), and once more JSON-escaped.
    const raw = JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: id, tool_input: { command: 'ls' } });
    expect(scrubDeep({ raw_truncated: raw }).raw_truncated).toBe(raw);
    const nested = JSON.stringify({ raw });
    expect(scrubText(nested).text).toBe(nested);
    for (const key of ['itemId', 'callId', 'toolCallId', 'threadId', 'turnId', 'request_id', 'id']) {
      expect(scrubText(JSON.stringify({ [key]: id })).text, key).toContain(id);
      expect(scrubDeep({ [key]: id }), key).toEqual({ [key]: id });
    }
    // The same random token anywhere else is still removed: free text, a non-id key, a value that only follows an id.
    expect(scrubText(JSON.stringify({ body: id })).text).not.toContain(id);
    expect(scrubText(JSON.stringify({ tool_use_id: 'x', body: id })).text).not.toContain(id);
    expect(scrubText(`tool_use_id ${id}`).text).not.toContain(id);
    expect(scrubText(JSON.stringify({ identity: id, valid: id })).text).not.toContain(id);
    // A named credential in an id field is still removed.
    expect(scrubText(JSON.stringify({ tool_use_id: fake.openai })).text).not.toContain(fake.openai);
    expect(scrubText(JSON.stringify({ itemId: fake.githubClassic })).text).toContain('[REDACTED:github-token]');
  });
});

describe('logger', () => {
  it('scrubs every line before it is written', () => {
    const lines: string[] = [];
    const log = createLogger((line) => lines.push(line));
    log.info(`using ${fake.anthropic}`, { env: dotEnv });
    expect(lines).toHaveLength(1);
    for (const secret of [fake.anthropic, fake.openai, fake.xai, fake.githubClassic]) {
      expect(lines[0]).not.toContain(secret);
    }
  });
});
