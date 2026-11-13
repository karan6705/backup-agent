/**
 * M3 smoke test: the real app (built, with the staged daemon) on a fresh
 * data folder. Run with `pnpm --filter @agent-rooms/desktop test:e2e`.
 */
import { _electron as electron, expect, test } from '@playwright/test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('starts the daemon, keeps the page away from Node, and quits through the ordered stop', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ar-e2e-'));
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && k !== 'ELECTRON_RUN_AS_NODE') env[k] = v;
  const app = await electron.launch({ args: [appDir], cwd: appDir, env: { ...env, AR_DATA_DIR: path.join(dataDir, 'data') } });
  const lines: string[] = [];
  app.process().stdout?.on('data', (d: Buffer) => lines.push(...String(d).split('\n')));

  const page = await app.firstWindow();
  await expect(page).toHaveTitle('Agent Rooms');
  await expect(page.getByTestId('daemon-status')).toHaveText(/^Daemon \S+ \((development|release)\)$/, { timeout: 30_000 });
  // Stage A: the open-network warning is up until the egress proxy enforces agent network (M1).
  await expect(page.getByTestId('open-network-banner')).toHaveText('Agents have open network access. Use this build only on your own Mac.');
  await expect(page.getByTestId('agent-list')).toContainText('claude');

  // No Node in the page; the bridge is exactly the typed API.
  const surface = await page.evaluate(() => ({
    require: typeof (window as unknown as { require?: unknown }).require,
    process: typeof (window as unknown as { process?: unknown }).process,
    bridge: Object.keys((window as unknown as { agentRooms: object }).agentRooms).sort(),
    frozen: Object.isFrozen((window as unknown as { agentRooms: object }).agentRooms),
  }));
  expect(surface).toEqual({ require: 'undefined', process: 'undefined', bridge: ['onStream', 'request'], frozen: true });

  // Requests go through the daemon's parser: unknown methods and bad params are refused.
  const replies = await page.evaluate(async () => {
    const r = (window as unknown as { agentRooms: { request(m: string, p?: unknown): Promise<{ ok: boolean; error?: { code: string } }> } }).agentRooms;
    return [await r.request('status'), await r.request('shell.run', { cmd: 'ls' }), await r.request('timeline.page', { roomId: 'x' })].map((x) => (x.ok ? 'ok' : x.error!.code));
  });
  expect(replies).toEqual(['ok', 'unknown_method', 'invalid_request']);

  // No navigation away, no new windows.
  const before = page.url();
  await page.evaluate(() => {
    window.location.href = 'https://example.com/';
  });
  await page.waitForTimeout(500);
  expect(page.url()).toBe(before);
  expect(await page.evaluate(() => window.open('https://example.com/') === null)).toBe(true);
  expect(app.windows()).toHaveLength(1);

  await page.screenshot({ path: path.join(appDir, 'test-results', 'app-window.png') });

  // Quit: the main process asks the daemon for its ordered stop and waits for it.
  const exited = new Promise((r) => app.process().once('exit', r));
  await app.evaluate(({ app: a }) => a.quit());
  await exited;
  expect(lines).toContain('[main] quitting: stopping the daemon');
  expect(lines).toContain('[main] daemon stopped');
  expect(lines.some((l) => l.startsWith('[main] daemon exited (0)'))).toBe(true);
  fs.rmSync(dataDir, { recursive: true, force: true });
});
