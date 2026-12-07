/**
 * Speaker control must stop reading an untrusted device response after a
 * small limit, and must not keep that body in the debug log or the HTTP
 * error returned to the caller.
 *
 * These tests fail while playback still buffers the whole response.
 * Transport and media bodies begin with the fields playback parses. A capped
 * read has to keep that prefix; dropping it makes playback retry until the
 * test times out.
 */
import * as dgram from 'dgram';
import * as fs from 'fs';
import * as http from 'http';
import * as net from 'net';
import * as path from 'path';
import { spawn, type ChildProcess } from 'child_process';
import { describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { SonosAdapter } from '../adapters/sonos/sonos-adapter';
import { getLogs } from '../debug-logger';

const SSDP_MULTICAST = '239.255.255.250';
const SSDP_PORT = 1900;
const SPEAKER_PORT = 1400;
const BODY_BYTES = 1024 * 1024;
const TAIL_OFFSET = 256 * 1024;
const READ_CEILING = 128 * 1024;
const PACE_MS = 8;
const CHUNK_BYTES = 16 * 1024;
const LOG_LINE_LIMIT = 4096;
const LOG_RESPONSE_LIMIT = 64 * 1024;
const CALLER_BODY_LIMIT = 8192;
const LOG_FILE_LIMIT = 100 * 1024;
const PREFIX_MARKER = 'SPEAKER_BODY_PREFIX_MARKER';
const TAIL_MARKER = 'SPEAKER_BODY_TAIL_MARKER';
const DEVICE_ID = '127.0.0.1:1400';

const SUCCESS_HEAD = [
  '<CurrentTransportState>PLAYING</CurrentTransportState>',
  '<CurrentURI>http://127.0.0.1/stream.mp3</CurrentURI>',
  '<NrTracks>1</NrTracks>',
  '<MediaDuration>00:00:00</MediaDuration>',
  PREFIX_MARKER
].join('');

interface Exchange {
  method: string;
  path: string;
  action: string;
  bytesWritten: number;
}

interface Speaker {
  exchanges: Exchange[];
  close: () => Promise<void>;
}

interface Companion {
  apiPort: number;
  wsPort: number;
  notes: string[];
  stop: () => Promise<void>;
}

function serverDir(): string {
  const fromTest = path.resolve(__dirname, '..', '..');
  if (fs.existsSync(path.join(fromTest, 'package.json'))) return fromTest;
  return process.cwd();
}

function logFilePath(): string {
  return path.join(serverDir(), 'logs', 'debug.log');
}

function buildBody(): Buffer {
  const body = Buffer.alloc(BODY_BYTES, 0x61);
  body.write(SUCCESS_HEAD, 0, 'utf8');
  body.write(TAIL_MARKER, TAIL_OFFSET, 'utf8');
  return body;
}

const SPEAKER_BODY = buildBody();
const SMALL_OK = Buffer.from(
  '<?xml version="1.0"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body></s:Body></s:Envelope>'
);

function actionName(header: string | string[] | undefined): string {
  const value = Array.isArray(header) ? header[0] : header || '';
  const match = value.match(/#([^"]+)/);
  return match ? match[1] : '';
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

function listen(server: http.Server, port: number, host: string): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve());
  });
}

async function writeBody(res: http.ServerResponse, body: Buffer, pace: boolean): Promise<number> {
  let sent = 0;
  while (sent < body.length) {
    if (res.destroyed || res.socket?.destroyed || res.socket?.writable === false) break;
    const slice = body.subarray(sent, Math.min(body.length, sent + CHUNK_BYTES));
    let accepted = false;
    try {
      accepted = res.write(slice);
    } catch {
      break;
    }
    sent += slice.length;
    if (!accepted) {
      const drained = await new Promise<boolean>((resolve) => {
        const finish = (ok: boolean) => {
          res.off('drain', onDrain);
          res.off('error', onError);
          res.off('close', onError);
          resolve(ok);
        };
        const onDrain = () => finish(true);
        const onError = () => finish(false);
        res.once('drain', onDrain);
        res.once('error', onError);
        res.once('close', onError);
      });
      if (!drained) break;
    }
    if (pace && sent < body.length) {
      await new Promise((resolve) => setTimeout(resolve, PACE_MS));
    }
  }
  return sent;
}

