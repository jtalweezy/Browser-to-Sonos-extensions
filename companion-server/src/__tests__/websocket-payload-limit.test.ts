import { spawn, ChildProcess } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { WebSocket } from 'ws';

// One capture chunk is about a quarter-second of audio. A few hundred
// kilobytes covers that. Frames at or above this size must be refused from
// the declared length, before the body is assembled and before any byte is
// written into the transcoder.
const MAX_CAPTURE_CHUNK = 512 * 1024;
const ACCEPTED_CHUNK = 64 * 1024;
const OVERSIZED = MAX_CAPTURE_CHUNK + 1;

const MASK = Buffer.from([0x11, 0x22, 0x33, 0x44]);

let child: ChildProcess;
let wsPort = 0;
let captureDir = '';
let serverLog = '';

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address === null || typeof address === 'string') {
        reject(new Error('expected a TCP port'));
        return;
      }
      const port = address.port;
      server.close(() => resolve(port));
    });
  });
}

function writeFakeFfmpeg(file: string): void {
  const source = [
    "#!/usr/bin/env node",
    "const fs = require('fs');",
    "const path = require('path');",
    "if (process.argv.includes('-version')) {",
    "  process.stdout.write('ffmpeg version fake\\n');",
    "  process.exit(0);",
    "}",
    "const dir = process.env.CAPTURE_DIR;",
    "const file = path.join(dir, String(process.pid));",
    "let total = 0;",
    "process.stdin.on('data', (chunk) => {",
    "  total += chunk.length;",
    "  fs.writeFileSync(file, String(total));",
    "});",
    "process.stdin.on('end', () => process.exit(0));",
    "process.stdin.resume();",
    ""
  ].join('\n');
  fs.writeFileSync(file, source);
  fs.chmodSync(file, 0o755);
}

function remember(chunk: Buffer): void {
  serverLog = (serverLog + chunk.toString()).slice(-8000);
}

function captureFiles(): Set<string> {
  return new Set(fs.readdirSync(captureDir));
}

function bytesSince(before: Set<string>): number {
  let max = 0;
  for (const name of fs.readdirSync(captureDir)) {
    if (before.has(name)) continue;
    const text = fs.readFileSync(path.join(captureDir, name), 'utf8').trim();
    const value = parseInt(text, 10);
    if (value > max) max = value;
  }
  return max;
}

function lanAddress(): string | null {
  const interfaces = os.networkInterfaces();
  for (const name of Object.keys(interfaces)) {
    const entries = interfaces[name];
    if (!entries) continue;
    for (const entry of entries) {
      if (entry.family === 'IPv4' && !entry.internal) return entry.address;
    }
  }
  return null;
}

function listeningUnspecified(port: number): boolean {
  const portHex = port.toString(16).toUpperCase().padStart(4, '0');
  const files = ['/proc/net/tcp', '/proc/net/tcp6'];
  for (const file of files) {
    if (!fs.existsSync(file)) continue;
    const lines = fs.readFileSync(file, 'utf8').split('\n').slice(1);
    for (const line of lines) {
      const parts = line.trim().split(/\s+/);
      if (parts.length < 4) continue;
      const [addr, hexPort] = parts[1].split(':');
      const state = parts[3];
      if (hexPort !== portHex || state !== '0A') continue;
      if (/^0+$/.test(addr)) return true;
    }
  }
  return false;
}

function maskPayload(payload: Buffer): Buffer {
  const out = Buffer.alloc(payload.length);
  for (let i = 0; i < payload.length; i++) {
    out[i] = payload[i] ^ MASK[i & 3];
  }
  return out;
}

