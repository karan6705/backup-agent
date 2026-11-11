/**
 * How a codex session authenticates. Three paths, one interface, so a new one
 * changes this file and not the adapter:
 *
 * - apiKey: the key is read from the keychain at login and sent to codex over
 *   the protocol, into an ephemeral (memory-only) store in a fresh
 *   CODEX_HOME. Never the environment, a file, a log or an event.
 * - subscription: codex's own ChatGPT login (codexLogin below), run and kept
 *   by codex in the app's persistent CODEX_HOME, which codex refreshes itself.
 *   We only ask codex which kind of account it has; we never read, copy or
 *   log the tokens, and codex never sends them to us.
 * - externalTokens (not used yet): if OpenAI approves our app, the app runs
 *   the ChatGPT OAuth itself with its own client ID and hands codex the
 *   tokens over the protocol; codex asks for fresh ones through
 *   `account/chatgptAuthTokens/refresh`. The token source is the caller's.
 *
 * Verified against codex 0.165.0: `forced_login_method = "chatgpt"` refuses
 * API-key login and `"api"` refuses ChatGPT login, so a session can only end
 * up with the account kind its mode expects.
 */

import type { ChildProcess } from 'node:child_process';
import { spawnEngine } from '@agent-rooms/engine';
import { CODEX_ARGS, codexEnv, prepareCodexHome, startLock, type CodexAuthMode } from './launch.js';
import type { AccountLoginCompletedNotification } from './protocol/v2/AccountLoginCompletedNotification.js';
import type { ChatgptAuthTokensRefreshParams } from './protocol/v2/ChatgptAuthTokensRefreshParams.js';
import type { ChatgptAuthTokensRefreshResponse } from './protocol/v2/ChatgptAuthTokensRefreshResponse.js';
import type { GetAccountResponse } from './protocol/v2/GetAccountResponse.js';
import type { LoginAccountParams } from './protocol/v2/LoginAccountParams.js';
import type { LoginAccountResponse } from './protocol/v2/LoginAccountResponse.js';
import { JsonRpcPeer } from './rpc.js';

/** Tokens from our own OAuth (externalTokens). Never logged; passed straight to codex. */
export type ChatgptTokens = ChatgptAuthTokensRefreshResponse;

export type CodexAuth =
  | { mode: 'apiKey'; apiKey: () => string }
  | { mode: 'subscription' }
  | {
      mode: 'externalTokens';
      /** Fresh tokens: at start ('initial') and whenever codex asks. */
      tokens: (request: { reason: 'initial' | ChatgptAuthTokensRefreshParams['reason']; previousAccountId?: string | null }) => Promise<ChatgptTokens>;
    };

/** The account kind codex must report for each mode. */
const EXPECTED_ACCOUNT: Record<CodexAuthMode, string> = { apiKey: 'apiKey', subscription: 'chatgpt', externalTokens: 'chatgpt' };

export const CODEX_LOGIN_HINT = 'pnpm --filter @agent-rooms/daemon codex-login';

/**
 * Log the session in (apiKey, externalTokens) or check codex's own login
 * (subscription). Returns why the session must not run, or undefined.
 */
export async function authenticate(peer: JsonRpcPeer, auth: CodexAuth): Promise<string | undefined> {
  if (auth.mode === 'apiKey') {
    await peer.request('account/login/start', { type: 'apiKey', apiKey: auth.apiKey() } satisfies LoginAccountParams);
  } else if (auth.mode === 'externalTokens') {
    const t = await auth.tokens({ reason: 'initial' });
    await peer.request('account/login/start', {
      type: 'chatgptAuthTokens',
      accessToken: t.accessToken,
      chatgptAccountId: t.chatgptAccountId,
      chatgptPlanType: t.chatgptPlanType,
    } satisfies LoginAccountParams);
  }
  const { account } = await peer.request<GetAccountResponse>('account/read', { refreshToken: false });
  const kind = account?.type ?? 'none';
  if (kind === EXPECTED_ACCOUNT[auth.mode]) return undefined;
  if (auth.mode === 'subscription') {
    return kind === 'none' ? `codex is not signed in to ChatGPT; sign in with: ${CODEX_LOGIN_HINT}` : `codex is signed in with ${kind}, not ChatGPT`;
  }
  return `codex did not take the ${auth.mode === 'apiKey' ? 'API key' : 'ChatGPT tokens'} (account: ${kind})`;
}

/**
 * Answer codex's `account/chatgptAuthTokens/refresh`. Only an externalTokens
 * session has tokens to give; any other session refuses (codex refreshes a
 * subscription login itself).
 */
export async function refreshTokens(auth: CodexAuth, params: ChatgptAuthTokensRefreshParams): Promise<ChatgptTokens | undefined> {
  if (auth.mode !== 'externalTokens') return undefined;
  return auth.tokens({ reason: params.reason, ...(params.previousAccountId !== undefined ? { previousAccountId: params.previousAccountId } : {}) });
}

// ─── Subscription sign-in ─────────────────────────────────────────────────

export interface CodexLoginOptions {
  /** The app's persistent CODEX_HOME (never the owner's ~/.codex). */
  home: string;
  /** 'browser': codex opens a local callback page; 'device': a code to type on another device. */
  method: 'browser' | 'device';
  /** Show the owner where to sign in. The URL and code are not secrets, but are not logged. */
  show: (prompt: { url: string; code?: string }) => void;
  /** Give up after this long. Default 10 minutes. */
  timeoutMs?: number;
  signal?: AbortSignal;
  codexBin?: string;
  env?: NodeJS.ProcessEnv;
}

