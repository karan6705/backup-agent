/**
 * M3 smoke test: the real app (built, with the staged daemon) on a fresh
 * data folder. Run with `pnpm --filter @agent-rooms/desktop test:e2e`.
 */
import { _electron as electron, expect, test, type ElectronApplication } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

/** Answer the next native folder picker with `folder` (the dialog runs in the main process). */
async function pickFolderAs(app: ElectronApplication, folder: string): Promise<void> {
  await app.evaluate(({ dialog }, f) => {
    dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [f] })) as unknown as typeof dialog.showOpenDialog;
  }, folder);
}

const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * A PATH with only the stand-in claude (e2e/fixtures/fake-claude.mjs) and
 * node, plus the system folders: the app never finds, version-checks or
 * starts the owner's real agent CLIs in these tests.
 */
function fakeBin(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ar-e2e-bin-'));
  fs.copyFileSync(path.join(appDir, 'e2e', 'fixtures', 'fake-claude.mjs'), path.join(dir, 'claude'));
  fs.chmodSync(path.join(dir, 'claude'), 0o755);
  fs.symlinkSync(process.execPath, path.join(dir, 'node'));
  return dir;
}

function launchEnv(dataDir: string, bin = fakeBin()): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && k !== 'ELECTRON_RUN_AS_NODE') env[k] = v;
  return { ...env, PATH: `${bin}:/usr/bin:/bin`, AR_DATA_DIR: dataDir };
}

test('starts the daemon, keeps the page away from Node, and quits through the ordered stop', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ar-e2e-'));
  const app = await electron.launch({ args: [appDir], cwd: appDir, env: launchEnv(path.join(dataDir, 'data')) });
  const lines: string[] = [];
  app.process().stdout?.on('data', (d: Buffer) => lines.push(...String(d).split('\n')));

  const page = await app.firstWindow();
  await expect(page).toHaveTitle('Agent Rooms');
  await expect(page.getByTestId('daemon-status')).toHaveText(/^Daemon \S+ \((development|release)\)$/, { timeout: 30_000 });
  // Stage A: the open-network warning is up until the egress proxy enforces agent network (M1).
  await expect(page.getByTestId('open-network-banner')).toHaveText('Agents have open network access. Use this build only on your own Mac.');
  await expect(page.getByTestId('open-network-badge')).toBeVisible();
  await expect(page.getByTestId('agent-list')).toContainText('claude');
  // The strip can be hidden for the session; the sidebar badge stays.
  await page.getByTestId('dismiss-banner').click();
  await expect(page.getByTestId('open-network-banner')).toHaveCount(0);
  await expect(page.getByTestId('open-network-badge')).toBeVisible();

  // No Node in the page; the bridge is exactly the typed API.
  const surface = await page.evaluate(() => ({
    require: typeof (window as unknown as { require?: unknown }).require,
    process: typeof (window as unknown as { process?: unknown }).process,
    bridge: Object.keys((window as unknown as { agentRooms: object }).agentRooms).sort(),
    frozen: Object.isFrozen((window as unknown as { agentRooms: object }).agentRooms),
  }));
  expect(surface).toEqual({ require: 'undefined', process: 'undefined', bridge: ['onStream', 'pickFolder', 'request'], frozen: true });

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


async function quit(app: ElectronApplication) {
  const exited = new Promise((r) => app.process().once('exit', r));
  await app.evaluate(({ app: a }) => a.quit());
  await exited;
}

test('M5: creates a room from a git repo, shows its timeline, sends messages, and keeps it across a restart', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ar-e2e-room-'));
  const repo = path.join(base, 'todo-app');
  fs.mkdirSync(repo);
  fs.writeFileSync(path.join(repo, 'README.md'), '# todo\n');
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo });
  git('init', '-q', '-b', 'main');
  git('add', '-A');
  git('-c', 'user.name=t', '-c', 'user.email=t@t.invalid', 'commit', '-q', '-m', 'start');
  const dataDir = path.join(base, 'data');

  let app = await electron.launch({ args: [appDir], cwd: appDir, env: launchEnv(dataDir) });
  let page = await app.firstWindow();
  // Any error in the page fails the test (a crash would otherwise show only as a missing element).
  const pageErrors: string[] = [];
  page.on('pageerror', (e) => pageErrors.push(e.message));
  await expect(page.getByTestId('daemon-status')).toHaveText(/^Daemon /, { timeout: 30_000 });
  await page.getByTestId('new-room').click();
  // A home folder is refused by the daemon, in plain words.
  await pickFolderAs(app, fs.realpathSync(os.homedir()));
  await page.getByTestId('room-pick-folder').click();
  await page.getByTestId('room-create').click();
  await expect(page.getByTestId('room-error')).toContainText('is a home folder');
  await pickFolderAs(app, fs.realpathSync(repo));
  await page.getByTestId('room-pick-folder').click();
  await expect(page.getByTestId('room-repo')).toContainText('todo-app');
  await page.getByTestId('room-name').fill('Todo app');
  await page.getByTestId('room-create').click();

  await expect(page.getByTestId('room-title')).toHaveText('Todo app');
  await expect(page.getByTestId('timeline').getByTestId('event-repo')).toHaveText('Room created on todo-app');
  await expect(page.getByTestId('cost-panel')).toContainText('No turns yet.');
  await expect(page.getByTestId('cards')).toContainText('Nothing needs you right now.');
  await expect(page.getByTestId('room-empty')).toBeVisible();

  // The owner writes; it lands in the timeline at once (from the stream), markup as text.
  await page.getByTestId('composer-body').fill('Hello agents. <b>not bold</b>');
  await page.getByTestId('composer-body').press('Enter');
  const own = page.locator('[data-testid="message-group"][data-from="owner"] [data-testid="message"]');
  await expect(own.last()).toContainText('Hello agents. <b>not bold</b>');
  expect(await own.last().locator('b').count()).toBe(0);
  // The stand-in claude answers in chat mode.
  await expect(page.locator('[data-testid="message-group"][data-from="claude"]')).toContainText('small todo app', { timeout: 30_000 });
  await page.getByTestId('composer-mode-ask').click();
  await page.getByTestId('composer-to').selectOption('claude');
  await page.getByTestId('composer-body').fill('Claude, one more thing.');
  await page.getByTestId('composer-send').click();
  await expect(own.last()).toContainText('to claude');
  await page.screenshot({ path: path.join(appDir, 'test-results', 'room-window.png') });
  expect(pageErrors).toEqual([]);
  await quit(app);

  // After a restart the room and its timeline are rebuilt from the event log.
  app = await electron.launch({ args: [appDir], cwd: appDir, env: launchEnv(dataDir) });
  page = await app.firstWindow();
  await page.getByTestId('room-list').getByText('Todo app').click();
  await expect(page.locator('[data-testid="message-group"][data-from="owner"] [data-testid="message"]')).toHaveCount(2);
  await quit(app);
  fs.rmSync(base, { recursive: true, force: true });
});