function responsePlan(
  mode: 'error' | 'playback',
  action: string
): { status: number; body: Buffer; pace: boolean } {
  if (mode === 'error') {
    return { status: 500, body: SPEAKER_BODY, pace: true };
  }
  if (action === 'GetTransportInfo' || action === 'GetMediaInfo') {
    return { status: 200, body: SPEAKER_BODY, pace: true };
  }
  if (action.length > 0) {
    return { status: 200, body: SMALL_OK, pace: false };
  }
  return { status: 500, body: Buffer.from('{}'), pace: false };
}

async function startSpeaker(mode: 'error' | 'playback'): Promise<Speaker> {
  const exchanges: Exchange[] = [];
  const server = http.createServer((req, res) => {
    void (async () => {
      res.on('error', () => undefined);
      req.on('error', () => undefined);
      await new Promise<void>((resolve) => {
        req.on('end', () => resolve());
        req.on('error', () => resolve());
        req.resume();
      });
      const action = actionName(req.headers.soapaction);
      const plan = responsePlan(mode, action);
      if (res.socket) res.socket.setNoDelay(true);
      res.writeHead(plan.status, {
        'Content-Type': 'text/xml; charset="utf-8"',
        'Content-Length': plan.body.length,
        Connection: 'close'
      });
      const bytesWritten = await writeBody(res, plan.body, plan.pace);
      exchanges.push({
        method: req.method || '',
        path: req.url || '',
        action,
        bytesWritten
      });
      if (!res.destroyed && !res.writableEnded) res.end();
    })().catch(() => {
      if (!res.destroyed) res.destroy();
    });
  });
  server.on('clientError', (_err, socket) => {
    socket.destroy();
  });
  await listen(server, SPEAKER_PORT, '127.0.0.1');
  return {
    exchanges,
    close: () => new Promise((resolve) => server.close(() => resolve()))
  };
}

function startDiscoveryResponder(): Promise<dgram.Socket> {
  return new Promise((resolve, reject) => {
    const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    socket.on('error', () => undefined);
    socket.on('message', (msg, rinfo) => {
      const text = msg.toString();
      if (!text.includes('M-SEARCH')) return;
      const response = [
        'HTTP/1.1 200 OK',
        'CACHE-CONTROL: max-age=1800',
        'ST: urn:schemas-upnp-org:device:ZonePlayer:1',
        `LOCATION: http://127.0.0.1:${SPEAKER_PORT}/xml/device_description.xml`,
        'USN: uuid:BrowserToSonosTest:device:ZonePlayer:1',
        '',
        ''
      ].join('\r\n');
      socket.send(response, rinfo.port, rinfo.address);
    });
    socket.bind(SSDP_PORT, () => {
      try {
        socket.addMembership(SSDP_MULTICAST);
      } catch (err) {
        socket.close();
        reject(err);
        return;
      }
      resolve(socket);
    });
  });
}

function remember(notes: string[], chunk: Buffer): void {
  const text = chunk.toString('utf8');
  if (text.length > 400) {
    notes.push(`[output ${text.length} bytes omitted]`);
  } else {
    notes.push(text);
  }
  if (notes.length > 60) notes.shift();
}

async function startCompanion(): Promise<Companion> {
  const apiPort = await freePort();
  const wsPort = await freePort();
  const streamPort = await freePort();
  const notes: string[] = [];
  fs.rmSync(logFilePath(), { force: true });
  const child: ChildProcess = spawn(
    process.execPath,
    [
      path.join(serverDir(), 'node_modules', 'ts-node', 'dist', 'bin.js'),
      '--transpile-only',
      path.join(serverDir(), 'src', 'index.ts')
    ],
    {
      cwd: serverDir(),
      detached: true,
      env: {
        ...process.env,
        API_PORT: String(apiPort),
        WS_PORT: String(wsPort),
        HTTP_STREAM_PORT: String(streamPort),
        STREAM_HOST: '127.0.0.1'
      },
      stdio: ['ignore', 'pipe', 'pipe']
    }
  );
  child.stdout?.on('data', (chunk: Buffer) => remember(notes, chunk));
  child.stderr?.on('data', (chunk: Buffer) => remember(notes, chunk));
  child.on('error', (err) => notes.push(err.message));

  const stop = async (): Promise<void> => {
    if (!child.pid) return;
    try {
      process.kill(-child.pid, 'SIGTERM');
    } catch {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 400));
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      // The process group has already exited.
    }
  };

  const deadline = Date.now() + 15000;
  let healthy = false;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) break;
    try {
      const res = await fetch(`http://127.0.0.1:${apiPort}/api/health`);
      if (res.ok) {
        healthy = true;
        break;
      }
    } catch {
      // The API server is still starting.
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  if (!healthy) {
    await stop();
    throw new Error(`companion did not start: ${notes.join('')}`);
  }
  return { apiPort, wsPort, notes, stop };
}

