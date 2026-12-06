/**
 * Spec for playback-start limits.
 *
 * These tests exercise POST /api/stream/start against the real companion
 * process: an unauthenticated WebSocket plus SSDP discovery that points at a
 * local speaker. They fail while one start may run the format/play retry loop
 * with long speaker timeouts, and while overlapping starts are all admitted.
 *
 * A fix should:
 * - admit only one playback start at a time, and reject the rest before they
 *   open a speaker connection
 * - finish the admitted start within OVERALL_DEADLINE_MS
 * - stop waiting on a speaker that does not answer within SPEAKER_HOLD_MS
 * - leave the API able to accept a new connection during a burst of starts
 */
import { execFileSync, spawn, type ChildProcess } from 'child_process';
import dgram from 'dgram';
import fs from 'fs';
import http from 'http';
import net from 'net';
import path from 'path';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';

const SERVER_ROOT = path.join(__dirname, '..', '..');
const SPEAKER_PORT = 1400;
const SSDP_PORT = 1900;
const SSDP_ADDRESS = '239.255.255.250';
const DEVICE_ID = '127.0.0.1:1400';

const OVERALL_DEADLINE_MS = 10_000;
const SPEAKER_HOLD_MS = 2_000;
const REJECT_WITHIN_MS = 2_000;
const BURST_SIZE = 6;
const EXHAUST_BURST = 16;

const SOAP_OK = [
  '<?xml version="1.0" encoding="utf-8"?>',
  '<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/">',
  '<s:Body>',
  '<u:Response xmlns:u="urn:schemas-upnp-org:service:AVTransport:1">',
  '<CurrentTransportState>STOPPED</CurrentTransportState>',
  '<CurrentZoneName>Den</CurrentZoneName>',
  '</u:Response>',
  '</s:Body>',
  '</s:Envelope>'
].join('');

interface SpeakerHit {
  url: string;
  openedAt: number;
  closedAt?: number;
}

interface Speaker {
  hits: SpeakerHit[];
  close: () => Promise<void>;
}

interface Companion {
  apiPort: number;
  wsPort: number;
  child: ChildProcess;
  readLog: () => string;
  close: () => Promise<void>;
}

type StartResult =
  | { status: number; body: string; ms: number }
  | { timeout: true; ms: number };

function isTimeout(result: StartResult | { timeout: true }): boolean {
  return 'timeout' in result && result.timeout === true;
}

const companions: Companion[] = [];
const speakers: Speaker[] = [];
const ssdpSockets: dgram.Socket[] = [];

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await sleep(20);
  }
  return predicate();
}

function reservedPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      if (!address || typeof address === 'string') {
        probe.close();
        reject(new Error('expected a TCP port'));
        return;
      }
      const port = address.port;
      probe.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function compileServer(): void {
  const tsc = path.join(SERVER_ROOT, 'node_modules', 'typescript', 'lib', 'tsc.js');
  execFileSync(process.execPath, [tsc, '-p', path.join(SERVER_ROOT, 'tsconfig.json')], {
    cwd: SERVER_ROOT,
    stdio: 'inherit'
  });
}

function startSsdp(): Promise<void> {
  const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
  ssdpSockets.push(socket);
  socket.on('message', (msg, rinfo) => {
    if (!msg.toString().includes('M-SEARCH')) return;
    const body = [
      'HTTP/1.1 200 OK',
      `LOCATION: http://127.0.0.1:${SPEAKER_PORT}/xml/device_description.xml`,
      'ST: urn:schemas-upnp-org:device:ZonePlayer:1',
      'USN: uuid:playback-start-dos-test',
      '',
      ''
    ].join('\r\n');
    socket.send(body, rinfo.port, rinfo.address);
  });
  return new Promise((resolve, reject) => {
    socket.once('error', reject);
    socket.bind(SSDP_PORT, () => {
      try {
        socket.addMembership(SSDP_ADDRESS);
        resolve();
      } catch (err) {
        reject(err);
      }
    });
  });
}

function startSpeaker(mode: 'hang-av' | 'never-playing'): Promise<Speaker> {
  const hits: SpeakerHit[] = [];
  const server = http.createServer((req, res) => {
    const hit: SpeakerHit = { url: req.url || '', openedAt: Date.now() };
    hits.push(hit);
    req.socket.on('close', () => {
      hit.closedAt = Date.now();
    });
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const hangControl = mode === 'hang-av' && hit.url.includes('AVTransport');
      if (hangControl) return;
      const payload = hit.url.includes('/status/')
        ? JSON.stringify({ roomName: 'Den' })
        : SOAP_OK;
      res.writeHead(200, {
        'Content-Type': 'text/xml; charset=utf-8',
        'Content-Length': Buffer.byteLength(payload)
      });
      res.end(payload);
    });
  });
  server.requestTimeout = 0;
  server.headersTimeout = 0;
  server.timeout = 0;
  const speaker: Speaker = {
    hits,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
      })
  };
  speakers.push(speaker);
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(SPEAKER_PORT, '127.0.0.1', () => resolve(speaker));
  });
}