test('chat mode: an agent answers read-only, asks for a command on a card, and the room looks right in light and dark', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ar-e2e-chat-'));
  const repo = path.join(base, 'todo-app');
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'README.md'), '# todo-app\n\nA small todo app.\n');
  fs.writeFileSync(path.join(repo, 'src', 'todo.js'), 'export const todos = [];\n');
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo });
  git('init', '-q', '-b', 'main');
  git('add', '-A');
  git('-c', 'user.name=t', '-c', 'user.email=t@t.invalid', 'commit', '-q', '-m', 'start');
  const shots = path.join(appDir, 'test-results');

  const app = await electron.launch({ args: [appDir], cwd: appDir, env: launchEnv(path.join(base, 'data')) });
  const page = await app.firstWindow();
  const pageErrors: string[] = [];
  page.on('pageerror', (e) => pageErrors.push(e.message));
  await page.setViewportSize({ width: 1280, height: 800 });
  await expect(page.getByTestId('daemon-status')).toHaveText(/^Daemon /, { timeout: 30_000 });

  // The empty home screen says what to do first.
  await expect(page.getByTestId('home')).toContainText('Create your first room');
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.waitForTimeout(600);
  await page.screenshot({ path: path.join(shots, 'home-dark.png') });

  // A room with Claude (the stand-in) and Codex (not installed on this PATH).
  const created = await page.evaluate(
    (r) => (window as unknown as { agentRooms: { request(m: string, p: unknown): Promise<{ ok: boolean; result: { roomId: string } }> } }).agentRooms.request('room.create', { repo: r, room: { name: 'Todo app', agents: [{ agent: 'claude', vendor: 'claude' }, { agent: 'codex', vendor: 'codex' }], planner: 'claude' } }),
    fs.realpathSync(repo),
  );
  expect(created.ok).toBe(true);
  await page.getByTestId('room-item').first().click();
  await expect(page.getByTestId('agent-claude')).toHaveAttribute('data-state', 'ready');
  await expect(page.getByTestId('agent-codex')).toHaveAttribute('data-state', 'not_installed');

  // A question: Claude reads the README (allowed, read-only) and answers.
  await page.getByTestId('composer-mode-ask').click();
  await page.getByTestId('composer-to').selectOption('claude');
  await page.getByTestId('composer-body').fill('What does this repo do?\nAnd where would login go?');
  await page.getByTestId('composer-body').press('Enter');
  const claude = page.locator('[data-testid="message-group"][data-from="claude"]');
  await expect(claude).toContainText('Login would fit best', { timeout: 30_000 });
  await expect(page.getByTestId('timeline').getByTestId('event-decision').first()).toContainText('claude read');
  // The owner's line break is kept.
  expect(await page.locator('[data-testid="message-group"][data-from="owner"] [data-testid="message"] .whitespace-pre-wrap').first().innerText()).toBe('What does this repo do?\nAnd where would login go?');

  // A command: the card shows inline and in the panel; Claude waits, writing.
  await page.getByTestId('composer-body').fill('Can you check that it builds?');
  await page.getByTestId('composer-body').press('Enter');
  await expect(page.getByTestId('inline-card')).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId('cards').getByTestId('approval-card')).toContainText('npm run build');
  await expect(page.getByTestId('typing')).toContainText('run the build');
  await expect(page.getByTestId('room-item').first()).toHaveAttribute('data-status', 'waiting');
  await expect(page.getByTestId('room-status')).toHaveText('1 request is waiting for you');

  await page.mouse.move(0, 0);
  // Colors fade on a theme change; let them settle before each picture.
  await page.emulateMedia({ colorScheme: 'light' });
  await page.waitForTimeout(600);
  await page.screenshot({ path: path.join(shots, 'room-light.png') });
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.waitForTimeout(600);
  await page.screenshot({ path: path.join(shots, 'room-dark.png') });

  // Allow it from the chat; Claude reports back and the card is gone.
  await page.getByTestId('inline-card').getByTestId('card-allow').click();
  await expect(claude.last()).toContainText('The build finished cleanly', { timeout: 30_000 });
  await expect(page.getByTestId('approval-card')).toHaveCount(0);
  await expect(page.getByTestId('timeline').getByTestId('event-approval')).toContainText('You allowed npm run build');
  await expect(page.getByTestId('cost-claude')).toBeVisible();
  await page.screenshot({ path: path.join(shots, 'room-dark-after.png') });
  expect(pageErrors).toEqual([]);

  const exited = new Promise((r) => app.process().once('exit', r));
  await app.evaluate(({ app: a }) => a.quit());
  await exited;
  fs.rmSync(base, { recursive: true, force: true });
});

