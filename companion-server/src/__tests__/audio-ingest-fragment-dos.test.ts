import { spawn, ChildProcessWithoutNullStreams } from 'child_process';
import * as fs from 'fs';
import * as http from 'http';
import * as net from 'net';
import * as path from 'path';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { WebSocket } from 'ws';

/**
 * The audio ingest socket must accept the extension with no credential, and
 * must close a client that streams one-byte frames with FIN clear before those
 * fragments can exhaust process memory. These tests fail until that limit exists.
 */

const companionRoot = path.resolve(__dirname, '../..');
const RSS_GROWTH_LIMIT_KB = 128 * 1024;
const FRAGMENT_FLOOD_COUNT = 1024 * 1024;
const AUDIO_CHUNK_BYTES = 64 * 1024;

let child: ChildProcessWithoutNullStreams | null = null;
let logs = '';
let wsPort = 0;
let httpPort = 0;
let apiPort = 0;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address === null || typeof address === 'string') {
        server.close();
        reject(new Error('Could not allocate a port'));
        return;
      }
      const port = address.port;
      server.close(() => resolve(port));
    });
  });
}

function waitForTcp(port: number, timeoutMs: number): Promise<void> {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const attempt = (): void => {
      const socket = net.connect({ host: '127.0.0.1', port });
      socket.once('connect', () => {
        socket.end();
        resolve();
      });
      socket.once('error', () => {
        socket.destroy();
        if (Date.now() - started > timeoutMs) {
          reject(new Error(`Timed out waiting for port ${port}.\n${logs}`));
          return;
        }
        setTimeout(attempt, 50);
      });
    };
    attempt();
  });
}

function readRssKb(pid: number): number {
  const status = fs.readFileSync(`/proc/${pid}/status`, 'utf8');
  const match = status.match(/^VmRSS:\s+(\d+)\s+kB/m);
  if (!match) {
    throw new Error(`VmRSS missing for pid ${pid}`);
  }
  return Number(match[1]);
}

function listenAddresses(port: number): string[] {
  const found: string[] = [];
  for (const file of ['/proc/net/tcp', '/proc/net/tcp6']) {
    const lines = fs.readFileSync(file, 'utf8').trim().split('\n').slice(1);
    for (const line of lines) {
      const parts = line.trim().split(/\s+/);
      const local = parts[1];
      const state = parts[3];
      if (!local || state !== '0A') continue;
      const splitAt = local.lastIndexOf(':');
      const addr = local.slice(0, splitAt);
      const portHex = local.slice(splitAt + 1);
      if (parseInt(portHex, 16) === port) {
        found.push(addr);
      }
    }
  }
  return found;
}

function isWildcard(addr: string): boolean {
  return /^0+$/.test(addr);
}

function httpGet(port: number, pathname: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: pathname }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => {
        resolve({
          status: res.statusCode || 0,
          body: Buffer.concat(chunks).toString('utf8')
        });
      });
    });
    req.on('error', reject);
  });
}

