/** The installer's egress allowlist proxy: CONNECT to an allowed host:443 only. No network: the upstream is a local server. */
import { afterEach, describe, expect, it } from 'vitest';
import * as http from 'node:http';
import * as net from 'node:net';
import { startEgressProxy, type EgressProxy } from '../installs/egress-proxy.js';

const open: Array<{ close(): unknown }> = [];
afterEach(async () => {
  for (const o of open.splice(0)) await o.close();
});

/** A local "registry" the proxy's connect is pointed at, whatever host it was asked for. */
async function upstream() {
  const server = net.createServer((s) => s.end('hello from upstream'));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  open.push({ close: () => new Promise((r) => server.close(r)) });
  const port = (server.address() as net.AddressInfo).port;
  const asked: string[] = [];
  const connect = ((o: { host: string; port: number }) => {
    asked.push(`${o.host}:${o.port}`);
    return net.connect({ host: '127.0.0.1', port });
  }) as unknown as typeof net.connect;
  return { connect, asked };
}

function connectVia(proxy: EgressProxy, target: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port: proxy.port, method: 'CONNECT', path: target });
    req.on('connect', (res, socket) => {
      let body = '';
      socket.on('data', (d) => (body += d));
      socket.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on('response', (res) => resolve({ status: res.statusCode ?? 0, body: '' }));
    req.on('error', () => resolve({ status: -1, body: '' }));
    req.end();
  });
}

describe('the egress allowlist proxy', () => {
  it('tunnels to an allowed host on 443 and refuses every other host, port, IP literal and plain HTTP request', async () => {
    const up = await upstream();
    const proxy = await startEgressProxy(['registry.npmjs.org'], { connect: up.connect });
    open.push(proxy);
    expect(await connectVia(proxy, 'registry.npmjs.org:443')).toEqual({ status: 200, body: 'hello from upstream' });
    expect(await connectVia(proxy, 'REGISTRY.npmjs.org:443')).toMatchObject({ status: 200 });
    for (const target of ['evil.example:443', 'registry.npmjs.org:80', 'registry.npmjs.org.evil.example:443', '104.16.0.1:443', '[::1]:443', 'registry.npmjs.org']) {
      expect((await connectVia(proxy, target)).status, target).not.toBe(200);
    }
    expect(up.asked).toEqual(['registry.npmjs.org:443', 'registry.npmjs.org:443']);
    const plain = await new Promise<number>((resolve) => http.get({ host: '127.0.0.1', port: proxy.port, path: 'http://registry.npmjs.org/left-pad' }, (r) => resolve(r.statusCode ?? 0)));
    expect(plain).toBe(405);
    expect(proxy.refused).toEqual(expect.arrayContaining(['evil.example:443', 'registry.npmjs.org:80', 'GET http://registry.npmjs.org/left-pad']));
  });
});