async function startCompanion(ulimit: number): Promise<Companion> {
  const apiPort = await reservedPort();
  const wsPort = await reservedPort();
  const streamPort = await reservedPort();
  const child = spawn(
    'bash',
    ['-c', `ulimit -n ${ulimit}; exec ${JSON.stringify(process.execPath)} dist/index.js`],
    {
      cwd: SERVER_ROOT,
      detached: true,
      env: {
        ...process.env,
        API_PORT: String(apiPort),
        WS_PORT: String(wsPort),
        HTTP_STREAM_PORT: String(streamPort)
      },
      stdio: ['ignore', 'pipe', 'pipe']
    }
  );
  let log = '';
  child.stdout?.on('data', (chunk: Buffer) => {
    log += chunk.toString();
  });
  child.stderr?.on('data', (chunk: Buffer) => {
    log += chunk.toString();
  });
  const companion: Companion = {
    apiPort,
    wsPort,
    child,
    readLog: () => log,
    close: () => stopProcess(child)
  };
  companions.push(companion);
  const ready = await new Promise<boolean>((resolve) => {
    const timer = setInterval(() => {
      if (log.includes('API server on port')) {
        clearInterval(timer);
        resolve(true);
      }
    }, 30);
    setTimeout(() => {
      clearInterval(timer);
      resolve(false);
    }, 8_000);
  });
  if (!ready) {
    throw new Error(`companion did not start: ${log.slice(-500)}`);
  }
  return companion;
}

function stopProcess(child: ChildProcess): Promise<void> {
  return new Promise((resolve) => {
    if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) {
      resolve();
      return;
    }
    const timer = setTimeout(() => resolve(), 1_000);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      try {
        child.kill('SIGKILL');
      } catch {
        clearTimeout(timer);
        resolve();
      }
    }
  });
}

async function openAudioSocket(companion: Companion): Promise<WebSocket> {
  const ws = new WebSocket(`ws://127.0.0.1:${companion.wsPort}`);
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('websocket open timed out')), 3_000);
    ws.once('open', () => {
      clearTimeout(timer);
      resolve();
    });
    ws.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
  await sleep(200);
  if (ws.readyState !== WebSocket.OPEN) {
    throw new Error('audio websocket closed before start');
  }
  return ws;
}

function postStart(
  apiPort: number,
  deviceIds: string[]
): { promise: Promise<StartResult>; abort: () => void } {
  const started = Date.now();
  let request: http.ClientRequest | undefined;
  const promise = new Promise<StartResult>(
    (resolve) => {
      request = http.request(
        {
          hostname: '127.0.0.1',
          port: apiPort,
          path: '/api/stream/start',
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Connection: 'close'
          }
        },
        (res) => {
          const parts: Buffer[] = [];
          res.on('data', (chunk: Buffer) => parts.push(chunk));
          res.on('end', () => {
            resolve({
              status: res.statusCode || 0,
              body: Buffer.concat(parts).toString(),
              ms: Date.now() - started
            });
          });
        }
      );
      request.on('error', () => {
        resolve({ timeout: true, ms: Date.now() - started });
      });
      request.write(JSON.stringify({ deviceIds }));
      request.end();
    }
  );
  return {
    promise,
    abort: () => request?.destroy()
  };
}

async function healthStatus(apiPort: number): Promise<number | string> {
  return new Promise((resolve) => {
    const request = http.get(
      { hostname: '127.0.0.1', port: apiPort, path: '/api/health', timeout: 1_000 },
      (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode || 0));
      }
    );
    request.on('error', (err: NodeJS.ErrnoException) => resolve(err.code || err.message));
    request.setTimeout(1_000, () => {
      request.destroy();
      resolve('timeout');
    });
  });
}

function fdCount(child: ChildProcess): number {
  if (child.pid === undefined) return -1;
  return fs.readdirSync(`/proc/${child.pid}/fd`).length;
}

function avHits(speaker: Speaker): SpeakerHit[] {
  return speaker.hits.filter((hit) => hit.url.includes('AVTransport'));
}

async function closeAll(): Promise<void> {
  const closing = companions.splice(0).map((companion) => companion.close());
  await Promise.all(closing);
  await Promise.all(speakers.splice(0).map((speaker) => speaker.close()));
  for (const socket of ssdpSockets.splice(0)) {
    socket.close();
  }
  await sleep(50);
}