async function openSocket(wsPort: number): Promise<WebSocket> {
  const deadline = Date.now() + 5000;
  let lastError = 'connection was not attempted';
  while (Date.now() < deadline) {
    try {
      const socket = new WebSocket(`ws://127.0.0.1:${wsPort}`);
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('websocket open timed out')), 1000);
        socket.once('open', () => {
          clearTimeout(timer);
          resolve();
        });
        socket.once('error', (err) => {
          clearTimeout(timer);
          reject(err);
        });
      });
      socket.on('error', () => undefined);
      return socket;
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  throw new Error(`websocket did not stay open: ${lastError}`);
}

function retainedBody(text: string): string | null {
  if (text.includes(PREFIX_MARKER)) return 'prefix marker';
  if (text.includes(TAIL_MARKER)) return 'tail marker';
  return null;
}

function assertExchangesCapped(exchanges: Exchange[], problems: string[]): void {
  const over = exchanges.filter((exchange) => exchange.bytesWritten > READ_CEILING);
  if (over.length === 0) return;
  const detail = over
    .map((exchange) => `${exchange.method} ${exchange.path} ${exchange.action || '-'} wrote ${exchange.bytesWritten}`)
    .join('; ');
  problems.push(`read past ${READ_CEILING} bytes: ${detail}`);
}

function assertTextBounded(label: string, text: string, limit: number, problems: string[]): void {
  const marker = retainedBody(text);
  if (marker) problems.push(`${label} contains speaker body ${marker} (length ${text.length})`);
  if (text.length > limit) problems.push(`${label} length ${text.length} exceeds ${limit}`);
}

async function finish(problems: string[], notes: string[]): Promise<void> {
  if (problems.length === 0) return;
  const context = notes
    .filter((note) => !note.startsWith('[output '))
    .join('')
    .slice(-1500);
  throw new Error(`${problems.join('; ')}${context ? `; recent output: ${context}` : ''}`);
}

