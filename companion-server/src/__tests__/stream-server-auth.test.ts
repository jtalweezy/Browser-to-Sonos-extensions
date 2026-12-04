/**
 * Spec for the live-stream listener.
 *
 * The companion server may keep listening on all interfaces so speakers can
 * fetch the MP3. It must not serve that audio at the fixed path /stream.mp3.
 * StreamServer generates an unguessable path token and exposes it through
 * getAuthorizedPath(). Only GET and HEAD of that exact path receive the
 * stream. The path is the capability: no cookie, header, or source check
 * substitutes for it, and presenting the token anywhere else does not.
 *
 * These tests fail while /stream.mp3 is still served to anonymous clients.
 */
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { spawn, type ChildProcess } from 'child_process';
import { randomBytes } from 'crypto';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { StreamServer } from '../stream-server';

const TOKEN_PATH = /^\/stream\/[A-Za-z0-9_-]{32,}\.mp3$/;
const MP3_SYNC = Buffer.from([0xff, 0xfb]);
const SILENCE_HEADER = Buffer.from([0xff, 0xfb, 0x90, 0x64]);

interface Collected {
  status: number | null;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
  done: boolean;
  error: Error | null;
  destroy: () => void;
}

interface StreamServerWithToken extends StreamServer {
  getAuthorizedPath?: () => string;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitUntil(pred: () => boolean, timeoutMs: number): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (pred()) return true;
    await delay(15);
  }
  return pred();
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = http.createServer();
    probe.listen(0, '127.0.0.1', () => {
      const addr = probe.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      probe.close(() => resolve(port));
    });
    probe.on('error', reject);
  });
}

function externalIPv4(): string | null {
  const ifaces = os.networkInterfaces();
  for (const name of Object.keys(ifaces)) {
    for (const config of ifaces[name] || []) {
      if (config.family === 'IPv4' && !config.internal) return config.address;
    }
  }
  return null;
}

function openRequest(
  host: string,
  port: number,
  method: 'GET' | 'HEAD' | 'POST',
  requestPath: string,
  headers?: http.OutgoingHttpHeaders
): Promise<Collected> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { hostname: host, port, path: requestPath, method, headers },
      (res) => {
        const chunks: Buffer[] = [];
        const collected: Collected = {
          status: res.statusCode ?? null,
          headers: res.headers,
          body: Buffer.alloc(0),
          done: false,
          error: null,
          destroy: () => {
            res.destroy();
            req.destroy();
          }
        };
        res.on('data', (chunk: Buffer) => {
          chunks.push(chunk);
          collected.body = Buffer.concat(chunks);
        });
        res.on('end', () => {
          collected.done = true;
          collected.body = Buffer.concat(chunks);
        });
        res.on('error', (err: Error) => {
          collected.error = err;
          collected.done = true;
        });
        resolve(collected);
      }
    );
    req.on('error', reject);
    req.end();
  });
}

function contentType(collected: Collected): string {
  const value = collected.headers['content-type'];
  return Array.isArray(value) ? value.join(',') : (value || '');
}

function audioEvidence(collected: Collected, marker: Buffer): string {
  return JSON.stringify({
    status: collected.status,
    contentType: contentType(collected),
    bytes: collected.body.length,
    silenceHeader: collected.body.includes(SILENCE_HEADER),
    mp3Sync: collected.body.includes(MP3_SYNC),
    liveChunk: collected.body.includes(marker),
    done: collected.done
  });
}

function rejectedWithoutAudio(collected: Collected, marker: Buffer): boolean {
  const status = collected.status;
  const closed = status === 401 || status === 403 || status === 404;
  return closed
    && !contentType(collected).includes('audio/mpeg')
    && !collected.body.includes(MP3_SYNC)
    && !collected.body.includes(SILENCE_HEADER)
    && !collected.body.includes(marker);
}

async function settleAnonymous(collected: Collected, marker: Buffer): Promise<void> {
  await waitUntil(() => collected.done || collected.body.length > 0, 1000);
  await waitUntil(() => collected.done || collected.body.includes(marker), 400);
}

function readAuthorizedPath(server: StreamServer): string {
  const withToken = server as StreamServerWithToken;
  expect(
    typeof withToken.getAuthorizedPath,
    'StreamServer must expose getAuthorizedPath() returning the speaker URL path'
  ).toBe('function');
  const authorized = withToken.getAuthorizedPath!();
  expect(authorized).toMatch(TOKEN_PATH);
  expect(authorized).not.toBe('/stream.mp3');
  return authorized;
}

