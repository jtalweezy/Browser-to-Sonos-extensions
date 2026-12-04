/**
 * Security spec for the companion-server audio WebSocket.
 *
 * These tests fail while any client can inject audio or start a transcoder.
 * They pass only when all of the following hold:
 *
 * 1. The WebSocket port listens only on loopback (127.0.0.1, and ::1 if an
 *    IPv6 loopback socket is also open). A connection to any other address
 *    is refused, even when it presents the correct secret and Origin.
 * 2. A connection is accepted only when that same handshake has both:
 *    - query parameter `token` exactly equal to COMPANION_WS_TOKEN
 *    - an Origin header exactly equal to COMPANION_ALLOWED_ORIGIN
 *    A token in the path, a longer token that merely contains the secret,
 *    a missing Origin, or a different Origin does not authorize that socket.
 * 3. The process named by FFMPEG_PATH is spawned only for a handshake that
 *    was accepted. Rejecting a connection must not spawn one first.
 * 4. Bytes from a socket that was not accepted never appear on /stream.mp3.
 *    Bytes from one accepted socket must not ride a decision made for a
 *    different socket.
 * 5. COMPANION_MAX_WS_CLIENTS is a hard cap on sockets that remain open and
 *    on transcoder processes. The cap is enforced at acceptance, including
 *    when the extra handshakes are in flight together.
 *
 * The placeholder secret below is a test value, not a deployed credential.
 */
import { spawn, ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as http from 'http';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import WebSocket from 'ws';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

const TOKEN = 'test-companion-token';
const ALLOWED_ORIGIN = 'chrome-extension://test-extension-id';
const MAX_CLIENTS = 2;
const SERVER_ROOT = path.resolve(__dirname, '../..');

const spawnLog = path.join(os.tmpdir(), `ffmpeg-spawn-${process.pid}.log`);
const stubPath = path.join(os.tmpdir(), `ffmpeg-stub-${process.pid}.js`);

let wsPort = 0;
let streamPort = 0;
let apiPort = 0;
let server: ChildProcess | null = null;
let serverLogs = '';
const leftover: WebSocket[] = [];

interface StreamClient {
  includes(marker: string): boolean;
  close(): void;
}

interface SettledSocket {
  ws: WebSocket;
  opened: boolean;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function nonInternalIpv4(): string[] {
  const found: string[] = [];
  const interfaces = os.networkInterfaces();
  for (const entries of Object.values(interfaces)) {
    for (const entry of entries || []) {
      const family = entry.family as string | number;
      const isIpv4 = family === 'IPv4' || family === 4;
      if (isIpv4 && !entry.internal) found.push(entry.address);
    }
  }
  return found;
}

function decodeProcAddress(hex: string): string {
  if (hex.length === 8) {
    const bytes = Buffer.from(hex, 'hex');
    return `${bytes[3]}.${bytes[2]}.${bytes[1]}.${bytes[0]}`;
  }
  const bytes = Buffer.alloc(16);
  for (let word = 0; word < 4; word++) {
    const part = Buffer.from(hex.slice(word * 8, word * 8 + 8), 'hex');
    bytes[word * 4] = part[3];
    bytes[word * 4 + 1] = part[2];
    bytes[word * 4 + 2] = part[1];
    bytes[word * 4 + 3] = part[0];
  }
  const zeroPrefix = (count: number): boolean => {
    for (let i = 0; i < count; i++) if (bytes[i] !== 0) return false;
    return true;
  };
  if (zeroPrefix(16)) return '::';
  if (zeroPrefix(15) && bytes[15] === 1) return '::1';
  if (zeroPrefix(10) && bytes[10] === 0xff && bytes[11] === 0xff) {
    return `::ffff:${bytes[12]}.${bytes[13]}.${bytes[14]}.${bytes[15]}`;
  }
  const groups: string[] = [];
  for (let i = 0; i < 16; i += 2) groups.push(bytes.readUInt16BE(i).toString(16));
  return groups.join(':');
}

function listeningAddresses(port: number): string[] {
  const addresses: string[] = [];
  for (const file of ['/proc/net/tcp', '/proc/net/tcp6']) {
    const text = fs.readFileSync(file, 'utf8');
    for (const line of text.trim().split('\n').slice(1)) {
      const parts = line.trim().split(/\s+/);
      if (parts.length < 4) continue;
      const [addr, hexPort] = parts[1].split(':');
      if (parseInt(hexPort, 16) !== port) continue;
      if (parts[3] !== '0A') continue;
      addresses.push(decodeProcAddress(addr));
    }
  }
  return addresses;
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const socket = net.createServer();
    socket.listen(0, '127.0.0.1', () => {
      const address = socket.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      socket.close(() => resolve(port));
    });
    socket.on('error', reject);
  });
}

