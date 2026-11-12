/**
 * A small egress allowlist proxy for the package installer: HTTPS CONNECT to
 * an exact list of host:443 and nothing else (no plain HTTP, no other port,
 * no IP literal). The installer's sandbox can reach only this proxy's
 * loopback port (adapters/acp/seatbelt.ts, onlyLocalPort), so the registry is
 * the only place npm can talk to. One proxy per install, closed afterwards.
 *
 * This is the installer's own proxy. The general one for agents (each agent
 * only to its vendor's API) is Phase 1 work (docs/TODO.md).
 */

import * as http from 'node:http';
import * as net from 'node:net';

export interface EgressProxy {
  port: number;
  /** Connections refused, as host:port, for the install report. */
  refused: string[];
  close(): Promise<void>;
}

const HOST_PORT = /^([a-z0-9.-]{1,253}):(\d{1,5})$/;

export function startEgressProxy(allowedHosts: string[], options: { connect?: typeof net.connect } = {}): Promise<EgressProxy> {
  const allowed = new Set(allowedHosts.map((h) => h.toLowerCase()));
  const refused: string[] = [];
  const sockets = new Set<net.Socket>();
  const connect = options.connect ?? net.connect;
  const server = http.createServer((req, res) => {
    refused.push(`${req.method ?? '?'} ${String(req.url).slice(0, 200)}`);
    res.writeHead(405, { connection: 'close' }).end('only HTTPS CONNECT to the package registry\n');
  });
  server.on('connection', (s) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
  });
  server.on('connect', (req: http.IncomingMessage, client: net.Socket, head: Buffer) => {
    const target = String(req.url ?? '').toLowerCase();
    const m = HOST_PORT.exec(target);
    if (!m || m[2] !== '443' || !allowed.has(m[1]!) || net.isIP(m[1]!) !== 0) {
      refused.push(target.slice(0, 260));
      client.end('HTTP/1.1 403 Forbidden\r\nconnection: close\r\n\r\n');
      return;
    }
    const upstream = connect({ host: m[1]!, port: 443 });
    sockets.add(upstream);
    upstream.on('close', () => sockets.delete(upstream));
    upstream.once('connect', () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length > 0) upstream.write(head);
      upstream.pipe(client);
      client.pipe(upstream);
    });
    const drop = () => {
      upstream.destroy();
      client.destroy();
    };
    upstream.on('error', () => (client.writable ? client.end('HTTP/1.1 502 Bad Gateway\r\nconnection: close\r\n\r\n') : drop()));
    client.on('error', drop);
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address() as net.AddressInfo;
      resolve({
        port: address.port,
        refused,
        close: () =>
          new Promise<void>((done) => {
            for (const s of sockets) s.destroy();
            server.close(() => done());
          }),
      });
    });
  });
}
