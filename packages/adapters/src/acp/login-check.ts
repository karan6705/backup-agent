/**
 * Does a vendor's own subscription login actually work? Asked of the vendor,
 * never answered by finding credential files: Google accepted a Gemini CLI
 * sign-in and wrote its token files, then refused every session ("This
 * client is no longer supported for Gemini Code Assist for individuals").
 *
 * The check starts the vendor's ACP server in its app-owned home (the
 * working folder too, never the owner's home), with the same settings as a
 * session, and asks it to authenticate with its login method and open a
 * session with no MCP servers. No prompt is ever sent, so no model request
 * is made and no tool can run; any permission request is refused. For
 * gemini, authenticate with the Google login is also how the sign-in itself
 * starts (Gemini opens the Google page), so no interactive Gemini session is
 * ever needed.
 */

import * as acp from '@agentclientprotocol/sdk';
import { killEngineTree, spawnEngine } from '@agent-rooms/engine';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { Readable, Writable } from 'node:stream';
import { acpEnv, prepareAcpLaunch } from './vendors.js';

export interface LoginCheck {
  ok: boolean;
  /** The vendor's own words when it refused. */
  message: string;
}

export async function checkAcpLogin(o: { vendor: 'grok' | 'gemini'; bin: string; home: string; env?: NodeJS.ProcessEnv; timeoutMs?: number }): Promise<LoginCheck> {
  const tempDir = path.join(o.home, 'tmp');
  fs.mkdirSync(tempDir, { recursive: true, mode: 0o700 });
  const launch = prepareAcpLaunch({ vendor: o.vendor, auth: 'subscription', vendorHome: o.home, tempDir });
  const proc = spawnEngine(o.bin, launch.args, { cwd: o.home, env: acpEnv(launch, o.env), stdio: ['pipe', 'pipe', 'pipe'], detached: process.platform !== 'win32' });
  proc.stderr?.resume();
  const conn = acp
    .client({ name: 'agent-rooms' })
    // Never prompted, so nothing should ask; if anything does, the answer is no.
    .onRequest(acp.methods.client.session.requestPermission, () => ({ outcome: { outcome: 'cancelled' } }))
    .connect(acp.ndJsonStream(Writable.toWeb(proc.stdin!) as WritableStream<Uint8Array>, Readable.toWeb(proc.stdout!) as ReadableStream<Uint8Array>));
  let timer: ReturnType<typeof globalThis.setTimeout> | number | undefined;
  const timeout = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(`${o.vendor} did not answer in time`)), o.timeoutMs ?? 300_000)));
  try {
    const check = (async () => {
      await conn.agent.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: 'agent-rooms', version: '0.0.0' },
      });
      await conn.agent.request(acp.methods.agent.authenticate, { methodId: launch.authMethod! });
      const session = await conn.agent.request(acp.methods.agent.session.new, { cwd: o.home, mcpServers: [] });
      if (!session.sessionId) throw new Error(`${o.vendor} opened no session`);
    })();
    await Promise.race([check, timeout]);
    return { ok: true, message: `${o.vendor} accepted the login` };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, message: message.slice(0, 500) };
  } finally {
    clearTimeout(timer as Parameters<typeof clearTimeout>[0]);
    if (proc.exitCode === null && proc.signalCode === null) killEngineTree(proc);
  }
}
