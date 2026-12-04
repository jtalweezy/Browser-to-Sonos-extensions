import { spawn, type ChildProcess } from 'child_process';
import { once } from 'events';
import fs from 'fs';
import net from 'net';
import path from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * Contract for POST /api/stream/start body handling.
 *
 * A device id is "ip:port" (see SonosAdapter). A few kilobytes holds a
 * large device list. Bodies at or under MAX_START_BODY_BYTES must still
 * be parsed. One byte over that limit must be rejected with 413, and the
 * server must stop reading so a caller cannot keep the process allocating.
 *
 * These tests fail while the handler appends every chunk with no cap.
 * POST /api/stream/stop and the MP3 stream server do not read request
 * bodies, so they are not covered here.
 */
const MAX_START_BODY_BYTES = 8192;

function serverRoot(): string {
  const candidates = [process.cwd(), path.resolve(process.cwd(), 'companion-server')];
  for (const candidate of candidates) {
    if (fs.existsSync(path.join(candidate, 'dist', 'index.js'))) {
      return candidate;
    }
  }
  throw new Error('dist/index.js not found. From companion-server run: npm run build');
}

let server: ChildProcess | null = null;
let apiPort = 0;
let serverLog = '';

function rssKb(pid: number): number {
  const status = fs.readFileSync(`/proc/${pid}/status`, 'utf8');
  const match = status.match(/VmRSS:\s+(\d+)/);
  if (!match) {
    throw new Error('VmRSS missing');
  }
  return Number(match[1]);
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      probe.close(() => resolve(port));
    });
  });
}

async function waitForApi(proc: ChildProcess): Promise<void> {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    if (serverLog.includes('API server on port')) {
      return;
    }
    if (proc.exitCode !== null) {
      throw new Error(`companion exited early (${proc.exitCode}): ${serverLog}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`companion did not listen: ${serverLog}`);
}

function encodeChunk(data: Buffer): Buffer {
  return Buffer.concat([
    Buffer.from(`${data.length.toString(16)}\r\n`),
    data,
    Buffer.from('\r\n')
  ]);
}

function postComplete(port: number, body: string): Promise<{ status: number; raw: string }> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1');
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error('timed out waiting for a completed response'));
    }, 5000);
    const chunks: Buffer[] = [];
    socket.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    socket.on('data', (chunk) => chunks.push(chunk));
    socket.on('end', () => {
      clearTimeout(timer);
      const raw = Buffer.concat(chunks).toString('latin1');
      const match = raw.match(/^HTTP\/1\.[01] (\d+)/);
      resolve({ status: match ? Number(match[1]) : 0, raw });
    });
    socket.on('connect', () => {
      const payload = Buffer.from(body, 'utf8');
      socket.end(
        `POST /api/stream/start HTTP/1.1\r\n` +
          `Host: 127.0.0.1:${port}\r\n` +
          `Content-Type: application/json\r\n` +
          `Content-Length: ${payload.length}\r\n` +
          `Connection: close\r\n` +
          `\r\n` +
          body
      );
    });
  });
}

describe('POST /api/stream/start request body limit', () => {
  beforeAll(async () => {
    const wsPort = await freePort();
    const streamPort = await freePort();
    apiPort = await freePort();
    server = spawn(process.execPath, ['dist/index.js'], {
      cwd: serverRoot(),
      env: {
        ...process.env,
        API_PORT: String(apiPort),
        WS_PORT: String(wsPort),
        HTTP_STREAM_PORT: String(streamPort)
      },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    const append = (chunk: Buffer) => {
      serverLog += chunk.toString();
    };
    server.stdout?.on('data', append);
    server.stderr?.on('data', append);
    await waitForApi(server);
  }, 15000);

  afterAll(async () => {
    if (!server || server.exitCode !== null) {
      return;
    }
    server.kill('SIGTERM');
    const exited = once(server, 'exit');
    const timedOut = new Promise((resolve) => setTimeout(resolve, 2000));
    await Promise.race([exited, timedOut]);
    if (server.exitCode === null) {
      server.kill('SIGKILL');
    }
  });

  it('parses a device list at the size limit', async () => {
    const prefix = '{"deviceIds":[]}';
    const body = prefix + ' '.repeat(MAX_START_BODY_BYTES - prefix.length);
    expect(Buffer.byteLength(body)).toBe(MAX_START_BODY_BYTES);
    const response = await postComplete(apiPort, body);
    expect(response.status).toBe(400);
  });

  it('rejects a body one byte over the limit with 413', async () => {
    const prefix = '{"deviceIds":[]}';
    const body = prefix + ' '.repeat(MAX_START_BODY_BYTES + 1 - prefix.length);
    expect(Buffer.byteLength(body)).toBe(MAX_START_BODY_BYTES + 1);
    const response = await postComplete(apiPort, body);
    expect(response.status).toBe(413);
  });

  it('stops reading a chunked body once the limit is passed', async () => {
    if (!server?.pid) {
      throw new Error('companion pid missing');
    }
    const rssBefore = rssKb(server.pid);
    const socket = net.connect(apiPort, '127.0.0.1');
    let failed: Error | null = null;
    socket.on('error', (err) => {
      failed = err;
    });
    let raw = '';
    let status: number | null = null;
    socket.on('data', (chunk) => {
      raw += chunk.toString('latin1');
      const match = raw.match(/^HTTP\/1\.[01] (\d+)/);
      if (match) {
        status = Number(match[1]);
      }
    });
    await once(socket, 'connect');
    socket.write(
      `POST /api/stream/start HTTP/1.1\r\n` +
        `Host: 127.0.0.1:${apiPort}\r\n` +
        `Content-Type: application/json\r\n` +
        `Transfer-Encoding: chunked\r\n` +
        `Connection: close\r\n` +
        `\r\n`
    );

    const piece = Buffer.alloc(1024, 0x41);
    let sent = 0;
    const initialCap = MAX_START_BODY_BYTES * 2;
    while (sent < initialCap && status === null && !socket.destroyed) {
      socket.write(encodeChunk(piece));
      sent += piece.length;
      await new Promise((resolve) => setImmediate(resolve));
    }
    const deadline = Date.now() + 1000;
    while (status === null && !socket.destroyed && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }

    expect(
      status,
      `expected 413 after ${sent} bytes without ending the body; response=${JSON.stringify(raw.slice(0, 180))}`
    ).toBe(413);
    expect(sent).toBeGreaterThan(MAX_START_BODY_BYTES);
    expect(sent).toBeLessThanOrEqual(initialCap);

    // Keep offering data. A handler that still concatenates will retain it.
    const extraPiece = Buffer.alloc(16 * 1024, 0x42);
    const extraTarget = 4 * 1024 * 1024;
    let extraSent = 0;
    const extraDeadline = Date.now() + 2000;
    while (extraSent < extraTarget && !socket.destroyed && failed === null && Date.now() < extraDeadline) {
      const ok = socket.write(encodeChunk(extraPiece));
      extraSent += extraPiece.length;
      if (!ok) {
        await Promise.race([
          once(socket, 'drain').then(() => undefined).catch(() => undefined),
          once(socket, 'close').then(() => undefined).catch(() => undefined),
          new Promise((resolve) => setTimeout(resolve, 100))
        ]);
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
    const growthKb = rssKb(server.pid) - rssBefore;
    socket.destroy();
    expect(growthKb).toBeLessThan(2 * 1024);
  });
});
