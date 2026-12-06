import { spawn, ChildProcess } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it } from 'vitest';

// ws 8.23.0 defaults maxPendingAutoPongs to 60. Sixty 125-byte pongs are under
// 16 KiB. 256 KiB still rejects the unbounded writable queue in ws 8.19.0.
const MAX_QUEUED_PONG_BYTES = 256 * 1024;
const PING_PAYLOAD_BYTES = 125;

interface ObserveReport {
  type: 'ws-observe';
  hooked: boolean;
  maxBuffered: number;
  pongCalls: number;
}

describe('companion WebSocket autoPong bound', () => {
  let server: ChildProcess | undefined;

  afterEach(() => {
    stopServer(server);
    server = undefined;
  });

  it('bounds pongs queued for a peer that sends pings and does not read', async () => {
    const ports = {
      ws: unusedPort(),
      http: unusedPort(),
      api: unusedPort()
    };
    server = startCompanion(ports);
    await waitForLog(server, 'WebSocket server on port');

    const host = routableHost();
    const handshake = await openUnauthenticatedSocket(host, ports.ws);
    let peak = 0;
    let pongCalls = 0;

    if (handshake.socket) {
      const flooded = await floodPings(server, handshake.socket);
      peak = flooded.maxBuffered;
      pongCalls = flooded.pongCalls;
      handshake.socket.destroy();
    }

    const report = await requestReport(server);
    peak = Math.max(peak, report.maxBuffered);
    pongCalls = Math.max(pongCalls, report.pongCalls);

    expect(report.hooked).toBe(true);
    expect(server.exitCode).toBeNull();
    expect(
      peak,
      `queued ${peak} pong bytes after ${pongCalls} pongs from ${host}`
    ).toBeLessThan(MAX_QUEUED_PONG_BYTES);
  }, 30000);
});

function startCompanion(ports: { ws: number; http: number; api: number }): ChildProcess {
  const root = path.resolve(__dirname, '..', '..');
  const preload = path.join(root, 'src', '__tests__', 'observe-ws-buffer.cjs');
  return spawn(
    process.execPath,
    ['-r', preload, '-r', 'ts-node/register/transpile-only', 'src/index.ts'],
    {
      cwd: root,
      detached: true,
      env: {
        ...process.env,
        WS_PORT: String(ports.ws),
        HTTP_STREAM_PORT: String(ports.http),
        API_PORT: String(ports.api)
      },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc']
    }
  );
}

function stopServer(server: ChildProcess | undefined): void {
  if (!server || !server.pid || server.exitCode !== null) return;
  try {
    process.kill(-server.pid, 'SIGTERM');
  } catch {
    server.kill('SIGTERM');
  }
}

function unusedPort(): number {
  return 20000 + Math.floor(Math.random() * 20000);
}

function routableHost(): string {
  const interfaces = os.networkInterfaces();
  for (const name of Object.keys(interfaces)) {
    const entries = interfaces[name];
    if (!entries) continue;
    for (const entry of entries) {
      if (entry.family === 'IPv4' && !entry.internal) return entry.address;
    }
  }
  return '127.0.0.1';
}

function waitForLog(server: ChildProcess, text: string): Promise<void> {
  return new Promise((resolve, reject) => {
    let output = '';
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`companion server did not start: ${output}`));
    }, 15000);
    const onData = (chunk: Buffer) => {
      output += chunk.toString();
      if (output.includes(text)) {
        cleanup();
        resolve();
      }
    };
    const onExit = (code: number | null) => {
      cleanup();
      reject(new Error(`companion server exited ${code}: ${output}`));
    };
    const cleanup = () => {
      clearTimeout(timer);
      server.stdout?.off('data', onData);
      server.stderr?.off('data', onData);
      server.off('exit', onExit);
    };
    server.stdout?.on('data', onData);
    server.stderr?.on('data', onData);
    server.once('exit', onExit);
  });
}