test('M6: the planner proposes a plan, the board shows it in steps, and the owner approves it', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ar-e2e-plan-'));
  const repo = path.join(base, 'todo-app');
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'README.md'), '# todo-app\n');
  fs.writeFileSync(path.join(repo, 'src', 'server.js'), 'export {};\n');
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo });
  git('init', '-q', '-b', 'main');
  git('add', '-A');
  git('-c', 'user.name=t', '-c', 'user.email=t@t.invalid', 'commit', '-q', '-m', 'start');
  const shots = path.join(appDir, 'test-results');

  const app = await electron.launch({ args: [appDir], cwd: appDir, env: launchEnv(path.join(base, 'data')) });
  const page = await app.firstWindow();
  const pageErrors: string[] = [];
  page.on('pageerror', (e) => pageErrors.push(e.message));
  await page.setViewportSize({ width: 1280, height: 800 });
  await expect(page.getByTestId('daemon-status')).toHaveText(/^Daemon /, { timeout: 30_000 });
  await page.evaluate(
    (r) => (window as unknown as { agentRooms: { request(m: string, p: unknown): Promise<unknown> } }).agentRooms.request('room.create', { repo: r, room: { name: 'Todo app', agents: [{ agent: 'claude', vendor: 'claude' }, { agent: 'codex', vendor: 'codex' }], planner: 'claude' } }),
    fs.realpathSync(repo),
  );
  await page.getByTestId('room-item').first().click();
  await page.getByTestId('tab-plan').click();
  await expect(page.getByTestId('plan-empty')).toBeVisible();

  await page.getByTestId('start-planning').click();
  await page.getByTestId('plan-goal').fill('Add login with email and password');
  await page.getByTestId('plan-goal-start').click();
  // The proposal opens the board: four tasks in two steps, waiting for the owner.
  await expect(page.getByTestId('plan-board')).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId('plan-status')).toHaveText('Waiting for you');
  await expect(page.getByTestId('plan-task')).toHaveCount(4);
  await expect(page.getByTestId('plan-step')).toHaveCount(2);
  await expect(page.getByTestId('room-item').first()).toHaveAttribute('data-status', 'waiting');
  await page.mouse.move(0, 0);
  await page.emulateMedia({ colorScheme: 'light' });
  await page.waitForTimeout(600);
  await page.screenshot({ path: path.join(shots, 'plan-light.png') });
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.waitForTimeout(600);
  await page.screenshot({ path: path.join(shots, 'plan-dark.png') });

  await page.getByTestId('plan-approve').click();
  await expect(page.getByTestId('plan-status')).toHaveText('Approved');
  await expect(page.getByTestId('plan-approved-note')).toBeVisible();
  await page.getByTestId('tab-chat').click();
  await expect(page.getByTestId('timeline').getByTestId('event-plan').last()).toContainText('You approved plan v1');
  expect(pageErrors).toEqual([]);

  const exited = new Promise((r) => app.process().once('exit', r));
  await app.evaluate(({ app: a }) => a.quit());
  await exited;
  fs.rmSync(base, { recursive: true, force: true });
});