describe.sequential('uncapped speaker control responses', () => {
  it('stops reading playback responses and does not retain them after start fails', async () => {
    const speaker = await startSpeaker('error');
    const discovery = await startDiscoveryResponder();
    const companion = await startCompanion();
    const socket = await openSocket(companion.wsPort);
    const problems: string[] = [];
    try {
      const startRes = await fetch(`http://127.0.0.1:${companion.apiPort}/api/stream/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ deviceIds: [DEVICE_ID] }),
        signal: AbortSignal.timeout(75000)
      });
      const startText = await startRes.text();
      if (startRes.status !== 500) {
        problems.push(`start status ${startRes.status} length ${startText.length}`);
      }
      assertTextBounded('start response', startText, CALLER_BODY_LIMIT, problems);
      if (!speaker.exchanges.some((exchange) => exchange.action === 'SetAVTransportURI')) {
        problems.push(`SetAVTransportURI was not reached (${speaker.exchanges.length} speaker requests)`);
      }

      const beforeStop = speaker.exchanges.length;
      const stopRes = await fetch(`http://127.0.0.1:${companion.apiPort}/api/stream/stop`, {
        method: 'POST',
        signal: AbortSignal.timeout(20000)
      });
      const stopText = await stopRes.text();
      if (stopRes.status !== 200) problems.push(`stop status ${stopRes.status}`);
      assertTextBounded('stop response', stopText, CALLER_BODY_LIMIT, problems);
      const stopExchanges = speaker.exchanges.slice(beforeStop);
      if (!stopExchanges.some((exchange) => exchange.action === 'Stop')) {
        problems.push('disconnect did not send Stop');
      }

      const logsRes = await fetch(`http://127.0.0.1:${companion.apiPort}/api/debug/logs`, {
        signal: AbortSignal.timeout(20000)
      });
      const logsText = await logsRes.text();
      assertTextBounded('debug log', logsText, LOG_RESPONSE_LIMIT, problems);
      if (logsRes.ok && logsText.length <= LOG_RESPONSE_LIMIT) {
        const parsed = JSON.parse(logsText) as { logs?: string[] };
        for (const line of parsed.logs || []) {
          if (line.length > LOG_LINE_LIMIT) {
            problems.push(`debug log line length ${line.length}`);
            break;
          }
        }
      } else if (!logsRes.ok) {
        problems.push(`debug log status ${logsRes.status}`);
      }

      await new Promise((resolve) => setTimeout(resolve, 500));
      if (fs.existsSync(logFilePath())) {
        const size = fs.statSync(logFilePath()).size;
        if (size > LOG_FILE_LIMIT) problems.push(`debug log file is ${size} bytes`);
      }

      assertExchangesCapped(speaker.exchanges, problems);
      await finish(problems, companion.notes);
    } finally {
      socket.close();
      discovery.close();
      await companion.stop();
      await speaker.close();
      fs.rmSync(logFilePath(), { force: true });
    }
  }, 90000);

  it('stops reading transport and media responses once playback is underway', async () => {
    const speaker = await startSpeaker('playback');
    const discovery = await startDiscoveryResponder();
    const companion = await startCompanion();
    const socket = await openSocket(companion.wsPort);
    const problems: string[] = [];
    try {
      const startRes = await fetch(`http://127.0.0.1:${companion.apiPort}/api/stream/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ deviceIds: [DEVICE_ID] }),
        signal: AbortSignal.timeout(75000)
      });
      const startText = await startRes.text();
      if (startRes.status !== 200) {
        problems.push(`start status ${startRes.status} length ${startText.length}`);
      }
      assertTextBounded('start response', startText, CALLER_BODY_LIMIT, problems);

      const watched = speaker.exchanges.filter((exchange) =>
        exchange.action === 'GetTransportInfo' || exchange.action === 'GetMediaInfo'
      );
      if (watched.length < 2) {
        const seen = speaker.exchanges.map((exchange) => exchange.action || exchange.path).join(', ');
        problems.push(`transport and media reads were not both reached: ${seen}`);
      }
      assertExchangesCapped(watched, problems);

      const logsRes = await fetch(`http://127.0.0.1:${companion.apiPort}/api/debug/logs`, {
        signal: AbortSignal.timeout(20000)
      });
      const logsText = await logsRes.text();
      assertTextBounded('debug log', logsText, LOG_RESPONSE_LIMIT, problems);
      await finish(problems, companion.notes);
    } finally {
      socket.close();
      discovery.close();
      await companion.stop();
      await speaker.close();
      fs.rmSync(logFilePath(), { force: true });
    }
  }, 90000);

  it('stops reading the response when pause is sent to the speaker', async () => {
    const speaker = await startSpeaker('error');
    const problems: string[] = [];
    const originalLog = console.log;
    const originalError = console.error;
    const quiet = (write: (...args: unknown[]) => void) => (...args: unknown[]) => {
      const text = args.map((arg) => String(arg)).join(' ');
      if (text.length > 500) return;
      write(...args);
    };
    console.log = quiet(originalLog.bind(console));
    console.error = quiet(originalError.bind(console));
    fs.rmSync(logFilePath(), { force: true });
    try {
      const adapter = new SonosAdapter();
      await adapter.connect('http://127.0.0.1:9/stream.mp3', [DEVICE_ID]);
      let message = '';
      try {
        await adapter.pause();
      } catch (err) {
        message = err instanceof Error ? err.message : String(err);
      }
      assertTextBounded('pause error', message, LOG_LINE_LIMIT, problems);
      if (!speaker.exchanges.some((exchange) => exchange.action === 'Pause')) {
        problems.push('Pause was not sent');
      }
      const logs = getLogs().map((entry) => entry.message).join('\n');
      assertTextBounded('pause debug log', logs, LOG_RESPONSE_LIMIT, problems);
      for (const entry of getLogs()) {
        if (entry.message.length > LOG_LINE_LIMIT || entry.raw.length > LOG_LINE_LIMIT) {
          problems.push(`pause log entry length ${entry.message.length}`);
          break;
        }
      }
      assertExchangesCapped(speaker.exchanges, problems);
      await finish(problems, []);
    } finally {
      console.log = originalLog;
      console.error = originalError;
      await speaker.close();
      fs.rmSync(logFilePath(), { force: true });
    }
  }, 30000);
});

describe('speaker response bounds', () => {
  it('places the tail marker beyond the accepted read ceiling', () => {
    expect(TAIL_OFFSET).toBeGreaterThan(READ_CEILING);
    expect(SPEAKER_BODY.length).toBe(BODY_BYTES);
    expect(SPEAKER_BODY.toString('utf8', TAIL_OFFSET, TAIL_OFFSET + TAIL_MARKER.length)).toBe(TAIL_MARKER);
    expect(SPEAKER_BODY.toString('utf8', 0, PREFIX_MARKER.length)).not.toBe(PREFIX_MARKER);
    expect(SPEAKER_BODY.includes(Buffer.from(PREFIX_MARKER))).toBe(true);
  });
});