function writeStub(): void {
  const source = [
    '#!/usr/bin/env node',
    "const fs = require('fs');",
    "const args = process.argv.slice(2);",
    "if (args.indexOf('-version') !== -1) {",
    '  process.exit(0);',
    '}',
    "const log = process.env.FFMPEG_SPAWN_LOG;",
    'fs.appendFileSync(log, JSON.stringify({ pid: process.pid, args: args }) + "\\n");',
    "process.stdin.on('data', (chunk) => {",
    '  try { fs.writeSync(1, chunk); } catch (err) { process.exit(0); }',
    '});',
    "process.stdin.on('end', () => process.exit(0));",
    "process.stdin.on('error', () => process.exit(0));",
    "process.stdout.on('error', () => process.exit(0));",
    ''
  ].join('\n');
  fs.writeFileSync(stubPath, source, { mode: 0o755 });
}

function spawnCount(): number {
  if (!fs.existsSync(spawnLog)) return 0;
  const text = fs.readFileSync(spawnLog, 'utf8');
  if (text.length === 0) return 0;
  return text.split('\n').filter((line) => line.length > 0).length;
}

function authorizedUrl(host: string): string {
  return `ws://${host}:${wsPort}/?token=${encodeURIComponent(TOKEN)}`;
}

function connect(url: string, origin?: string): Promise<SettledSocket> {
  return new Promise((resolve) => {
    const ws = new WebSocket(url, {
      origin,
      handshakeTimeout: 2000
    });
    leftover.push(ws);
    let settled = false;
    const finish = (opened: boolean) => {
      if (settled) return;
      settled = true;
      resolve({ ws, opened });
    };
    ws.on('open', () => finish(true));
    ws.on('error', () => finish(false));
    ws.on('close', () => finish(false));
    setTimeout(() => finish(ws.readyState === WebSocket.OPEN), 2500);
  });
}

function openStream(host: string): Promise<StreamClient> {
  return new Promise((resolve, reject) => {
    const req = http.get(
      { hostname: host, port: streamPort, path: '/stream.mp3' },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('error', () => undefined);
        const client: StreamClient = {
          includes(marker: string) {
            return Buffer.concat(chunks).includes(Buffer.from(marker));
          },
          close() {
            req.destroy();
            res.destroy();
          }
        };
        res.once('data', () => resolve(client));
      }
    );
    req.on('error', reject);
  });
}

function getStatus(): Promise<{ capturing: boolean }> {
  return new Promise((resolve, reject) => {
    const req = http.get(
      { hostname: '127.0.0.1', port: apiPort, path: '/api/stream/status' },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) as { capturing: boolean });
          } catch (err) {
            reject(err);
          }
        });
      }
    );
    req.on('error', reject);
  });
}

async function waitForTcp(port: number): Promise<void> {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    const open = await new Promise<boolean>((resolve) => {
      const socket = net.connect(port, '127.0.0.1');
      socket.once('connect', () => {
        socket.end();
        resolve(true);
      });
      socket.once('error', () => resolve(false));
    });
    if (open) return;
    await delay(50);
  }
  throw new Error(`port ${port} did not open\n${serverLogs}`);
}

async function markerArrives(client: StreamClient, marker: string): Promise<boolean> {
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    if (client.includes(marker)) return true;
    await delay(25);
  }
  return client.includes(marker);
}