function openUnauthenticatedSocket(
  host: string,
  port: number
): Promise<{ socket: net.Socket | null; status: number }> {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    const fail = () => {
      socket.destroy();
      resolve({ socket: null, status: 0 });
    };
    socket.setTimeout(5000, fail);
    socket.once('error', fail);
    socket.once('connect', () => {
      const key = crypto.randomBytes(16).toString('base64');
      socket.write(
        'GET / HTTP/1.1\r\n' +
          `Host: ${host}:${port}\r\n` +
          'Upgrade: websocket\r\n' +
          'Connection: Upgrade\r\n' +
          `Sec-WebSocket-Key: ${key}\r\n` +
          'Sec-WebSocket-Version: 13\r\n' +
          '\r\n'
      );
    });
    let buffered = Buffer.alloc(0);
    socket.on('data', (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk]);
      const end = buffered.indexOf('\r\n\r\n');
      if (end === -1) return;
      const header = buffered.slice(0, end).toString('utf8');
      const match = header.match(/^HTTP\/1\.1 (\d+)/);
      const status = match ? Number(match[1]) : 0;
      socket.removeAllListeners('data');
      socket.pause();
      socket.setTimeout(0);
      if (status !== 101) {
        socket.destroy();
        resolve({ socket: null, status });
        return;
      }
      resolve({ socket, status });
    });
  });
}

async function floodPings(
  server: ChildProcess,
  socket: net.Socket
): Promise<{ maxBuffered: number; pongCalls: number }> {
  const frame = maskedPing(Buffer.alloc(PING_PAYLOAD_BYTES, 0x41));
  const count = pingCountToExceedKernelBuffers();
  let peak = 0;
  let pongCalls = 0;
  socket.on('error', () => {
    // The fixed server terminates the socket once the pong cap is hit.
  });

  for (let i = 0; i < count; i++) {
    if (socket.destroyed) break;
    socket.write(frame);
    if (i % 5000 === 0) {
      await delay(20);
      const report = await requestReport(server);
      peak = Math.max(peak, report.maxBuffered);
      pongCalls = report.pongCalls;
      if (peak >= MAX_QUEUED_PONG_BYTES) break;
    }
  }

  await delay(100);
  const finalReport = await requestReport(server);
  return {
    maxBuffered: Math.max(peak, finalReport.maxBuffered),
    pongCalls: Math.max(pongCalls, finalReport.pongCalls)
  };
}

function pingCountToExceedKernelBuffers(): number {
  let bytes = 8 * 1024 * 1024;
  try {
    const rmem = Number(fs.readFileSync('/proc/sys/net/core/rmem_max', 'utf8'));
    const wmem = Number(fs.readFileSync('/proc/sys/net/core/wmem_max', 'utf8'));
    if (rmem > 0 && wmem > 0) bytes = rmem + wmem + 1024 * 1024;
  } catch {
    // Non-Linux hosts keep the default, which is larger than a small cap.
  }
  const capped = Math.min(bytes, 64 * 1024 * 1024);
  return Math.ceil(capped / PING_PAYLOAD_BYTES);
}

function maskedPing(payload: Buffer): Buffer {
  const mask = crypto.randomBytes(4);
  const frame = Buffer.alloc(6 + payload.length);
  frame[0] = 0x89;
  frame[1] = 0x80 | payload.length;
  mask.copy(frame, 2);
  for (let i = 0; i < payload.length; i++) {
    frame[6 + i] = payload[i] ^ mask[i & 3];
  }
  return frame;
}

function requestReport(server: ChildProcess): Promise<ObserveReport> {
  return new Promise((resolve, reject) => {
    if (server.exitCode !== null) {
      reject(new Error('companion server is not running'));
      return;
    }
    const timer = setTimeout(() => {
      server.off('message', onMessage);
      reject(new Error('no buffer report from companion server'));
    }, 5000);
    const onMessage = (msg: ObserveReport) => {
      if (!msg || msg.type !== 'ws-observe') return;
      clearTimeout(timer);
      server.off('message', onMessage);
      resolve(msg);
    };
    server.on('message', onMessage);
    server.send({ type: 'ws-observe-request' });
  });
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