function assertListeningOnAllInterfaces(port: number): void {
  if (process.platform !== 'linux' || !fs.existsSync('/proc/net/tcp')) return;
  const hexPort = port.toString(16).toUpperCase().padStart(4, '0');
  const lines = fs.readFileSync('/proc/net/tcp', 'utf8').split('\n');
  const listeners = lines.filter((line) => {
    const parts = line.trim().split(/\s+/);
    return parts[1]?.endsWith(':' + hexPort) && parts[3] === '0A';
  });
  expect(listeners.length, 'stream port is not listening').toBeGreaterThan(0);
  const localAddr = listeners[0].trim().split(/\s+/)[1].split(':')[0];
  expect(localAddr, 'stream socket must stay reachable by speakers on the LAN').toBe('00000000');
}

describe('StreamServer anonymous access', () => {
  let server: StreamServer | null = null;

  afterEach(async () => {
    if (server) {
      await server.stop();
      server = null;
    }
  });

  it('does not give /stream.mp3, or a later live chunk, to a client with no token', async () => {
    const port = await freePort();
    server = new StreamServer(port);
    await server.start();
    assertListeningOnAllInterfaces(port);

    const hosts: string[] = [];
    const external = externalIPv4();
    if (external) hosts.push(external);
    hosts.push('127.0.0.1');

    const marker = randomBytes(32);
    for (const host of hosts) {
      const collected = await openRequest(host, port, 'GET', '/stream.mp3');
      await waitUntil(() => collected.done || collected.body.length > 0, 1000);
      server.write(marker);
      await settleAnonymous(collected, marker);
      expect(
        rejectedWithoutAudio(collected, marker),
        host + ' ' + audioEvidence(collected, marker)
      ).toBe(true);
      collected.destroy();
    }
  });

  it('does not describe the fixed path as audio on HEAD', async () => {
    const port = await freePort();
    server = new StreamServer(port);
    await server.start();
    const external = externalIPv4();
    const host = external || '127.0.0.1';
    const collected = await openRequest(host, port, 'HEAD', '/stream.mp3');
    await waitUntil(() => collected.done, 1000);
    const marker = randomBytes(16);
    server.write(marker);
    await delay(100);
    expect(rejectedWithoutAudio(collected, marker), audioEvidence(collected, marker)).toBe(true);
    collected.destroy();
  });

  it('rejects the fixed path when the caller supplies a header or a query instead of the path token', async () => {
    const port = await freePort();
    server = new StreamServer(port);
    await server.start();
    const marker = randomBytes(32);
    const attempts = [
      '/stream.mp3?token=1',
      '/stream.mp3?access=speaker'
    ];
    for (const requestPath of attempts) {
      const collected = await openRequest('127.0.0.1', port, 'GET', requestPath);
      await waitUntil(() => collected.done || collected.body.length > 0, 1000);
      server.write(marker);
      await settleAnonymous(collected, marker);
      expect(rejectedWithoutAudio(collected, marker), requestPath + ' ' + audioEvidence(collected, marker)).toBe(true);
      collected.destroy();
    }

    const withHeaders = await openRequest('127.0.0.1', port, 'GET', '/stream.mp3', {
      Authorization: 'Bearer speaker',
      Cookie: 'stream=speaker'
    });
    await waitUntil(() => withHeaders.done || withHeaders.body.length > 0, 1000);
    server.write(marker);
    await settleAnonymous(withHeaders, marker);
    expect(rejectedWithoutAudio(withHeaders, marker), audioEvidence(withHeaders, marker)).toBe(true);
    withHeaders.destroy();
  });
});

