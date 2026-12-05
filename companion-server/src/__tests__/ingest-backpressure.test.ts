import { spawn, ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';

const ROOT = path.resolve(__dirname, '../..');
const MAX_FRAME_BYTES = 1024 * 1024;
const FLOOD_TARGET_BYTES = 20 * 1024 * 1024;
const CLIENT_BUFFER_CAP_BYTES = 512 * 1024;
const RSS_CEILING_BYTES = 3 * 1024 * 1024;
const CHUNK_BYTES = 64 * 1024;
const MARKER = Buffer.from('BACKPRESSURE-MARK');

const STUB_SOURCE = [
  '#!/usr/bin/env node',
  "'use strict';",
  'const fs = require("fs");',
  'const reportPath = process.env.STUB_REPORT;',
  'const args = process.argv.slice(2);',
  'if (args.includes("-version")) {',
  '  process.stdout.write("ffmpeg version test-stub\\n");',
  '  process.exit(0);',
  '}',
  'const MARK = Buffer.from("BACKPRESSURE-MARK");',
  'let readBytes = 0;',
  'let marker = false;',
  'let window = Buffer.alloc(0);',
  'function publish() {',
  '  fs.writeFileSync(reportPath, JSON.stringify({ readBytes: readBytes, marker: marker }));',
  '}',
  'publish();',
  'process.stdin.on("data", (chunk) => {',
  '  readBytes += chunk.length;',
  '  window = Buffer.concat([window, chunk]);',
  '  if (window.includes(MARK)) marker = true;',
  '  if (window.length > MARK.length) {',
  '    window = window.subarray(window.length - MARK.length);',
  '  }',
  '  publish();',
  '});',
  'process.stdin.on("error", () => {});',
  'process.stdin.pause();',
  'process.on("SIGUSR1", () => {',
  '  process.stdin.resume();',
  '});',
  'setInterval(() => {}, 1000);',
  ''
].join('\n');

interface StubReport {
  readBytes: number;
  marker: boolean;
}

interface RunningServer {
  pid: number;
  wsPort: number;
  reportPath: string;
  logs: () => string;
  stop: () => void;
}

function sleep(ms: number): Promise<void> {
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
      if (!address || typeof address === 'string') {
        reject(new Error('Could not allocate a port'));
        return;
      }
      const port = address.port;
      server.close(() => resolve(port));
    });
  });
}

function readRssBytes(pid: number): number {
  const status = fs.readFileSync(`/proc/${pid}/status`, 'utf8');
  const match = status.match(/^VmRSS:\s+(\d+)\s+kB$/m);
  if (!match) {
    throw new Error(`VmRSS missing for pid ${pid}`);
  }
  return Number(match[1]) * 1024;
}

function childPids(pid: number): number[] {
  try {
    const raw = fs.readFileSync(`/proc/${pid}/task/${pid}/children`, 'utf8');
    return raw
      .trim()
      .split(/\s+/)
      .filter((part) => part.length > 0)
      .map((part) => Number(part));
  } catch {
    return [];
  }
}

function signalTranscoder(pid: number): void {
  for (const child of childPids(pid)) {
    try {
      process.kill(child, 'SIGUSR1');
    } catch {
      // The version probe exits on its own.
    }
  }
}

function killTree(pid: number): void {
  for (const child of childPids(pid)) {
    killTree(child);
  }
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    // Already exited.
  }
}

function readReport(reportPath: string): StubReport {
  const parsed = JSON.parse(fs.readFileSync(reportPath, 'utf8')) as StubReport;
  return {
    readBytes: Number(parsed.readBytes) || 0,
    marker: Boolean(parsed.marker)
  };
}

function listenOwners(port: number): string[] {
  const found: string[] = [];
  for (const file of ['/proc/net/tcp', '/proc/net/tcp6']) {
    let text = '';
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    for (const line of text.trim().split('\n').slice(1)) {
      const parts = line.trim().split(/\s+/);
      const local = parts[1] || '';
      const state = parts[3] || '';
      if (state !== '0A') continue;
      const splitAt = local.lastIndexOf(':');
      if (splitAt < 0) continue;
      const hexPort = local.slice(splitAt + 1);
      if (parseInt(hexPort, 16) !== port) continue;
      found.push(local.slice(0, splitAt));
    }
  }
  return found;
}

async function waitFor(label: string, predicate: () => boolean, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(50);
  }
  throw new Error(`timed out waiting for ${label}`);
}