describe('playback start resource limits', () => {
  beforeAll(() => {
    compileServer();
  }, 60_000);

  afterEach(async () => {
    await closeAll();
  });

  it('rejects a second start while the first is still talking to the speaker', async () => {
    await startSsdp();
    const speaker = await startSpeaker('hang-av');
    const companion = await startCompanion(1024);
    const ws = await openAudioSocket(companion);
    const started = postStart(companion.apiPort, [DEVICE_ID]);
    const sawSpeaker = await waitFor(() => speaker.hits.length >= 1, 3_000);
    expect(sawSpeaker, companion.readLog().slice(-400)).toBe(true);
    const hitsWhenBusy = speaker.hits.length;

    const second = postStart(companion.apiPort, [DEVICE_ID]);
    const secondResult = await Promise.race([
      second.promise,
      sleep(REJECT_WITHIN_MS).then(() => ({ timeout: true as const, ms: REJECT_WITHIN_MS }))
    ]);

    expect(isTimeout(secondResult), companion.readLog().slice(-400)).toBe(false);
    if (!isTimeout(secondResult) && 'status' in secondResult) {
      expect(secondResult.status).toBeGreaterThanOrEqual(400);
    }
    expect(speaker.hits.length).toBe(hitsWhenBusy);
    ws.terminate();
    started.abort();
    second.abort();
  }, 30_000);

  it('rejects every start past the first in a simultaneous burst', async () => {
    await startSsdp();
    const speaker = await startSpeaker('hang-av');
    const companion = await startCompanion(1024);
    const ws = await openAudioSocket(companion);
    const burst = Array.from({ length: BURST_SIZE }, () => postStart(companion.apiPort, [DEVICE_ID]));
    await sleep(REJECT_WITHIN_MS);
    const burstResults = await Promise.all(
      burst.map((entry) =>
        Promise.race([
          entry.promise,
          sleep(50).then(() => ({ timeout: true as const, ms: REJECT_WITHIN_MS }))
        ])
      )
    );
    const rejected = burstResults.filter((result) => !isTimeout(result) && 'status' in result && result.status >= 400);
    expect(rejected.length, companion.readLog().slice(-400)).toBeGreaterThanOrEqual(BURST_SIZE - 1);
    expect(speaker.hits.length).toBeGreaterThanOrEqual(1);
    expect(speaker.hits.length).toBeLessThanOrEqual(2);
    ws.terminate();
    for (const entry of burst) entry.abort();
  }, 30_000);

  it('answers a start within a short deadline when the speaker never reports PLAYING', async () => {
    await startSsdp();
    const speaker = await startSpeaker('never-playing');
    const companion = await startCompanion(1024);
    const ws = await openAudioSocket(companion);
    const started = postStart(companion.apiPort, [DEVICE_ID]);
    const result = await Promise.race([
      started.promise,
      sleep(OVERALL_DEADLINE_MS).then(() => ({ timeout: true as const }))
    ]);

    expect(avHits(speaker).length, companion.readLog().slice(-500)).toBeGreaterThan(0);
    expect(isTimeout(result), 'playback start held the client past the overall deadline').toBe(false);
    const avAfter = avHits(speaker).length;
    const activeAfterResponse = avHits(speaker).filter((hit) => hit.closedAt === undefined).length;
    await sleep(1_500);
    expect(avHits(speaker).filter((hit) => hit.closedAt === undefined).length).toBe(0);
    expect(avHits(speaker).length).toBe(avAfter);
    expect(activeAfterResponse).toBe(0);
    ws.terminate();
    started.abort();
  }, 30_000);

  it('drops a speaker connection that never answers within one short timeout', async () => {
    await startSsdp();
    const speaker = await startSpeaker('hang-av');
    const companion = await startCompanion(1024);
    const ws = await openAudioSocket(companion);
    const started = postStart(companion.apiPort, [DEVICE_ID]);
    const result = await Promise.race([
      started.promise,
      sleep(OVERALL_DEADLINE_MS).then(() => ({ timeout: true as const }))
    ]);

    const av = avHits(speaker);
    expect(av.length, companion.readLog().slice(-500)).toBeGreaterThan(0);
    const now = Date.now();
    const heldTooLong = av.filter((hit) => {
      const closedAt = hit.closedAt ?? now;
      return closedAt - hit.openedAt > SPEAKER_HOLD_MS;
    });
    expect(heldTooLong).toEqual([]);
    expect(isTimeout(result)).toBe(false);
    await sleep(SPEAKER_HOLD_MS);
    const stillOpen = avHits(speaker).filter((hit) => hit.closedAt === undefined);
    expect(stillOpen).toEqual([]);
    ws.terminate();
    started.abort();
  }, 30_000);

  it('keeps accepting new API connections while many starts are in flight', async () => {
    await startSsdp();
    const speaker = await startSpeaker('hang-av');
    const probe = await startCompanion(1024);
    const probeSocket = await openAudioSocket(probe);
    const baseFds = fdCount(probe.child);
    probeSocket.terminate();
    await probe.close();
    expect(baseFds).toBeGreaterThan(0);

    const ulimit = baseFds + EXHAUST_BURST + 8;
    const companion = await startCompanion(ulimit);
    const ws = await openAudioSocket(companion);
    expect(await healthStatus(companion.apiPort)).toBe(200);

    const burst = Array.from({ length: EXHAUST_BURST }, () =>
      postStart(companion.apiPort, [DEVICE_ID])
    );
    await sleep(1_000);
    const during = await healthStatus(companion.apiPort);
    expect(during, `fds in use during burst; log=${companion.readLog().slice(-300)}`).toBe(200);
    expect(speaker.hits.length).toBeGreaterThanOrEqual(1);
    expect(speaker.hits.length).toBeLessThanOrEqual(2);
    ws.terminate();
    for (const entry of burst) entry.abort();
  }, 30_000);
});
