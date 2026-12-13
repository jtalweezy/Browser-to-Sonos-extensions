/**
 * Speakers that were started must be stopped when playback is pointed at a
 * different device and when the capture session ends. A speaker that was
 * dropped from the active set must not keep its HTTP stream, and audio
 * written by a later capture socket must not reach it.
 *
 * The UniFi adapter also replaces its device list in connect(), but
 * discover() returns no devices and play() does not send audio, so the
 * control API never reaches it. pause() is not registered on the API.
 */
import { ChildProcess, spawn, spawnSync } from 'child_process';
import { existsSync } from 'fs';
import * as dgram from 'dgram';
import * as http from 'http';
import * as path from 'path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';

function companionRoot(): string {
  const candidates = [process.cwd(), path.resolve(process.cwd(), 'companion-server')];
  for (const candidate of candidates) {
    if (existsSync(path.join(candidate, 'src', 'index.ts'))) return candidate;
  }
  throw new Error('Cannot find the companion server from ' + process.cwd());
}

const ROOT = companionRoot();
const SPEAKER_A = '127.0.0.1';
const SPEAKER_B = '127.0.0.2';
const SOAP_PORT = 1400;
const API_PORT = 13000;
const WS_PORT = 18765;
const STREAM_PORT = 18000;
const SSDP_MULTICAST = '239.255.255.250';
const SSDP_PORT = 1900;

interface SoapCall {
  ip: string;
  action: string;
}

interface SpeakerStream {
  bytes: number;
  request: http.ClientRequest;
  closed: boolean;
}

const calls: SoapCall[] = [];
const streams = new Map<string, SpeakerStream>();
const rejectUri = new Set<string>();
const sockets: WebSocket[] = [];

let webm: Buffer = Buffer.alloc(0);
let soapServer: http.Server | null = null;
let discovery: dgram.Socket | null = null;
let companion: ChildProcess | null = null;
let serverLogs = '';

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizeIp(address: string | undefined): string {
  if (!address) return '';
  if (address.startsWith('::ffff:')) return address.slice('::ffff:'.length);
  return address;
}

function deviceId(ip: string): string {
  return `${ip}:${SOAP_PORT}`;
}

function stopsAfterPlay(ip: string): number {
  const mine = calls.filter((call) => call.ip === ip);
  const playAt = mine.findIndex((call) => call.action === 'Play');
  if (playAt < 0) return 0;
  return mine.slice(playAt + 1).filter((call) => call.action === 'Stop').length;
}

function endSpeakerStream(ip: string): void {
  const session = streams.get(ip);
  if (!session || session.closed) return;
  session.closed = true;
  session.request.destroy();
}

function soapBody(action: string, inner: string): string {
  return [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/">',
    '<s:Body>',
    `<u:${action}Response xmlns:u="urn:schemas-upnp-org:service:AVTransport:1">`,
    inner,
    `</u:${action}Response>`,
    '</s:Body>',
    '</s:Envelope>'
  ].join('');
}

function sendXml(res: http.ServerResponse, status: number, body: string): void {
  res.writeHead(status, {
    'Content-Type': 'text/xml; charset="utf-8"',
    'Content-Length': Buffer.byteLength(body),
    Connection: 'close'
  });
  res.end(body);
}

function startSoapServer(): Promise<void> {
  soapServer = http.createServer((req, res) => {
    const ip = normalizeIp(req.socket.localAddress);
    req.on('data', () => {});
    req.on('end', () => {
      const pathName = req.url || '';
      if (pathName.startsWith('/DeviceProperties/')) {
        sendXml(res, 200, '<CurrentZoneName>Room</CurrentZoneName>');
        return;
      }
      if (pathName.startsWith('/ZoneGroupTopology/')) {
        sendXml(res, 500, '<error>no topology</error>');
        return;
      }
      if (pathName === '/status/info') {
        const body = JSON.stringify({ roomName: 'Room' });
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
          Connection: 'close'
        });
        res.end(body);
        return;
      }
      if (!pathName.startsWith('/MediaRenderer/AVTransport/')) {
        res.writeHead(404);
        res.end();
        return;
      }

      const header = String(req.headers.soapaction || '');
      const match = header.match(/#([A-Za-z0-9]+)/);
      const action = match ? match[1] : '';
      calls.push({ ip, action });
      if (action === 'Stop' && calls.some((call) => call.ip === ip && call.action === 'Play')) {
        endSpeakerStream(ip);
      }

      const refuse =
        rejectUri.has(ip) &&
        (action === 'SetAVTransportURI' || action === 'AddURIToQueue');
      if (refuse) {
        sendXml(res, 500, '<error>refused</error>');
        return;
      }
      if (action === 'GetTransportInfo') {
        sendXml(
          res,
          200,
          soapBody(action, '<CurrentTransportState>PLAYING</CurrentTransportState>')
        );
        return;
      }
      if (action === 'GetMediaInfo') {
        sendXml(
          res,
          200,
          soapBody(
            action,
            '<CurrentURI>stream</CurrentURI><NrTracks>1</NrTracks><MediaDuration>0:00:00</MediaDuration>'
          )
        );
        return;
      }
      sendXml(res, 200, soapBody(action || 'Action', ''));
    });
  });

  return new Promise((resolve, reject) => {
    soapServer!.once('error', reject);
    soapServer!.listen(SOAP_PORT, '0.0.0.0', () => resolve());
  });
}