function clientFrame(payload: Buffer, opcode: number, fin: boolean): Buffer {
  const length = payload.length;
  let header: Buffer;
  if (length < 126) {
    header = Buffer.alloc(2);
    header[1] = 0x80 | length;
  } else if (length <= 0xffff) {
    header = Buffer.alloc(4);
    header[1] = 0x80 | 126;
    header.writeUInt16BE(length, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 0x80 | 127;
    header.writeUInt32BE(Math.floor(length / 0x100000000), 2);
    header.writeUInt32BE(length >>> 0, 6);
  }
  header[0] = (fin ? 0x80 : 0) | opcode;
  return Buffer.concat([header, MASK, maskPayload(payload)]);
}

function declaredLengthHeader(length: number, opcode: number): Buffer {
  const header = Buffer.alloc(10);
  header[0] = 0x80 | opcode;
  header[1] = 0x80 | 127;
  header.writeUInt32BE(Math.floor(length / 0x100000000), 2);
  header.writeUInt32BE(length >>> 0, 6);
  return Buffer.concat([header, MASK]);
}

function connectRaw(host: string): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const key = crypto.randomBytes(16).toString('base64');
    const socket = net.connect(wsPort, host);
    let buf = Buffer.alloc(0);
    const fail = (err: Error) => {
      socket.destroy();
      reject(err);
    };
    const onData = (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      const end = buf.indexOf('\r\n\r\n');
      if (end === -1) return;
      const response = buf.subarray(0, end).toString('utf8');
      const rest = buf.subarray(end + 4);
      socket.off('data', onData);
      if (!response.startsWith('HTTP/1.1 101')) {
        fail(new Error(response.split('\r\n')[0] || 'upgrade failed'));
        return;
      }
      if (rest.length > 0) socket.unshift(rest);
      resolve(socket);
    };
    socket.on('data', onData);
    socket.on('error', fail);
    socket.on('connect', () => {
      socket.write(
        `GET / HTTP/1.1\r\n` +
          `Host: ${host}:${wsPort}\r\n` +
          `Upgrade: websocket\r\n` +
          `Connection: Upgrade\r\n` +
          `Sec-WebSocket-Key: ${key}\r\n` +
          `Sec-WebSocket-Version: 13\r\n` +
          `\r\n`
      );
    });
  });
}

function readCloseCode(buf: Buffer): number | null {
  for (let i = 0; i + 3 < buf.length; i++) {
    if (buf[i] !== 0x88) continue;
    const length = buf[i + 1] & 0x7f;
    const masked = (buf[i + 1] & 0x80) !== 0;
    if (masked || length < 2 || i + 4 > buf.length) continue;
    return buf.readUInt16BE(i + 2);
  }
  return null;
}

function waitForClose(socket: net.Socket, ms: number): Promise<number | null> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let settled = false;
    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.off('data', onData);
      socket.off('close', onClose);
      resolve(code);
    };
    const timer = setTimeout(() => finish(readCloseCode(Buffer.concat(chunks))), ms);
    const onData = (chunk: Buffer) => {
      chunks.push(chunk);
      const code = readCloseCode(Buffer.concat(chunks));
      if (code !== null) finish(code);
    };
    const onClose = () => finish(readCloseCode(Buffer.concat(chunks)));
    socket.on('data', onData);
    socket.on('close', onClose);
  });
}

function openClient(host: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://${host}:${wsPort}`);
    ws.once('open', () => resolve(ws));
    ws.once('error', reject);
  });
}

function waitForClientClose(ws: WebSocket, ms: number): Promise<number | null> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), ms);
    ws.once('close', (code: number) => {
      clearTimeout(timer);
      resolve(code);
    });
    ws.on('error', () => {
      // Close carries the status the tests assert.
    });
  });
}

