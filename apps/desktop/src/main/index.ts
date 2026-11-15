/**
 * Agent Rooms, main process.
 *
 * - One instance. The daemon runs in a utilityProcess and keeps rooms going
 *   while no window is open (the app stays in the menu bar). Quit asks the
 *   daemon for its ordered stop first.
 * - Windows: the settings in ./security.ts, the typed API through the
 *   preload, no navigation, no new windows, no permissions (camera, mic,
 *   notifications, ...) unless added on purpose later.
 * - IPC: one invoke channel for requests (sender checked on every message)
 *   and one channel for the stream.
 */

import { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, session, Tray, type IpcMainInvokeEvent } from 'electron';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DaemonHost } from './daemon-host.js';
import { findSystemNode, MIN_NODE_MAJOR } from './node.js';
import { contentSecurityPolicy, isTrustedSender, WEB_PREFERENCES } from './security.js';
import { rebuildPage, stagedMismatch } from './stamp.js';

// Started from a shell where it is set (VS Code sets it), Electron would run as Node; children must not inherit it.
delete process.env.ELECTRON_RUN_AS_NODE;

const here = path.dirname(fileURLToPath(import.meta.url));
const devServer = process.env.ELECTRON_RENDERER_URL;
const rendererFile = path.join(here, '../renderer/index.html');
const log = (line: string) => process.stdout.write(`[main] ${line}\n`);

// One app per data folder: a separate AR_DATA_DIR (a second profile, the end-to-end tests) gets its own
// Electron profile, so its own single-instance lock, beside the app running on the default folder.
if (process.env.AR_DATA_DIR && path.resolve(process.env.AR_DATA_DIR) !== path.join(os.homedir(), '.agent-rooms')) {
  app.setPath('userData', path.join(path.resolve(process.env.AR_DATA_DIR), 'electron'));
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  void main();
}

function daemonDir(): string {
  return app.isPackaged ? path.join(process.resourcesPath, 'daemon') : path.join(app.getAppPath(), '.daemon');
}
function daemonEntry(): string {
  return path.join(daemonDir(), 'dist', 'service', 'host-main.js');
}

/** Why the daemon cannot start with this app (missing, or built from other code), or undefined. */
function daemonProblem(): string | undefined {
  if (!fs.existsSync(daemonEntry())) return 'The background service has not been built for this app yet.';
  return stagedMismatch(daemonDir());
}

/** The daemon and this window come from different builds: say so, start nothing, let the owner quit. */
async function rebuildNeeded(reason: string): Promise<void> {
  await app.whenReady();
  log(`not starting: ${reason}`);
  session.defaultSession.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
  const win = new BrowserWindow({ width: 640, height: 420, title: 'Agent Rooms: rebuild needed', webPreferences: { ...WEB_PREFERENCES } });
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  void win.loadURL(rebuildPage(reason));
  app.on('window-all-closed', () => app.quit());
}

function daemonEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && k !== 'ELECTRON_RUN_AS_NODE') env[k] = v;
  // Stage A (self-alpha): development build (subscription flags on). M10 adds the beta build kind.
  env.AR_BUILD = process.env.AR_BUILD ?? 'development';
  env.AR_DATA_DIR = process.env.AR_DATA_DIR ?? path.join(os.homedir(), '.agent-rooms');
  // Helper processes (board shim, hook client, npm) need a real Node; without one, agents refuse to start.
  const node = process.env.AR_NODE_BIN ?? findSystemNode(process.env.PATH);
  if (node) env.AR_NODE_BIN = node;
  else log(`no Node ${MIN_NODE_MAJOR} or newer found; agents cannot start until one is installed`);
  return env;
}

async function main(): Promise<void> {
  const problem = daemonProblem();
  if (problem) return rebuildNeeded(problem);
  await app.whenReady();
  const daemon = new DaemonHost({ entry: daemonEntry(), env: daemonEnv(), log });
  daemon.start().then(
    (status) => log(`daemon ready: ${JSON.stringify(status)}`),
    (err: Error) => log(`daemon failed: ${err.message}`),
  );

  // No page may ask for device permissions.
  session.defaultSession.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
  session.defaultSession.setPermissionCheckHandler(() => false);
  // The CSP as a header for the dev server; the built page carries it in a meta tag (electron.vite.config.ts).
  if (devServer) {
    session.defaultSession.webRequest.onHeadersReceived((details, callback) =>
      callback({ responseHeaders: { ...details.responseHeaders, 'Content-Security-Policy': [contentSecurityPolicy(devServer)] } }),
    );
  }

  const trusted = (e: IpcMainInvokeEvent) =>
    e.senderFrame !== null && isTrustedSender({ url: e.senderFrame.url, isMainFrame: e.senderFrame === e.sender.mainFrame }, { file: rendererFile, ...(devServer ? { devServer } : {}) });
  ipcMain.handle('api:request', async (e, method: unknown, params: unknown) => {
    if (!trusted(e)) throw new Error('refused: not our page');
    if (typeof method !== 'string' || method.length > 64) throw new Error('refused: bad method');
    return daemon.request(method, params ?? {});
  });
  // The system folder picker for a new room. The page passes nothing; the daemon still checks the folder it gets.
  ipcMain.handle('dialog:pick-folder', async (e) => {
    if (!trusted(e)) throw new Error('refused: not our page');
    const win = BrowserWindow.fromWebContents(e.sender);
    const options = { title: 'Choose a git repository', buttonLabel: 'Choose', properties: ['openDirectory', 'createDirectory'] as Array<'openDirectory' | 'createDirectory'> };
    const r = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
    return r.canceled ? undefined : r.filePaths[0];
  });
  daemon.onStream((m) => {
    for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed()) w.webContents.send('api:stream', m);
  });

  const open = () => {
    const existing = BrowserWindow.getAllWindows()[0];
    if (existing) {
      existing.show();
      existing.focus();
      return;
    }
    createWindow();
  };
  app.on('second-instance', open);
  app.on('activate', open);
  // Rooms keep running with every window closed; the menu bar item reopens or quits.
  app.on('window-all-closed', () => undefined);

  const tray = new Tray(emptyIcon());
  tray.setTitle('AR');
  tray.setToolTip('Agent Rooms');
  tray.setContextMenu(Menu.buildFromTemplate([{ label: 'Open Agent Rooms', click: open }, { type: 'separator' }, { label: 'Quit Agent Rooms', role: 'quit' }]));

  let stopped = false;
  app.on('before-quit', (e) => {
    if (stopped) return;
    e.preventDefault();
    log('quitting: stopping the daemon');
    void daemon.stop().then(() => {
      stopped = true;
      app.quit();
    });
  });

  createWindow();
}

function emptyIcon() {
  // The title ("AR") is the menu bar item for now; a real icon comes with packaging (M10).
  return nativeImage.createEmpty();
}

function createWindow(): BrowserWindow {
  const win = new BrowserWindow({
    width: 1200,
    height: 800,
    title: 'Agent Rooms',
    show: false,
    webPreferences: { ...WEB_PREFERENCES, preload: path.join(here, '../preload/index.cjs') },
  });
  win.once('ready-to-show', () => win.show());
  // No navigation away from our page, and no new windows (vendor install links come with onboarding, M4, as an allowlist).
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-attach-webview', (e) => e.preventDefault());
  if (devServer) void win.loadURL(devServer);
  else void win.loadFile(rendererFile);
  return win;
}