function startDiscovery(): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    discovery = socket;
    socket.once('error', reject);
    socket.on('message', (msg, rinfo) => {
      if (!msg.toString().includes('M-SEARCH')) return;
      for (const ip of [SPEAKER_A, SPEAKER_B]) {
        const body = [
          'HTTP/1.1 200 OK',
          'CACHE-CONTROL: max-age=1800',
          'EXT:',
          'ST: urn:schemas-upnp-org:device:ZonePlayer:1',
          `USN: uuid:${ip}`,
          `LOCATION: http://${ip}:${SOAP_PORT}/xml/device_description.xml`,
          '',
          ''
        ].join('\r\n');
        socket.send(body, rinfo.port, rinfo.address);
      }
    });
    socket.bind(SSDP_PORT, () => {
      socket.addMembership(SSDP_MULTICAST);
      resolve();
    });
  });
}

function openSpeakerStream(ip: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const request = http.get(
      `http://127.0.0.1:${STREAM_PORT}/stream.mp3`,
      (response) => {
        response.on('data', (chunk: Buffer) => {
          const session = streams.get(ip);
          if (session && !session.closed) session.bytes += chunk.length;
        });
        resolve();
      }
    );
    const session: SpeakerStream = { bytes: 0, request, closed: false };
    streams.set(ip, session);
    request.on('error', () => {
      if (!session.closed) reject(new Error(`stream connection to ${ip} failed`));
    });
  });
}

async function post(
  pathName: string,
  body?: unknown
): Promise<{ status: number; json: unknown }> {
  const response = await fetch(`http://127.0.0.1:${API_PORT}${pathName}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const text = await response.text();
  let json: unknown = {};
  if (text) {
    try {
      json = JSON.parse(text) as unknown;
    } catch {
      json = { raw: text };
    }
  }
  return { status: response.status, json };
}

function openAudioSocket(): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(`ws://127.0.0.1:${WS_PORT}`);
    sockets.push(socket);
    socket.once('open', () => resolve(socket));
    socket.once('error', reject);
  });
}

