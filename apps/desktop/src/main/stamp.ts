/**
 * Same build or not: the app (main process and page) and the staged daemon
 * each carry the stamp of the code they were built from
 * (scripts/build-stamp.mjs). A mismatch means one was rebuilt without the
 * other; the app then shows "rebuild needed" instead of running them
 * together.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';

declare const __AR_STAMP__: string;

/** This app's own build stamp, baked in by electron.vite.config.ts. */
export const APP_STAMP: string = typeof __AR_STAMP__ === 'string' ? __AR_STAMP__ : 'unknown';

export const REBUILD_COMMAND = 'pnpm --filter @agent-rooms/desktop app';

/** Why the staged daemon in `daemonDir` cannot run with this app, or undefined when it can. */
export function stagedMismatch(daemonDir: string, appStamp: string = APP_STAMP): string | undefined {
  let staged: unknown;
  try {
    staged = JSON.parse(fs.readFileSync(path.join(daemonDir, 'STAGED.json'), 'utf8'));
  } catch {
    return 'The background service has not been built for this app yet.';
  }
  const stamp = (staged as { stamp?: unknown }).stamp;
  if (typeof stamp !== 'string') return 'The background service was built by an older version of the build script.';
  if (stamp !== appStamp) return `The window was built from ${appStamp} but the background service from ${stamp}.`;
  return undefined;
}

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** A static page (no script) that says what to do. */
export function rebuildPage(reason: string): string {
  const html = `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><title>Rebuild needed</title>
<style>body{font:14px -apple-system,system-ui,sans-serif;margin:0;display:flex;align-items:center;justify-content:center;height:100vh;background:#fafafa;color:#222}
@media (prefers-color-scheme:dark){body{background:#18181b;color:#e4e4e7}code{background:#27272a!important}}
main{max-width:34rem;padding:2rem}h1{font-size:18px;margin:0 0 .75rem}p{line-height:1.5;margin:.5rem 0}code{display:block;background:#eee;padding:.6rem .8rem;border-radius:6px;margin:.75rem 0;font:13px ui-monospace,monospace;user-select:all}</style></head>
<body><main data-testid="rebuild-needed"><h1>Rebuild needed</h1><p>${escapeHtml(reason)}</p><p>Running the two together could show your rooms wrongly, so Agent Rooms did not start them. Your rooms and their history are safe.</p><p>Quit Agent Rooms, then build and start everything with:</p><code>${escapeHtml(REBUILD_COMMAND)}</code></main></body></html>`;
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}