export type CodexLoginResult = { signedIn: true; alreadySignedIn: boolean } | { signedIn: false; reason: string };

/** Start an app-server on the app's persistent home for sign-in work, run `fn`, then stop it. */
async function withAccountServer<T>(
  options: { home: string; codexBin?: string; env?: NodeJS.ProcessEnv },
  fn: (peer: JsonRpcPeer, exited: Promise<string>) => Promise<T>,
): Promise<T> {
  // Take a turn with agent sessions starting on the same home (see startLock);
  // the turn ends once codex has initialized.
  let release: () => void = () => undefined;
  await new Promise<void>((ourTurn) => {
    void startLock(options.home, () => {
      ourTurn();
      return new Promise<void>((done) => (release = done));
    });
  });
  try {
    return await accountServer(options, fn, () => release());
  } finally {
    release();
  }
}

async function accountServer<T>(
  options: { home: string; codexBin?: string; env?: NodeJS.ProcessEnv },
  fn: (peer: JsonRpcPeer, exited: Promise<string>) => Promise<T>,
  started: () => void,
): Promise<T> {
  prepareCodexHome(options.home, 'subscription');
  const proc: ChildProcess = spawnEngine(options.codexBin ?? 'codex', CODEX_ARGS, {
    cwd: options.home,
    // No agent runs here, so the home doubles as the temp folder.
    env: codexEnv({ home: options.home, tempDir: options.home }, options.env),
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
  });
  const peer = new JsonRpcPeer(proc.stdout!, proc.stdin!);
  proc.stderr?.resume();
  const exited = new Promise<string>((resolve) => proc.on('exit', (code) => resolve(`codex exited with ${code}`)));
  proc.on('exit', () => peer.close(new Error('codex exited')));
  peer.onRequest(async (method) => {
    throw new Error(`refused during sign-in: ${method}`);
  });
  try {
    await peer.request('initialize', { clientInfo: { name: 'agent-rooms', title: 'Agent Rooms', version: '0.0.0' }, capabilities: null });
    peer.notify('initialized');
    started();
    return await fn(peer, exited);
  } finally {
    peer.close(new Error('done'));
    if (proc.exitCode === null && proc.pid !== undefined) {
      try {
        process.kill(process.platform === 'win32' ? proc.pid : -proc.pid, 'SIGTERM');
      } catch {
        proc.kill('SIGTERM');
      }
    }
  }
}

/** Which kind of account codex has in the app's home ('none' when signed out). Never the tokens. */
export function codexAccountKind(options: { home: string; codexBin?: string; env?: NodeJS.ProcessEnv }): Promise<string> {
  return withAccountServer(options, async (peer) => {
    const { account } = await peer.request<GetAccountResponse>('account/read', { refreshToken: false });
    return account?.type ?? 'none';
  });
}

/**
 * Run codex's own ChatGPT sign-in through app-server. Codex talks to OpenAI,
 * receives the tokens and stores them in its CODEX_HOME; we see only the
 * sign-in URL (and device code) and whether it worked.
 */
export function codexLogin(options: CodexLoginOptions): Promise<CodexLoginResult> {
  return withAccountServer(options, async (peer, exited) => {
    let loginId: string | undefined;
    const completed = new Promise<AccountLoginCompletedNotification>((resolve) => {
      peer.on('notification', (method: string, params: unknown) => {
        const p = params as AccountLoginCompletedNotification;
        if (method === 'account/login/completed' && p.loginId === loginId) resolve(p);
      });
    });
    const before = await peer.request<GetAccountResponse>('account/read', { refreshToken: false });
    if (before.account?.type === 'chatgpt') return { signedIn: true, alreadySignedIn: true };

    const started = await peer.request<LoginAccountResponse>(
      'account/login/start',
      (options.method === 'device' ? { type: 'chatgptDeviceCode' } : { type: 'chatgpt' }) satisfies LoginAccountParams,
    );
    if (started.type === 'chatgpt') {
      loginId = started.loginId;
      options.show({ url: started.authUrl });
    } else if (started.type === 'chatgptDeviceCode') {
      loginId = started.loginId;
      options.show({ url: started.verificationUrl, code: started.userCode });
    } else {
      return { signedIn: false, reason: `codex started a ${started.type} sign-in, not ChatGPT` };
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    const outcome = await Promise.race([
      completed.then((c) => (c.success ? undefined : (c.error ?? 'sign-in did not complete'))),
      exited,
      new Promise<string>((resolve) => {
        timer = setTimeout(() => resolve('sign-in timed out'), options.timeoutMs ?? 10 * 60_000);
      }),
      new Promise<string>((resolve) => {
        if (options.signal?.aborted) resolve('sign-in canceled');
        options.signal?.addEventListener('abort', () => resolve('sign-in canceled'), { once: true });
      }),
    ]);
    clearTimeout(timer);
    if (outcome !== undefined) {
      await peer.request('account/login/cancel', { loginId }, 5_000).catch(() => undefined);
      return { signedIn: false, reason: outcome };
    }
    const after = await peer.request<GetAccountResponse>('account/read', { refreshToken: false });
    return after.account?.type === 'chatgpt'
      ? { signedIn: true, alreadySignedIn: false }
      : { signedIn: false, reason: `codex reports ${after.account?.type ?? 'no'} account after sign-in` };
  });
}

/** Sign codex out of the app's home (codex deletes its own stored login). */
export function codexLogout(options: { home: string; codexBin?: string; env?: NodeJS.ProcessEnv }): Promise<void> {
  return withAccountServer(options, async (peer) => {
    await peer.request('account/logout', undefined);
  });
}