describe('StreamServer speaker path', () => {
  const servers: StreamServer[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      const next = servers.pop();
      if (next) await next.stop();
    }
  });

  async function started(): Promise<{ server: StreamServer; port: number; authorized: string }> {
    const port = await freePort();
    const created = new StreamServer(port);
    servers.push(created);
    await created.start();
    return { server: created, port, authorized: readAuthorizedPath(created) };
  }

  it('issues a distinct unguessable path and serves the live stream only there', async () => {
    const first = await started();
    const second = await started();
    expect(first.authorized).not.toBe(second.authorized);
    expect(readAuthorizedPath(first.server)).toBe(first.authorized);

    const marker = randomBytes(32);
    const speaker = await openRequest('127.0.0.1', first.port, 'GET', first.authorized, {
      Range: 'bytes=0-'
    });
    await waitUntil(() => speaker.done || speaker.body.includes(MP3_SYNC), 1000);
    expect(speaker.body.includes(marker), 'live chunk was delivered before write()').toBe(false);
    first.server.write(marker);
    const gotLive = await waitUntil(() => speaker.body.includes(marker), 1000);
    expect(speaker.status).toBe(200);
    expect(contentType(speaker)).toContain('audio/mpeg');
    expect(speaker.body.includes(MP3_SYNC), audioEvidence(speaker, marker)).toBe(true);
    expect(gotLive, audioEvidence(speaker, marker)).toBe(true);

    const head = await openRequest('127.0.0.1', first.port, 'HEAD', first.authorized);
    await waitUntil(() => head.done, 1000);
    expect(head.status).toBe(200);
    expect(contentType(head)).toContain('audio/mpeg');
    expect(head.body.length).toBe(0);

    const token = first.authorized.slice('/stream/'.length, -'.mp3'.length);
    const chars = first.authorized.split('');
    const flipAt = '/stream/'.length;
    chars[flipAt] = chars[flipAt] === 'A' ? 'B' : 'A';
    const rejectedPaths = [
      chars.join(''),
      second.authorized
    ];

    for (const requestPath of rejectedPaths) {
      const collected = await openRequest('127.0.0.1', first.port, 'GET', requestPath);
      await waitUntil(() => collected.done || collected.body.length > 0, 1000);
      first.server.write(marker);
      await settleAnonymous(collected, marker);
      expect(rejectedWithoutAudio(collected, marker), audioEvidence(collected, marker)).toBe(true);
      collected.destroy();
    }

    const headerOnly = await openRequest('127.0.0.1', first.port, 'GET', '/stream.mp3', {
      Authorization: 'Bearer ' + token
    });
    await waitUntil(() => headerOnly.done || headerOnly.body.length > 0, 1000);
    first.server.write(marker);
    await settleAnonymous(headerOnly, marker);
    expect(rejectedWithoutAudio(headerOnly, marker), audioEvidence(headerOnly, marker)).toBe(true);
    headerOnly.destroy();
    speaker.destroy();
  });
});

interface ProductHandle {
  proc: ChildProcess;
  streamUrl: string;
  httpPort: number;
  apiPort: number;
  wsPort: number;
  host: string;
}

async function readHttp(host: string, port: number, method: string, requestPath: string, body?: string): Promise<Collected> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: host,
        port,
        path: requestPath,
        method,
        headers: body ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } : undefined
      },
      (res) => {
        const chunks: Buffer[] = [];
        const collected: Collected = {
          status: res.statusCode ?? null,
          headers: res.headers,
          body: Buffer.alloc(0),
          done: false,
          error: null,
          destroy: () => {
            res.destroy();
            req.destroy();
          }
        };
        res.on('data', (chunk: Buffer) => {
          chunks.push(chunk);
          collected.body = Buffer.concat(chunks);
        });
        res.on('end', () => {
          collected.done = true;
          collected.body = Buffer.concat(chunks);
          resolve(collected);
        });
        res.on('error', reject);
      }
    );
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

