/**
 * The window's security settings, in one place so a test can pin them.
 *
 * The renderer shows agent-written text, so it is treated as untrusted:
 * no Node, a sandboxed and isolated preload that exposes only the typed API,
 * a strict content security policy, no navigation, no new windows, and every
 * IPC message checked to come from our own top-level page.
 */

/** The BrowserWindow webPreferences every window gets (preload path added by the caller). */
export const WEB_PREFERENCES = {
  contextIsolation: true,
  sandbox: true,
  nodeIntegration: false,
  nodeIntegrationInWorker: false,
  nodeIntegrationInSubFrames: false,
  webSecurity: true,
  allowRunningInsecureContent: false,
  experimentalFeatures: false,
  webviewTag: false,
  spellcheck: false,
  navigateOnDragDrop: false,
} as const;

/**
 * Content security policy for our pages. Scripts only from the app itself;
 * no inline script, no eval, no remote content of any kind. Styles allow
 * inline attributes (React style props). In development the Vite dev server
 * needs its own origin and websocket.
 */
export function contentSecurityPolicy(devServer?: string, options: { meta?: boolean } = {}): string {
  const dev = devServer ? new URL(devServer) : undefined;
  const self = dev ? `'self' ${dev.origin}` : "'self'";
  return [
    "default-src 'none'",
    `script-src ${self}`,
    `style-src ${self} 'unsafe-inline'`,
    `img-src ${self} data:`,
    `font-src ${self}`,
    `connect-src ${self}${dev ? ` ws://${dev.host}` : ''}`,
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    // Only honored in a header; Chromium ignores (and warns about) it in a meta tag.
    ...(options.meta ? [] : ["frame-ancestors 'none'"]),
    "frame-src 'none'",
    "worker-src 'none'",
  ].join('; ');
}

/**
 * Whether an IPC message comes from our own page: the top-level frame of one
 * of our windows, showing our renderer (the bundled file or, in development,
 * the dev server). Anything else (an iframe, a page navigated elsewhere) is
 * refused.
 */
export function isTrustedSender(frame: { url: string; isMainFrame: boolean }, renderer: { file?: string; devServer?: string }): boolean {
  if (!frame.isMainFrame) return false;
  let url: URL;
  try {
    url = new URL(frame.url);
  } catch {
    return false;
  }
  if (renderer.devServer) return url.origin === new URL(renderer.devServer).origin;
  if (!renderer.file) return false;
  return url.protocol === 'file:' && decodeURIComponent(url.pathname) === renderer.file;
}