async function startServer(): Promise<RunningServer> {
  const wsPort = await freePort();
  const httpPort = await freePort();
  const apiPort = await freePort();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ingest-bp-'));
  const stubPath = path.join(dir, 'ffmpeg-stub.js');
  const reportPath = path.join(dir, 'report.json');
  fs.writeFileSync(stubPath, STUB_SOURCE, { mode: 0o755 });

  let logs = '';
  const child: ChildProcess = spawn(
    process.execPath,
    [
      path.join(ROOT, 'node_modules/ts-node/dist/bin.js'),
      '--transpile-only',
      path.join(ROOT, 'src/index.ts')
    ],
    {
      cwd: ROOT,
      env: {
        ...process.env,
        WS_PORT: String(wsPort),
        HTTP_STREAM_PORT: String(httpPort),
        API_PORT: String(apiPort),
        FFMPEG_PATH: stubPath,
        STUB_REPORT: reportPath
      },
      stdio: ['ignore', 'pipe', 'pipe']
    }
  );

  child.stdout?.on('data', (chunk: Buffer) => {
    logs += chunk.toString('utf8');
  });
  child.stderr?.on('data', (chunk: Buffer) => {
    logs += chunk.toString('utf8');
  });

  const running: RunningServer = {
    pid: child.pid ?? 0,
    wsPort,
    reportPath,
    logs: () => logs,
    stop: () => {
      if (child.pid) killTree(child.pid);
    }
  };

  try {
    await waitFor(
      'websocket server',
      () => logs.includes(`WebSocket server on port ${wsPort}`),
      20000
    );
  } catch (err) {
    running.stop();
    throw new Error(`${(err as Error).message}\n${logs}`);
  }

  if (!running.pid) {
    running.stop();
    throw new Error('companion server did not report a pid');
  }

  return running;
}

function openIngest(port: number): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`);
    const fail = (err: Error) => {
      ws.removeListener('open', succeed);
      reject(err);
    };
    const succeed = () => {
      ws.removeListener('error', fail);
      resolve(ws);
    };
    ws.once('error', fail);
    ws.once('open', succeed);
  });
}

describe('audio ingest backpressure', () => {
  it(
    'rejects a binary frame larger than 1 MiB before the transcoder reads it',
    async () => {
      const server = await startServer();
      let ws: WebSocket | null = null;
      try {
        ws = await openIngest(server.wsPort);
        await waitFor('transcoder stub', () => fs.existsSync(server.reportPath), 10000);

        const closed = new Promise<number>((resolve) => {
          ws?.once('close', (code) => resolve(code));
        });
        ws.on('error', () => {
          // A rejected frame closes the socket.
        });
        ws.send(Buffer.alloc(MAX_FRAME_BYTES + 1, 0x42));

        let closeCode: number | null = null;
        const winner = await Promise.race([
          closed.then((code) => ({ kind: 'close' as const, code })),
          sleep(2000).then(() => ({ kind: 'timeout' as const, code: 0 }))
        ]);
        if (winner.kind === 'close') closeCode = winner.code;

        expect(closeCode, server.logs()).toBe(1009);

        signalTranscoder(server.pid);
        await sleep(500);
        const report = readReport(server.reportPath);
        expect(report.readBytes).toBeLessThan(64 * 1024);
      } finally {
        ws?.close();
        server.stop();
      }
    },
    30000
  );

  it(
    'keeps unread ingest bytes bounded and resumes after the transcoder drains',
    async () => {
      const server = await startServer();
      let ws: WebSocket | null = null;
      try {
        ws = await openIngest(server.wsPort);
        await waitFor('transcoder stub', () => fs.existsSync(server.reportPath), 10000);
        const socket = ws;
        socket.on('error', () => {
          // The peer is expected to stay open for this test.
        });

        const owners = listenOwners(server.wsPort);
        const rssBefore = readRssBytes(server.pid);
        const chunk = Buffer.alloc(CHUNK_BYTES, 0x61);
        let sent = 0;
        const deadline = Date.now() + 8000;
        while (sent < FLOOD_TARGET_BYTES && Date.now() < deadline) {
          if (socket.readyState !== WebSocket.OPEN) break;
          if (socket.bufferedAmount > CLIENT_BUFFER_CAP_BYTES) {
            await sleep(100);
            if (socket.bufferedAmount > CLIENT_BUFFER_CAP_BYTES) break;
            continue;
          }
          socket.send(chunk);
          sent += chunk.length;
        }
        await sleep(300);
        const rssAfter = Math.max(readRssBytes(server.pid), readRssBytes(server.pid));
        const rssDelta = rssAfter - rssBefore;

        expect(
          rssDelta,
          `offered=${sent} buffered=${socket.bufferedAmount} listen=${owners.join(',')}\n${server.logs()}`
        ).toBeLessThan(RSS_CEILING_BYTES);
        expect(socket.readyState).toBe(WebSocket.OPEN);
        expect(sent).toBeGreaterThan(128 * 1024);

        signalTranscoder(server.pid);
        const markerDeadline = Date.now() + 5000;
        while (Date.now() < markerDeadline) {
          if (socket.readyState === WebSocket.OPEN && socket.bufferedAmount < CLIENT_BUFFER_CAP_BYTES) {
            socket.send(MARKER);
          }
          if (fs.existsSync(server.reportPath) && readReport(server.reportPath).marker) break;
          await sleep(50);
        }

        const report = readReport(server.reportPath);
        expect(report.marker, `stub read ${report.readBytes} bytes`).toBe(true);
      } finally {
        ws?.close();
        server.stop();
      }
    },
    30000
  );
});