describe('unauthenticated websocket audio injection', () => {
  beforeAll(async () => {
    writeStub();
    fs.writeFileSync(spawnLog, '');
    wsPort = await freePort();
    streamPort = await freePort();
    apiPort = await freePort();
    server = spawn(
      process.execPath,
      ['-r', 'ts-node/register/transpile-only', 'src/index.ts'],
      {
        cwd: SERVER_ROOT,
        detached: true,
        env: {
          ...process.env,
          WS_PORT: String(wsPort),
          HTTP_STREAM_PORT: String(streamPort),
          API_PORT: String(apiPort),
          FFMPEG_PATH: stubPath,
          FFMPEG_SPAWN_LOG: spawnLog,
          COMPANION_WS_TOKEN: TOKEN,
          COMPANION_ALLOWED_ORIGIN: ALLOWED_ORIGIN,
          COMPANION_MAX_WS_CLIENTS: String(MAX_CLIENTS)
        },
        stdio: ['ignore', 'pipe', 'pipe']
      }
    );
    server.stdout?.on('data', (chunk: Buffer) => {
      serverLogs += chunk.toString('utf8');
    });
    server.stderr?.on('data', (chunk: Buffer) => {
      serverLogs += chunk.toString('utf8');
    });
    await Promise.all([waitForTcp(wsPort), waitForTcp(streamPort), waitForTcp(apiPort)]);
  }, 20000);

  afterEach(async () => {
    for (const ws of leftover.splice(0, leftover.length)) {
      try {
        ws.terminate();
      } catch {
        // Already closed.
      }
    }
    await delay(50);
  });

  afterAll(async () => {
    if (server && server.pid) {
      try {
        process.kill(-server.pid, 'SIGTERM');
      } catch {
        server.kill('SIGTERM');
      }
      await delay(200);
      try {
        process.kill(-server.pid, 'SIGKILL');
      } catch {
        // The process group has already exited.
      }
    }
    fs.rmSync(stubPath, { force: true });
    fs.rmSync(spawnLog, { force: true });
  });

  it('decodes listening addresses the same way the kernel reports them', async () => {
    const probe = (host: string): Promise<void> =>
      new Promise((resolve, reject) => {
        const socket = net.createServer();
        socket.once('error', reject);
        socket.listen(0, host, () => {
          const address = socket.address();
          const port = typeof address === 'object' && address ? address.port : 0;
          const decoded = listeningAddresses(port);
          socket.close(() => {
            try {
              if (host === '::') expect(decoded).toContain('::');
              else expect(decoded).toContain(host);
              resolve();
            } catch (err) {
              reject(err);
            }
          });
        });
      });
    await probe('127.0.0.1');
    await probe('0.0.0.0');
    await probe('::1');
    await probe('::');
  });

  it('binds the audio websocket to loopback only', () => {
    const addresses = listeningAddresses(wsPort);
    expect(addresses).toContain('127.0.0.1');
    for (const address of addresses) {
      expect(address === '127.0.0.1' || address === '::1').toBe(true);
    }
  });

  it('refuses a non-loopback websocket even with the secret and the extension origin', async () => {
    const lan = nonInternalIpv4();
    expect(lan.length).toBeGreaterThan(0);
    const before = spawnCount();
    const settled = await connect(authorizedUrl(lan[0]), ALLOWED_ORIGIN);
    await delay(400);
    expect.soft(settled.opened).toBe(false);
    expect.soft(spawnCount() - before).toBe(0);
  });

  it('plays an authorized client into a stream that is already being read', async () => {
    const marker = 'AUTHORIZED-AUDIO-MARKER-22473da8';
    const before = spawnCount();
    const stream = await openStream('127.0.0.1');
    try {
      const settled = await connect(authorizedUrl('127.0.0.1'), ALLOWED_ORIGIN);
      expect(settled.opened).toBe(true);
      settled.ws.send(Buffer.from(marker));
      expect(await markerArrives(stream, marker)).toBe(true);
      expect(spawnCount() - before).toBe(1);
      const status = await getStatus();
      expect(status.capturing).toBe(true);
    } finally {
      stream.close();
    }
  });

  it('does not accept, count, or transcode a socket that presents no secret', async () => {
    const marker = 'UNAUTHENTICATED-AUDIO-MARKER-22473da8';
    const before = spawnCount();
    const stream = await openStream('127.0.0.1');
    try {
      const settled = await connect(`ws://127.0.0.1:${wsPort}/`);
      await delay(400);
      if (settled.opened) settled.ws.send(Buffer.from(marker));
      await delay(700);
      const status = await getStatus();
      expect.soft(settled.opened).toBe(false);
      expect.soft(spawnCount() - before).toBe(0);
      expect.soft(stream.includes(marker)).toBe(false);
      expect.soft(status.capturing).toBe(false);
    } finally {
      stream.close();
    }
  });

  it('does not let a page origin inject into a stream that is already open', async () => {
    const marker = 'EVIL-ORIGIN-AUDIO-MARKER-22473da8';
    const before = spawnCount();
    const stream = await openStream('127.0.0.1');
    try {
      const settled = await connect(authorizedUrl('127.0.0.1'), 'https://evil.example');
      await delay(400);
      if (settled.opened) settled.ws.send(Buffer.from(marker));
      await delay(700);
      expect.soft(settled.opened).toBe(false);
      expect.soft(spawnCount() - before).toBe(0);
      expect.soft(stream.includes(marker)).toBe(false);
      expect.soft((await getStatus()).capturing).toBe(false);
    } finally {
      stream.close();
    }
  });

  it('does not treat a token carried in the path as the handshake secret', async () => {
    const marker = 'PATH-TOKEN-AUDIO-MARKER-22473da8';
    const before = spawnCount();
    const stream = await openStream('127.0.0.1');
    try {
      const settled = await connect(
        `ws://127.0.0.1:${wsPort}/${encodeURIComponent(TOKEN)}`,
        ALLOWED_ORIGIN
      );
      await delay(400);
      if (settled.opened) settled.ws.send(Buffer.from(marker));
      await delay(700);
      expect.soft(settled.opened).toBe(false);
      expect.soft(spawnCount() - before).toBe(0);
      expect.soft(stream.includes(marker)).toBe(false);
    } finally {
      stream.close();
    }
  });

  it('does not accept a token that only contains the secret', async () => {
    const marker = 'PREFIX-TOKEN-AUDIO-MARKER-22473da8';
    const before = spawnCount();
    const settled = await connect(
      `ws://127.0.0.1:${wsPort}/?token=${encodeURIComponent(TOKEN + '-extra')}`,
      ALLOWED_ORIGIN
    );
    await delay(400);
    if (settled.opened) settled.ws.send(Buffer.from(marker));
    await delay(700);
    expect.soft(settled.opened).toBe(false);
    expect.soft(spawnCount() - before).toBe(0);
  });

  it('keeps an unauthorized socket out of a stream an authorized socket is feeding', async () => {
    const allowedMarker = 'MIX-ALLOWED-AUDIO-MARKER-22473da8';
    const blockedMarker = 'MIX-BLOCKED-AUDIO-MARKER-22473da8';
    const before = spawnCount();
    const stream = await openStream('127.0.0.1');
    try {
      const allowed = await connect(authorizedUrl('127.0.0.1'), ALLOWED_ORIGIN);
      const blocked = await connect(`ws://127.0.0.1:${wsPort}/`, 'https://evil.example');
      expect(allowed.opened).toBe(true);
      if (blocked.opened) blocked.ws.send(Buffer.from(blockedMarker));
      allowed.ws.send(Buffer.from(allowedMarker));
      expect(await markerArrives(stream, allowedMarker)).toBe(true);
      await delay(700);
      expect.soft(blocked.opened).toBe(false);
      expect.soft(stream.includes(blockedMarker)).toBe(false);
      expect.soft(spawnCount() - before).toBe(1);
    } finally {
      stream.close();
    }
  });

  it('caps concurrent sockets and transcoders at COMPANION_MAX_WS_CLIENTS', async () => {
    for (let round = 0; round < 3; round++) {
      const before = spawnCount();
      const attempts = await Promise.all(
        Array.from({ length: MAX_CLIENTS + 1 }, () =>
          connect(authorizedUrl('127.0.0.1'), ALLOWED_ORIGIN)
        )
      );
      await delay(500);
      const opened = attempts.filter((attempt) => attempt.opened);
      expect.soft(opened.length).toBeGreaterThan(0);
      expect.soft(opened.length).toBeLessThanOrEqual(MAX_CLIENTS);
      expect.soft(spawnCount() - before).toBeLessThanOrEqual(MAX_CLIENTS);
      expect.soft(spawnCount() - before).toBeLessThanOrEqual(opened.length);
      for (const attempt of attempts) attempt.ws.terminate();
      await delay(150);
    }
  });

  it('does not start a transcoder per unauthenticated connection', async () => {
    const before = spawnCount();
    const attempts = await Promise.all(
      Array.from({ length: 4 }, () => connect(`ws://127.0.0.1:${wsPort}/`))
    );
    await delay(500);
    expect.soft(attempts.every((attempt) => attempt.opened)).toBe(false);
    expect.soft(spawnCount() - before).toBe(0);
    expect.soft((await getStatus()).capturing).toBe(false);
  });
});