async function waitForBytes(before: Set<string>, expected: number): Promise<number> {
  const deadline = Date.now() + 2000;
  let seen = 0;
  while (Date.now() < deadline) {
    seen = bytesSince(before);
    if (seen >= expected) return seen;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return seen;
}

beforeAll(async () => {
  captureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-capture-'));
  const ffmpegPath = path.join(captureDir, 'fake-ffmpeg.js');
  writeFakeFfmpeg(ffmpegPath);
  const httpPort = await freePort();
  const apiPort = await freePort();
  wsPort = await freePort();
  const tsNode = path.join(__dirname, '../../node_modules/ts-node/dist/bin.js');
  child = spawn(process.execPath, [tsNode, 'src/index.ts'], {
    cwd: path.join(__dirname, '../..'),
    env: {
      ...process.env,
      WS_PORT: String(wsPort),
      HTTP_STREAM_PORT: String(httpPort),
      API_PORT: String(apiPort),
      FFMPEG_PATH: ffmpegPath,
      CAPTURE_DIR: captureDir
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  child.stdout?.on('data', remember);
  child.stderr?.on('data', remember);
  const deadline = Date.now() + 20000;
  while (!serverLog.includes('WebSocket server on port')) {
    if (child.exitCode !== null || Date.now() > deadline) {
      throw new Error(`companion server did not start: ${serverLog}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}, 30000);

afterAll(async () => {
  if (child && child.exitCode === null) {
    child.kill('SIGKILL');
    await new Promise((resolve) => child.once('exit', resolve));
  }
  fs.rmSync(captureDir, { recursive: true, force: true });
});

it('accepts a capture-sized frame from a non-loopback address with no credentials', async () => {
  expect(listeningUnspecified(wsPort), serverLog).toBe(true);
  const host = lanAddress() ?? '127.0.0.1';
  const before = captureFiles();
  const ws = await openClient(host);
  ws.send(Buffer.alloc(ACCEPTED_CHUNK, 0x2a));
  const written = await waitForBytes(before, ACCEPTED_CHUNK);
  const closeCode = await waitForClientClose(ws, 200);
  expect(closeCode, serverLog).toBeNull();
  expect(written, serverLog).toBe(ACCEPTED_CHUNK);
  ws.terminate();
});

it('refuses an oversized binary frame with 1009 and does not forward it', async () => {
  const before = captureFiles();
  const ws = await openClient('127.0.0.1');
  const closed = waitForClientClose(ws, 1500);
  ws.send(Buffer.alloc(OVERSIZED, 0xab));
  const code = await closed;
  await new Promise((resolve) => setTimeout(resolve, 150));
  expect(bytesSince(before), serverLog).toBe(0);
  expect(code, serverLog).toBe(1009);
  expect(child.exitCode, serverLog).toBeNull();
});

it('refuses an oversized text frame with 1009 and does not forward it', async () => {
  const before = captureFiles();
  const ws = await openClient('127.0.0.1');
  const closed = waitForClientClose(ws, 1500);
  ws.send('x'.repeat(OVERSIZED));
  const code = await closed;
  await new Promise((resolve) => setTimeout(resolve, 150));
  expect(bytesSince(before), serverLog).toBe(0);
  expect(code, serverLog).toBe(1009);
  expect(child.exitCode, serverLog).toBeNull();
});

it('refuses a declared length above the capture chunk before the body is sent', async () => {
  const before = captureFiles();
  const socket = await connectRaw('127.0.0.1');
  const closed = waitForClose(socket, 1000);
  socket.write(declaredLengthHeader(OVERSIZED, 0x02));
  const code = await closed;
  await new Promise((resolve) => setTimeout(resolve, 150));
  socket.destroy();
  expect(bytesSince(before), serverLog).toBe(0);
  expect(code, serverLog).toBe(1009);
  expect(child.exitCode, serverLog).toBeNull();
});

it('refuses a fragmented message once the assembled length exceeds the limit', async () => {
  const before = captureFiles();
  const socket = await connectRaw('127.0.0.1');
  const closed = waitForClose(socket, 1500);
  const part = Buffer.alloc(300 * 1024, 0xcd);
  socket.write(clientFrame(part, 0x02, false));
  socket.write(clientFrame(part, 0x00, true));
  const code = await closed;
  await new Promise((resolve) => setTimeout(resolve, 150));
  socket.destroy();
  expect(bytesSince(before), serverLog).toBe(0);
  expect(code, serverLog).toBe(1009);
  expect(child.exitCode, serverLog).toBeNull();
});