function openIngestSocket(port: number): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`, {
      perMessageDeflate: false,
      headers: {}
    });
    const timer = setTimeout(() => {
      ws.terminate();
      reject(new Error('WebSocket handshake timed out'));
    }, 5000);
    ws.once('open', () => {
      clearTimeout(timer);
      resolve(ws);
    });
    ws.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

interface FloodOutcome {
  sent: number;
  closeCode: number | null;
  rssGrowthKb: number;
  stillOpen: boolean;
}

async function floodTinyUnfinishedFrames(ws: WebSocket, pid: number): Promise<FloodOutcome> {
  const payload = Buffer.from([0x61]);
  const baselineKb = readRssKb(pid);
  let sent = 0;
  let closeCode: number | null = null;
  let peakGrowthKb = 0;

  ws.on('close', (code: number) => {
    closeCode = code;
  });

  while (sent < FRAGMENT_FLOOD_COUNT && closeCode === null && ws.readyState === WebSocket.OPEN) {
    while (
      ws.bufferedAmount > 64 * 1024 &&
      closeCode === null &&
      ws.readyState === WebSocket.OPEN
    ) {
      await delay(5);
    }
    if (closeCode !== null || ws.readyState !== WebSocket.OPEN) break;

    ws.send(payload, { binary: true, fin: false, compress: false });
    sent += 1;

    if (sent % 2000 === 0) {
      await delay(0);
      const growthKb = readRssKb(pid) - baselineKb;
      if (growthKb > peakGrowthKb) peakGrowthKb = growthKb;
      if (growthKb > RSS_GROWTH_LIMIT_KB) break;
    }
  }

  const drainStarted = Date.now();
  while (
    closeCode === null &&
    ws.readyState === WebSocket.OPEN &&
    ws.bufferedAmount > 0 &&
    Date.now() - drainStarted < 5000
  ) {
    await delay(20);
  }
  await delay(200);

  const finalGrowthKb = readRssKb(pid) - baselineKb;
  if (finalGrowthKb > peakGrowthKb) peakGrowthKb = finalGrowthKb;

  return {
    sent,
    closeCode,
    rssGrowthKb: peakGrowthKb,
    stillOpen: ws.readyState === WebSocket.OPEN && closeCode === null
  };
}

describe('audio ingest WebSocket fragment limits', () => {
  beforeAll(async () => {
    wsPort = await freePort();
    httpPort = await freePort();
    apiPort = await freePort();

    child = spawn(
      process.execPath,
      [path.join(companionRoot, 'node_modules/ts-node/dist/bin.js'), '--transpile-only', 'src/index.ts'],
      {
        cwd: companionRoot,
        detached: true,
        env: {
          ...process.env,
          WS_PORT: String(wsPort),
          HTTP_STREAM_PORT: String(httpPort),
          API_PORT: String(apiPort)
        }
      }
    ) as ChildProcessWithoutNullStreams;

    const append = (chunk: Buffer): void => {
      logs = (logs + chunk.toString('utf8')).slice(-8000);
    };
    child.stdout.on('data', append);
    child.stderr.on('data', append);
    child.on('exit', (code) => {
      logs += `\n[server exit ${code}]\n`;
    });

    await waitForTcp(wsPort, 15000);
    await waitForTcp(apiPort, 15000);
  }, 20000);

  afterAll(async () => {
    if (child && child.pid) {
      try {
        process.kill(-child.pid, 'SIGTERM');
      } catch {
        child.kill('SIGTERM');
      }
    }
    await delay(300);
  });

  it('accepts an unauthenticated client on the wildcard audio port', () => {
    expect(child).not.toBeNull();
    const addresses = listenAddresses(wsPort);
    expect(addresses.length).toBeGreaterThan(0);
    expect(addresses.some(isWildcard)).toBe(true);
  });

  it('keeps the companion process up after the audio socket is opened', async () => {
    const health = await httpGet(apiPort, '/api/health');
    expect(health.status).toBe(200);
    const body = JSON.parse(health.body) as { ok: boolean };
    expect(body.ok).toBe(true);

    const ws = await openIngestSocket(wsPort);
    expect(ws.readyState).toBe(WebSocket.OPEN);
    ws.close();
    await delay(100);
  });

  it(
    'closes a one-byte unfinished fragment flood before the process memory blows up',
    async () => {
      expect(child?.pid).toBeTruthy();
      const ws = await openIngestSocket(wsPort);
      await delay(100);
      const outcome = await floodTinyUnfinishedFrames(ws, child?.pid as number);
      ws.terminate();

      const health = await httpGet(apiPort, '/api/health');
      expect(health.status, logs).toBe(200);

      expect(outcome.stillOpen, JSON.stringify(outcome)).toBe(false);
      expect([1008, 1009], JSON.stringify(outcome)).toContain(outcome.closeCode);
      expect(outcome.rssGrowthKb, JSON.stringify(outcome)).toBeLessThan(RSS_GROWTH_LIMIT_KB);
    },
    30000
  );

  it(
    'still accepts one finished audio-sized binary message',
    async () => {
      const ws = await openIngestSocket(wsPort);
      let closeCode: number | null = null;
      ws.on('close', (code: number) => {
        closeCode = code;
      });

      const chunk = Buffer.alloc(AUDIO_CHUNK_BYTES, 0x61);
      ws.send(chunk, { binary: true, fin: true, compress: false });
      await delay(750);

      expect([1008, 1009]).not.toContain(closeCode);
      ws.terminate();
    },
    10000
  );
});