function spawnCompanion(): ChildProcess {
  serverLogs = '';
  const tsNode = path.join(ROOT, 'node_modules', 'ts-node', 'dist', 'bin.js');
  const child = spawn(process.execPath, [tsNode, '--transpile-only', 'src/index.ts'], {
    cwd: ROOT,
    env: {
      ...process.env,
      API_PORT: String(API_PORT),
      WS_PORT: String(WS_PORT),
      HTTP_STREAM_PORT: String(STREAM_PORT),
      STREAM_HOST: '127.0.0.1'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  const append = (chunk: Buffer): void => {
    serverLogs += chunk.toString();
  };
  child.stdout?.on('data', append);
  child.stderr?.on('data', append);
  return child;
}

async function waitForCompanion(child: ChildProcess): Promise<void> {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    if (
      serverLogs.includes(`API server on port ${API_PORT}`) &&
      serverLogs.includes(`HTTP stream server on port ${STREAM_PORT}`)
    ) {
      return;
    }
    if (child.exitCode !== null) {
      throw new Error(`companion exited early\n${serverLogs}`);
    }
    await delay(50);
  }
  throw new Error(`companion did not become ready\n${serverLogs}`);
}

async function stopCompanion(child: ChildProcess | null): Promise<void> {
  if (!child || child.exitCode !== null) return;
  child.kill('SIGTERM');
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      if (child.exitCode === null) child.kill('SIGKILL');
      resolve();
    }, 3000);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

async function expectSpeakerStoppedAndSilent(ip: string, sender: WebSocket): Promise<void> {
  const session = streams.get(ip);
  const before = session?.bytes ?? 0;
  const alreadyClosed = session?.closed ?? true;
  expect(sender.readyState, 'capture socket closed before the stopped speaker could be checked').toBe(
    WebSocket.OPEN
  );
  sender.send(webm);
  let after = before;
  const deadline = Date.now() + (alreadyClosed ? 1500 : 8000);
  while (Date.now() < deadline) {
    await delay(200);
    after = streams.get(ip)?.bytes ?? 0;
    if (!alreadyClosed && after > before) break;
  }
  const problems: string[] = [];
  if (stopsAfterPlay(ip) < 1) {
    problems.push(`speaker ${ip} was still playing; calls=${JSON.stringify(calls)}`);
  }
  if (after > before) {
    problems.push(
      `speaker ${ip} received ${after - before} more stream bytes after the session ended (already had ${before})`
    );
  }
  expect(problems).toEqual([]);
}

describe('playback targets stay stopped after the active speaker set changes', () => {
  beforeAll(async () => {
    const encoded = spawnSync(
      'ffmpeg',
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-f',
        'lavfi',
        '-i',
        'anullsrc=r=44100:cl=stereo',
        '-t',
        '0.4',
        '-c:a',
        'libopus',
        '-f',
        'webm',
        'pipe:1'
      ],
      { maxBuffer: 8 * 1024 * 1024 }
    );
    if (encoded.status !== 0 || !encoded.stdout || encoded.stdout.length === 0) {
      throw new Error(`ffmpeg could not build a capture payload: ${encoded.stderr.toString()}`);
    }
    webm = encoded.stdout;
    await startSoapServer();
    await startDiscovery();
  });

  afterAll(async () => {
    await stopCompanion(companion);
    if (discovery) {
      discovery.close();
      discovery = null;
    }
    if (soapServer) {
      await new Promise<void>((resolve) => soapServer!.close(() => resolve()));
      soapServer = null;
    }
  });

  beforeEach(async () => {
    calls.length = 0;
    rejectUri.clear();
    for (const session of streams.values()) {
      session.closed = true;
      session.request.destroy();
    }
    streams.clear();
    companion = spawnCompanion();
    await waitForCompanion(companion);
  });

  afterEach(async () => {
    for (const socket of sockets) {
      if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) {
        socket.close();
      }
    }
    sockets.length = 0;
    for (const session of streams.values()) {
      session.closed = true;
      session.request.destroy();
    }
    streams.clear();
    await stopCompanion(companion);
    companion = null;
  });

  it(
    'stops the original speaker and delivers no later audio after a second target is started',
    async () => {
      const user = await openAudioSocket();
      const attacker = await openAudioSocket();
      const started = await post('/api/stream/start', { deviceIds: [deviceId(SPEAKER_A)] });
      expect(started.status, JSON.stringify(started.json)).toBe(200);
      expect(calls.some((call) => call.ip === SPEAKER_A && call.action === 'Play')).toBe(true);
      await openSpeakerStream(SPEAKER_A);

      await post('/api/stream/start', { deviceIds: [deviceId(SPEAKER_B)] });
      const stopped = await post('/api/stream/stop');
      expect(stopped.status).toBe(200);
      user.close();

      await expectSpeakerStoppedAndSilent(SPEAKER_A, attacker);
    },
    120000
  );

  it(
    'stops every speaker removed from the active set when playback is started again',
    async () => {
      await openAudioSocket();
      const attacker = await openAudioSocket();
      const started = await post('/api/stream/start', {
        deviceIds: [deviceId(SPEAKER_A), deviceId(SPEAKER_B)]
      });
      expect(started.status, JSON.stringify(started.json)).toBe(200);
      expect(calls.some((call) => call.ip === SPEAKER_A && call.action === 'Play')).toBe(true);
      await openSpeakerStream(SPEAKER_A);

      await post('/api/stream/start', { deviceIds: [deviceId(SPEAKER_B)] });
      const stopped = await post('/api/stream/stop');
      expect(stopped.status).toBe(200);

      expect(stopsAfterPlay(SPEAKER_B), JSON.stringify(calls)).toBeGreaterThan(0);
      await expectSpeakerStoppedAndSilent(SPEAKER_A, attacker);
    },
    150000
  );

  it(
    'still stops the original speaker when the replacement target never starts playing',
    async () => {
      const user = await openAudioSocket();
      const attacker = await openAudioSocket();
      const started = await post('/api/stream/start', { deviceIds: [deviceId(SPEAKER_A)] });
      expect(started.status, JSON.stringify(started.json)).toBe(200);
      expect(calls.some((call) => call.ip === SPEAKER_A && call.action === 'Play')).toBe(true);
      await openSpeakerStream(SPEAKER_A);

      rejectUri.add(SPEAKER_B);
      await post('/api/stream/start', { deviceIds: [deviceId(SPEAKER_B)] });
      const stopped = await post('/api/stream/stop');
      expect(stopped.status).toBe(200);
      user.close();

      await expectSpeakerStoppedAndSilent(SPEAKER_A, attacker);
    },
    120000
  );

  it(
    'stops speakers dropped from the active set when the last capture socket closes',
    async () => {
      const user = await openAudioSocket();
      const started = await post('/api/stream/start', { deviceIds: [deviceId(SPEAKER_A)] });
      expect(started.status, JSON.stringify(started.json)).toBe(200);
      expect(calls.some((call) => call.ip === SPEAKER_A && call.action === 'Play')).toBe(true);
      await openSpeakerStream(SPEAKER_A);
      await post('/api/stream/start', { deviceIds: [deviceId(SPEAKER_B)] });

      user.close();
      const deadline = Date.now() + 12000;
      while (
        Date.now() < deadline &&
        stopsAfterPlay(SPEAKER_B) === 0 &&
        !streams.get(SPEAKER_A)?.closed
      ) {
        await delay(200);
      }

      const attacker = await openAudioSocket();
      await expectSpeakerStoppedAndSilent(SPEAKER_A, attacker);
    },
    120000
  );
});
