import { execFileSync, spawn, type ChildProcess } from 'child_process';
import * as http from 'http';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';

const SERVER_ROOT = path.resolve(__dirname, '../..');
const SETTLE_MS = 1500;

/**
 * Bytes that are not a WebM/EBML stream. Large enough that FFmpeg rejects
 * the input while the write into its stdin pipe is still in progress.
 */
function invalidAudioFrame(): Buffer {
  return Buffer.alloc(256 * 1024, 0x41);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

function httpGet(url: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.get(url, (res) => {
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

function lanHost(): string {
  const interfaces = os.networkInterfaces();
  for (const name of Object.keys(interfaces)) {
    for (const config of interfaces[name] || []) {
      if (config.family === 'IPv4' && !config.internal) {
        return config.address;
      }
    }
  }
  return '127.0.0.1';
}

describe('companion process survives invalid audio socket input', () => {
  let child: ChildProcess | null = null;
  const logs: string[] = [];

  beforeAll(() => {
    execFileSync(path.join(SERVER_ROOT, 'node_modules', '.bin', 'tsc'), ['-p', 'tsconfig.json'], {
      cwd: SERVER_ROOT,
      stdio: 'inherit'
    });
  }, 30000);

  afterEach(async () => {
    const running = child;
    child = null;
    if (!running || running.pid == null) return;
    if (running.exitCode == null && !running.killed) {
      try {
        process.kill(-running.pid, 'SIGKILL');
      } catch {
        running.kill('SIGKILL');
      }
    }
    await new Promise<void>((resolve) => {
      if (running.exitCode != null || running.signalCode != null) {
        resolve();
        return;
      }
      running.once('exit', () => resolve());
    });
  });

  async function startCompanion(): Promise<{ wsPort: number; apiPort: number }> {
    const wsPort = await freePort();
    const httpPort = await freePort();
    const apiPort = await freePort();
    logs.length = 0;

    child = spawn(process.execPath, ['dist/index.js'], {
      cwd: SERVER_ROOT,
      detached: true,
      env: {
        ...process.env,
        WS_PORT: String(wsPort),
        HTTP_STREAM_PORT: String(httpPort),
        API_PORT: String(apiPort)
      },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    child.stdout?.on('data', (chunk: Buffer) => {
      logs.push(chunk.toString('utf8'));
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      logs.push(chunk.toString('utf8'));
    });
    child.on('error', () => {
      // Observed via exitCode.
    });

    const deadline = Date.now() + 5000;
    let ready: { status: number; body: string } | null = null;
    let lastError = '';
    while (Date.now() < deadline) {
      if (child.exitCode != null) {
        throw new Error(`companion exited during startup\n${logs.join('')}`);
      }
      try {
        ready = await httpGet(`http://127.0.0.1:${apiPort}/api/health`);
        if (ready.status === 200) break;
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
      }
      await delay(50);
    }
    if (!ready || ready.status !== 200) {
      throw new Error(`companion did not become ready (${lastError})\n${logs.join('')}`);
    }
    const health = JSON.parse(ready.body) as { ffmpegAvailable?: boolean };
    if (!health.ffmpegAvailable) {
      throw new Error('FFmpeg is required to exercise the transcoder input pipe');
    }
    return { wsPort, apiPort };
  }

  function openSocket(wsPort: number): Promise<WebSocket> {
    const host = lanHost();
    const ws = new WebSocket(`ws://${host}:${wsPort}`);
    ws.on('error', () => {
      // A crash closes the socket; the assertions check the server, not this error.
    });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timed out connecting to ws://${host}:${wsPort}`)), 3000);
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

  async function expectCompanionStillServing(apiPort: number): Promise<void> {
    const outcome = await Promise.race([
      new Promise<string>((resolve) => {
        if (!child) {
          resolve('missing');
          return;
        }
        if (child.exitCode != null || child.signalCode != null) {
          resolve(`exited ${child.exitCode ?? child.signalCode}`);
          return;
        }
        child.once('exit', (code, signal) => resolve(`exited ${code ?? signal}`));
      }),
      delay(SETTLE_MS).then(() => 'alive')
    ]);
    expect(outcome, logs.join('')).toBe('alive');

    const health = await httpGet(`http://127.0.0.1:${apiPort}/api/health`);
    expect(health.status).toBe(200);
    const status = await httpGet(`http://127.0.0.1:${apiPort}/api/stream/status`);
    expect(status.status).toBe(200);
  }

  async function sendInvalidFrames(ws: WebSocket, frame: Buffer | string): Promise<void> {
    ws.send(frame);
    await delay(200);
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(frame);
    }
  }

  it('keeps the process and control API up after invalid binary audio frames', async () => {
    const { wsPort, apiPort } = await startCompanion();
    const ws = await openSocket(wsPort);
    await sendInvalidFrames(ws, invalidAudioFrame());
    await expectCompanionStillServing(apiPort);

    const again = await openSocket(wsPort);
    await sendInvalidFrames(again, invalidAudioFrame());
    await expectCompanionStillServing(apiPort);
    ws.close();
    again.close();
  }, 20000);

  it('keeps the process and control API up after invalid text audio frames', async () => {
    const { wsPort, apiPort } = await startCompanion();
    const ws = await openSocket(wsPort);
    await sendInvalidFrames(ws, invalidAudioFrame().toString('utf8'));
    await expectCompanionStillServing(apiPort);

    const again = await openSocket(wsPort);
    await sendInvalidFrames(again, invalidAudioFrame().toString('utf8'));
    await expectCompanionStillServing(apiPort);
    ws.close();
    again.close();
  }, 20000);
});
