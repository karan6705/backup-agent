/** The window's security settings, the CSP, the IPC sender check and the preload surface (M3). */
import { describe, expect, it, vi } from 'vitest';
import { contentSecurityPolicy, isTrustedSender, WEB_PREFERENCES } from '../main/security';
import { createBridge } from '../preload/api';

describe('window security settings', () => {
  it('isolate the page from Node and from the preload, sandboxed, with no webviews or insecure content', () => {
    expect(WEB_PREFERENCES).toMatchObject({
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      nodeIntegrationInWorker: false,
      nodeIntegrationInSubFrames: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: false,
    });
  });

  it('allow scripts only from the app: no inline script, no eval, no remote origin, no frames or workers', () => {
    const csp = contentSecurityPolicy();
    expect(csp).toContain("default-src 'none'");
    expect(csp).toMatch(/script-src 'self'(;|$)/);
    expect(csp).not.toContain('unsafe-eval');
    expect(csp).not.toMatch(/script-src[^;]*unsafe-inline/);
    expect(csp).not.toMatch(/https?:/);
    for (const d of ["object-src 'none'", "frame-src 'none'", "worker-src 'none'", "base-uri 'none'", "form-action 'none'"]) expect(csp).toContain(d);
    // Development adds only the dev server's own origin and its websocket.
    expect(contentSecurityPolicy('http://localhost:5173')).toContain('connect-src \'self\' http://localhost:5173 ws://localhost:5173');
  });
});

describe('IPC sender check', () => {
  const file = '/Applications/Agent Rooms.app/Contents/Resources/app/out/renderer/index.html';
  it('accepts only our page, in the top-level frame', () => {
    expect(isTrustedSender({ url: `file://${encodeURI(file)}`, isMainFrame: true }, { file })).toBe(true);
    expect(isTrustedSender({ url: `file://${encodeURI(file)}`, isMainFrame: false }, { file })).toBe(false);
    expect(isTrustedSender({ url: 'file:///tmp/evil.html', isMainFrame: true }, { file })).toBe(false);
    expect(isTrustedSender({ url: 'https://example.com/', isMainFrame: true }, { file })).toBe(false);
    expect(isTrustedSender({ url: 'not a url', isMainFrame: true }, { file })).toBe(false);
    expect(isTrustedSender({ url: 'http://localhost:5173/', isMainFrame: true }, { devServer: 'http://localhost:5173' })).toBe(true);
    expect(isTrustedSender({ url: 'http://localhost:5174/', isMainFrame: true }, { devServer: 'http://localhost:5173' })).toBe(false);
  });
});

describe('the preload bridge', () => {
  const ipc = () => ({ invoke: vi.fn(async () => ({ ok: true })), on: vi.fn(), removeListener: vi.fn() });

  it('exposes exactly request, onStream and pickFolder, frozen, on fixed channels', async () => {
    const i = ipc();
    const bridge = createBridge(i);
    expect(Object.keys(bridge).sort()).toEqual(['onStream', 'pickFolder', 'request']);
    expect(Object.isFrozen(bridge)).toBe(true);
    await bridge.request('status');
    expect(i.invoke).toHaveBeenCalledWith('api:request', 'status', {});
    await expect(bridge.request(42 as unknown as string)).rejects.toThrow('method must be a string');
  });

  it('the folder picker takes no arguments and returns only a string or nothing', async () => {
    const i = { ...ipc(), invoke: vi.fn(async () => '/Users/me/code/todo') };
    const bridge = createBridge(i);
    await expect((bridge.pickFolder as (...a: unknown[]) => Promise<unknown>)('/etc', { title: 'x' })).resolves.toBe('/Users/me/code/todo');
    expect(i.invoke).toHaveBeenCalledWith('dialog:pick-folder');
    i.invoke.mockResolvedValueOnce({ path: '/x' } as never);
    await expect(bridge.pickFolder()).resolves.toBeUndefined();
  });

  it('hands listeners the message only, never the IPC event, and unsubscribes', () => {
    const i = ipc();
    const seen: unknown[] = [];
    const off = createBridge(i).onStream((m) => seen.push(m));
    const [channel, wrapped] = i.on.mock.calls[0] as unknown as [string, (e: unknown, m: unknown) => void];
    expect(channel).toBe('api:stream');
    wrapped({ sender: 'secret details' }, { v: 1, stream: 'notice' });
    expect(seen).toEqual([{ v: 1, stream: 'notice' }]);
    off();
    expect(i.removeListener).toHaveBeenCalledWith('api:stream', wrapped);
  });
});

describe('the Node for helper processes (Stage A)', () => {
  it('takes the first Node 22+ on PATH, then the usual folders; never an older one', async () => {
    const { findSystemNode } = await import('../main/node');
    const nodes: Record<string, string> = { '/old/node': 'v20.11.0', '/opt/homebrew/bin/node': 'v24.2.0', '/usr/local/bin/node': 'v22.1.0' };
    const probe = { exists: (f: string) => f in nodes, version: (f: string) => nodes[f] };
    expect(findSystemNode('/old:/usr/bin', probe)).toBe('/opt/homebrew/bin/node');
    expect(findSystemNode('relative:/old', probe)).toBe('/opt/homebrew/bin/node');
    expect(findSystemNode(undefined, { exists: () => false, version: () => undefined })).toBeUndefined();
    expect(findSystemNode('/x', { exists: () => true, version: () => 'not node' })).toBeUndefined();
  });
});