describe('companion server process', () => {
  let product: ProductHandle | null = null;

  afterAll(async () => {
    if (product && product.proc.exitCode === null && !product.proc.killed) {
      product.proc.kill('SIGTERM');
      await waitUntil(() => product?.proc.exitCode !== null, 2000);
      if (product.proc.exitCode === null) product.proc.kill('SIGKILL');
    }
    product = null;
  });

  async function boot(): Promise<ProductHandle> {
    if (product) return product;
    const httpPort = await freePort();
    const apiPort = await freePort();
    const wsPort = await freePort();
    const host = externalIPv4() || '127.0.0.1';
    const serverRoot = path.resolve(__dirname, '../..');
    let stdout = '';
    let stderr = '';
    const proc = spawn(process.execPath, ['-r', 'ts-node/register/transpile-only', 'src/index.ts'], {
      cwd: serverRoot,
      env: {
        ...process.env,
        HTTP_STREAM_PORT: String(httpPort),
        API_PORT: String(apiPort),
        WS_PORT: String(wsPort),
        STREAM_HOST: host
      },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    proc.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    proc.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });

    const ready = await waitUntil(
      () => stdout.includes('HTTP stream server on port')
        && stdout.includes('API server on port')
        && /Stream URL: \S+/.test(stdout),
      15000
    );
    if (!ready) {
      proc.kill('SIGKILL');
      throw new Error('companion server did not become ready\n' + stdout + '\n' + stderr);
    }
    const match = stdout.match(/Stream URL: (\S+)/);
    if (!match) {
      proc.kill('SIGKILL');
      throw new Error('missing stream URL log');
    }
    product = { proc, streamUrl: match[1], httpPort, apiPort, wsPort, host };
    return product;
  }

  it('does not serve /stream.mp3 from the process the product starts', async () => {
    const running = await boot();
    const marker = randomBytes(32);
    const collected = await openRequest(running.host, running.httpPort, 'GET', '/stream.mp3');
    await waitUntil(() => collected.done || collected.body.includes(SILENCE_HEADER) || collected.body.length > 0, 2000);
    expect(
      rejectedWithoutAudio(collected, marker),
      audioEvidence(collected, marker)
    ).toBe(true);
    collected.destroy();

    const head = await openRequest(running.host, running.httpPort, 'HEAD', '/stream.mp3');
    await waitUntil(() => head.done, 2000);
    expect(rejectedWithoutAudio(head, marker), audioEvidence(head, marker)).toBe(true);
    head.destroy();
  });

  it('advertises an unguessable speaker path that still plays', async () => {
    const running = await boot();
    const advertised = new URL(running.streamUrl);
    expect(advertised.pathname).toMatch(TOKEN_PATH);

    const speaker = await openRequest(
      advertised.hostname,
      Number(advertised.port),
      'GET',
      advertised.pathname + advertised.search
    );
    const playable = await waitUntil(
      () => speaker.status === 200 && contentType(speaker).includes('audio/mpeg') && speaker.body.includes(MP3_SYNC),
      2000
    );
    expect(playable, audioEvidence(speaker, randomBytes(8))).toBe(true);
    speaker.destroy();
  });

  it('does not publish a playable stream URL on the unauthenticated API', async () => {
    const running = await boot();
    const ws = new WebSocket('ws://' + running.host + ':' + running.wsPort);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('websocket did not stay open')), 5000);
      ws.once('open', () => {
        clearTimeout(timer);
        resolve();
      });
      ws.once('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });
    await delay(200);
    if (ws.readyState !== WebSocket.OPEN) {
      throw new Error('websocket closed before stream start');
    }

    const startBody = JSON.stringify({ deviceIds: ['10.255.255.1:1400'] });
    const start = await readHttp(running.host, running.apiPort, 'POST', '/api/stream/start', startBody);
    const status = await readHttp(running.host, running.apiPort, 'GET', '/api/stream/status');
    const logs = await readHttp(running.host, running.apiPort, 'GET', '/api/debug/logs');
    const health = await readHttp(running.host, running.apiPort, 'GET', '/api/health');
    ws.close();

    const blobs = [start, status, logs, health].map((res) => res.body.toString('utf8'));
    const leakedTargets = new Set<string>();
    for (const blob of blobs) {
      const urls = blob.match(/https?:\/\/[^\s"'\\]+/g) || [];
      for (const candidate of urls) leakedTargets.add(candidate);
      const paths = blob.match(/\/stream[A-Za-z0-9_./?=&%-]*/g) || [];
      for (const candidate of paths) {
        leakedTargets.add('http://' + running.host + ':' + running.httpPort + candidate);
      }
    }

    for (const target of leakedTargets) {
      let parsed: URL;
      try {
        parsed = new URL(target);
      } catch {
        continue;
      }
      const port = parsed.port ? Number(parsed.port) : running.httpPort;
      const fetched = await openRequest(parsed.hostname, port, 'GET', parsed.pathname + parsed.search);
      await waitUntil(() => fetched.done || fetched.body.includes(MP3_SYNC) || fetched.body.length > 200, 1500);
      const servesAudio = fetched.status === 200 && contentType(fetched).includes('audio/mpeg');
      const evidence = audioEvidence(fetched, randomBytes(16));
      expect(servesAudio, 'open API disclosed a playable stream ' + evidence).toBe(false);
      expect(fetched.body.includes(MP3_SYNC), 'open API disclosed a playable stream ' + evidence).toBe(false);
      fetched.destroy();
    }
    expect(blobs.join('\n').includes('/stream.mp3'), 'API publishes the fixed stream path').toBe(false);
  }, 30000);
});
