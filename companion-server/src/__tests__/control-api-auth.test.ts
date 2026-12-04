/**
 * Authorization spec for the companion control API.
 *
 * These tests exercise the HTTP server started by src/index.ts. They fail while
 * that server accepts unauthenticated speaker control and information disclosure,
 * and they pass once the control API requires the extension secret, binds to
 * loopback, and stops granting cross-origin reads.
 *
 * Contract the fixed server must implement:
 * - COMPANION_API_TOKEN is the shared secret (tests set an obvious placeholder).
 * - Clients send it as: Authorization: Bearer <COMPANION_API_TOKEN>
 * - The comparison is exact. A missing, wrong, or superstring token is rejected.
 * - Rejected control calls use status 401 or 403, do not disclose speaker or log
 *   data, and do not call adapter discovery or speaker control first.
 * - The API listener accepts connections on 127.0.0.1 only.
 * - Responses do not send Access-Control-Allow-Origin: * and do not reflect an
 *   arbitrary Origin or grant private-network access to one.
 * - The audio stream port stays reachable by speakers and does not serve control.
 *
 * Run:
 *   cd companion-server && npx vitest run src/__tests__/control-api-auth.test.ts
 *
 * Adapter pause() has no HTTP route, so these tests do not cover pause.
 * The WebSocket audio port is left open by an attacker in the start test; the
 * HTTP secret must still be required. A separate WebSocket credential is not
 * specified here.
 */
import { spawn, type ChildProcess } from 'child_process';
import * as dgram from 'dgram';
import * as fs from 'fs';
import * as http from 'http';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';

const TOKEN = 'test-companion-token';
const EVIL_ORIGIN = 'https://evil.example';
const SPEAKER_PORT = 1400;
const DEVICE_ID = '127.0.0.1:1400';
const OTHER_DEVICE_ID = '127.0.0.2:1400';
const SPEAKER_ERROR = 'speaker-error-text-402';
const ROOM_NAME = 'Living Room';

interface SpeakerHit {
  method: string;
  path: string;
  action: string | null;
  localAddress: string;
  body: string;
}

interface Companion {
  child: ChildProcess;
  apiPort: number;
  wsPort: number;
  streamPort: number;
  logs: string;
}

const hits: SpeakerHit[] = [];
const childPids = new Set<number>();
let speaker: http.Server | null = null;
let ssdp: dgram.Socket | null = null;
let scanTimer: ReturnType<typeof setInterval> | null = null;
let nextPort = 21000;

function ssdpPacket(location: string, usn: string): Buffer {
  return Buffer.from(
    [
      'HTTP/1.1 200 OK',
      'CACHE-CONTROL: max-age=1800',
      `LOCATION: ${location}`,
      'ST: urn:schemas-upnp-org:device:ZonePlayer:1',
      `USN: ${usn}`,
      '',
      ''
    ].join('\r\n')
  );
}

const SSDP_RESPONSES = [
  ssdpPacket('http://127.0.0.1:1400/xml/device_description.xml', 'uuid:test-speaker-a'),
  ssdpPacket('http://127.0.0.2:1400/xml/device_description.xml', 'uuid:test-speaker-b')
];

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function lanIpv4(): string[] {
  const addresses: string[] = [];
  const interfaces = os.networkInterfaces();
  for (const name of Object.keys(interfaces)) {
    const entries = interfaces[name];
    if (!entries) continue;
    for (const entry of entries) {
      const family = entry.family as string | number;
      const isIpv4 = family === 'IPv4' || family === 4;
      if (isIpv4 && !entry.internal) {
        addresses.push(entry.address);
      }
    }
  }
  return addresses;
}

function connectTcp(host: string, port: number, timeoutMs = 800): Promise<'open' | 'closed'> {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    let done = false;
    const finish = (value: 'open' | 'closed') => {
      if (done) return;
      done = true;
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(timeoutMs);
    socket.on('connect', () => finish('open'));
    socket.on('timeout', () => finish('closed'));
    socket.on('error', () => finish('closed'));
  });
}

interface HttpResult {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

function request(
  port: number,
  method: string,
  requestPath: string,
  opts?: {
    token?: string | null;
    origin?: string;
    body?: string;
    contentType?: string;
    host?: string;
    timeoutMs?: number;
  }
): Promise<HttpResult> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = {};
    if (opts?.token) {
      headers.Authorization = `Bearer ${opts.token}`;
    }
    if (opts?.origin) {
      headers.Origin = opts.origin;
    }
    if (opts?.body !== undefined) {
      headers['Content-Type'] = opts.contentType || 'application/json';
      headers['Content-Length'] = String(Buffer.byteLength(opts.body));
    }
    const req = http.request(
      {
        host: opts?.host || '127.0.0.1',
        port,
        method,
        path: requestPath,
        headers
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            status: res.statusCode || 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8')
          });
        });
      }
    );
    req.on('error', reject);
    req.setTimeout(opts?.timeoutMs ?? 20000, () => {
      req.destroy(new Error(`timeout ${method} ${requestPath}`));
    });
    if (opts?.body !== undefined) {
      req.write(opts.body);
    }
    req.end();
  });
}

function expectRejected(result: HttpResult, label: string): void {
  expect(
    [401, 403],
    `${label} must reject unauthenticated callers, got ${result.status} body ${result.body.slice(0, 300)}`
  ).toContain(result.status);
}

function expectNoCrossOriginRead(headers: http.IncomingHttpHeaders, label: string): void {
  const allow = headers['access-control-allow-origin'];
  const allowValue = Array.isArray(allow) ? allow.join(',') : allow || '';
  expect(allowValue, `${label} must not allow every origin`).not.toBe('*');
  expect(allowValue.toLowerCase(), `${label} must not reflect an arbitrary origin`).not.toBe(
    EVIL_ORIGIN
  );
  const priv = headers['access-control-allow-private-network'];
  const privValue = (Array.isArray(priv) ? priv.join(',') : priv || '').toLowerCase();
  expect(privValue, `${label} must not opt into private-network browser access`).not.toBe('true');
}

function normalizeAddress(address: string | undefined): string {
  if (!address) return '';
  return address.replace(/^::ffff:/, '');
}

function soapEnvelope(inner: string): string {
  return (
    '<?xml version="1.0"?>' +
    '<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/">' +
    '<s:Body>' +
    inner +
    '</s:Body></s:Envelope>'
  );
}

function startSpeaker(): Promise<void> {
  hits.length = 0;
  let transportPlaying = false;
  speaker = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      const actionMatch = body.match(/<u:([A-Za-z0-9]+)/);
      const action = actionMatch ? actionMatch[1] : null;
      hits.push({
        method: req.method || '',
        path: req.url || '',
        action,
        localAddress: normalizeAddress(req.socket.localAddress),
        body
      });

      if ((req.url || '').startsWith('/DeviceProperties/Control')) {
        res.writeHead(200, { 'Content-Type': 'text/xml' });
        res.end(
          soapEnvelope(
            `<u:GetZoneAttributesResponse><CurrentZoneName>${ROOM_NAME}</CurrentZoneName></u:GetZoneAttributesResponse>`
          )
        );
        return;
      }
      if (req.url === '/status/info') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ roomName: ROOM_NAME }));
        return;
      }
      if (action === 'GetTransportInfo') {
        const state = transportPlaying ? 'PLAYING' : 'STOPPED';
        res.writeHead(200, { 'Content-Type': 'text/xml' });
        res.end(
          soapEnvelope(
            `<u:GetTransportInfoResponse><CurrentTransportState>${state}</CurrentTransportState></u:GetTransportInfoResponse>`
          )
        );
        return;
      }
      if (action === 'GetMediaInfo') {
        res.writeHead(200, { 'Content-Type': 'text/xml' });
        res.end(
          soapEnvelope(
            '<u:GetMediaInfoResponse><CurrentURI></CurrentURI><NrTracks>0</NrTracks><MediaDuration></MediaDuration></u:GetMediaInfoResponse>'
          )
        );
        return;
      }
      if (action === 'Play') {
        transportPlaying = true;
        res.writeHead(200, { 'Content-Type': 'text/xml' });
        res.end(soapEnvelope('<u:PlayResponse></u:PlayResponse>'));
        return;
      }
      if (action === 'Stop') {
        transportPlaying = false;
        res.writeHead(500, { 'Content-Type': 'text/xml' });
        res.end(SPEAKER_ERROR);
        return;
      }
      if (action === 'SetAVTransportURI' || action === 'AddURIToQueue') {
        res.writeHead(200, { 'Content-Type': 'text/xml' });
        res.end(soapEnvelope(`<u:${action}Response></u:${action}Response>`));
        return;
      }
      res.writeHead(500, { 'Content-Type': 'text/xml' });
      res.end('no-zone-group');
    });
  });
  return new Promise((resolve, reject) => {
    speaker?.once('error', reject);
    speaker?.listen(SPEAKER_PORT, '0.0.0.0', () => resolve());
  });
}

function udpPorts(pid: number): number[] {
  const file = `/proc/${pid}/net/udp`;
  if (!fs.existsSync(file)) return [];
  const ports: number[] = [];
  const lines = fs.readFileSync(file, 'utf8').split('\n').slice(1);
  for (const line of lines) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 2) continue;
    const portHex = parts[1].split(':')[1];
    if (!portHex) continue;
    const port = parseInt(portHex, 16);
    if (port > 0) ports.push(port);
  }
  return ports;
}

function sendSsdp(port: number, address: string): void {
  for (const packet of SSDP_RESPONSES) {
    try {
      ssdp?.send(packet, port, address);
    } catch {
      // The discover socket may already be closed.
    }
  }
}

function startSsdp(): Promise<void> {
  ssdp = dgram.createSocket({ type: 'udp4', reuseAddr: true });
  ssdp.on('message', (msg, rinfo) => {
    if (msg.toString().includes('ZonePlayer')) {
      sendSsdp(rinfo.port, rinfo.address);
    }
  });
  scanTimer = setInterval(() => {
    for (const pid of childPids) {
      for (const port of udpPorts(pid)) {
        sendSsdp(port, '127.0.0.1');
      }
    }
  }, 200);
  return new Promise((resolve) => {
    ssdp?.bind(1900, () => {
      try {
        ssdp?.addMembership('239.255.255.250');
      } catch {
        // Port scanning still delivers the LOCATION responses.
      }
      resolve();
    });
    ssdp?.on('error', () => resolve());
  });
}

function listeningHex(pid: number, port: number): string[] {
  const addresses: string[] = [];
  for (const file of [`/proc/${pid}/net/tcp`, `/proc/${pid}/net/tcp6`]) {
    if (!fs.existsSync(file)) continue;
    const lines = fs.readFileSync(file, 'utf8').split('\n').slice(1);
    for (const line of lines) {
      const parts = line.trim().split(/\s+/);
      if (parts.length < 4) continue;
      const local = parts[1].split(':');
      const ipHex = local[0];
      const portHex = local[1];
      if (!ipHex || !portHex) continue;
      if (parseInt(portHex, 16) !== port) continue;
      if (parts[3] !== '0A') continue;
      addresses.push(ipHex.toUpperCase());
    }
  }
  return addresses;
}

function isLoopbackHex(ipHex: string): boolean {
  return (
    ipHex === '0100007F' ||
    ipHex === '00000000000000000000000000000001' ||
    ipHex === '00000000000000000000000001000000'
  );
}

function isWildcardHex(ipHex: string): boolean {
  return ipHex === '00000000' || /^0+$/.test(ipHex);
}

async function stopChild(child: ChildProcess): Promise<void> {
  if (child.pid) childPids.delete(child.pid);
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill('SIGTERM');
  const exited = await Promise.race([
    new Promise<boolean>((resolve) => child.once('exit', () => resolve(true))),
    sleep(1000).then(() => false)
  ]);
  if (!exited) {
    child.kill('SIGKILL');
    await Promise.race([
      new Promise<void>((resolve) => child.once('exit', () => resolve())),
      sleep(1000)
    ]);
  }
}

async function startCompanion(): Promise<Companion> {
  const apiPort = nextPort++;
  const wsPort = nextPort++;
  const streamPort = nextPort++;
  const child = spawn(process.execPath, ['-r', 'ts-node/register', 'src/index.ts'], {
    cwd: path.resolve(__dirname, '../..'),
    env: {
      ...process.env,
      API_PORT: String(apiPort),
      WS_PORT: String(wsPort),
      HTTP_STREAM_PORT: String(streamPort),
      COMPANION_API_TOKEN: TOKEN
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  if (child.pid) childPids.add(child.pid);
  const companion: Companion = { child, apiPort, wsPort, streamPort, logs: '' };
  child.stdout?.on('data', (chunk: Buffer) => {
    companion.logs += chunk.toString();
  });
  child.stderr?.on('data', (chunk: Buffer) => {
    companion.logs += chunk.toString();
  });
  const started = Date.now();
  while (Date.now() - started < 20000) {
    if (child.exitCode !== null) {
      throw new Error(`companion exited early: ${companion.logs}`);
    }
    if (companion.logs.includes('API server on port')) {
      const probe = await connectTcp('127.0.0.1', apiPort, 200);
      if (probe === 'open') return companion;
    }
    await sleep(50);
  }
  await stopChild(child);
  throw new Error(`companion did not start: ${companion.logs}`);
}

async function openCaptureSocket(wsPort: number): Promise<WebSocket> {
  const ws = new WebSocket(`ws://127.0.0.1:${wsPort}`);
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('websocket open timed out')), 5000);
    ws.once('open', () => {
      clearTimeout(timer);
      resolve();
    });
    ws.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
  return ws;
}

function controlHitsSince(index: number): SpeakerHit[] {
  return hits.slice(index).filter((hit) => {
    return (
      hit.action === 'SetAVTransportURI' ||
      hit.action === 'Play' ||
      hit.action === 'Stop' ||
      hit.action === 'Pause' ||
      hit.action === 'AddURIToQueue'
    );
  });
}

describe('companion control API authorization', () => {
  beforeAll(async () => {
    await startSpeaker();
    await startSsdp();
  }, 15000);

  afterAll(async () => {
    if (scanTimer) clearInterval(scanTimer);
    if (ssdp) {
      await new Promise<void>((resolve) => ssdp?.close(() => resolve()));
    }
    if (speaker) {
      await new Promise<void>((resolve) => speaker?.close(() => resolve()));
    }
  });

  it('binds the control API to loopback and leaves the audio port reachable', async () => {
    const companion = await startCompanion();
    try {
      const pid = companion.child.pid;
      expect(pid, 'companion pid').toBeTruthy();
      const apiListeners = listeningHex(pid as number, companion.apiPort);
      expect(apiListeners.length, `api listeners ${apiListeners.join(',')}`).toBeGreaterThan(0);
      for (const address of apiListeners) {
        expect(isWildcardHex(address), `API listens on ${address}`).toBe(false);
        expect(isLoopbackHex(address), `API listens on ${address}`).toBe(true);
      }
      const streamListeners = listeningHex(pid as number, companion.streamPort);
      expect(
        streamListeners.some((address) => isWildcardHex(address) || !isLoopbackHex(address)),
        `stream listeners ${streamListeners.join(',')}`
      ).toBe(true);

      for (const host of lanIpv4()) {
        const reached = await connectTcp(host, companion.apiPort);
        expect(reached, `control API accepted a connection on ${host}`).toBe('closed');
      }
      expect(await connectTcp('127.0.0.1', companion.apiPort)).toBe('open');
      expect(await connectTcp('127.0.0.1', companion.streamPort)).toBe('open');
    } finally {
      await stopChild(companion.child);
    }
  }, 20000);

  it('does not grant browser origins access to the control API', async () => {
    const companion = await startCompanion();
    try {
      const health = await request(companion.apiPort, 'GET', '/api/health', {
        origin: EVIL_ORIGIN
      });
      expectNoCrossOriginRead(health.headers, 'GET /api/health');
      const missing = await request(companion.apiPort, 'GET', '/api/not-a-route', {
        origin: EVIL_ORIGIN
      });
      expectNoCrossOriginRead(missing.headers, 'GET unknown path');
      const preflight = await request(companion.apiPort, 'OPTIONS', '/api/stream/stop', {
        origin: EVIL_ORIGIN,
        body: '',
        contentType: 'text/plain'
      });
      expectNoCrossOriginRead(preflight.headers, 'OPTIONS /api/stream/stop');
      const devices = await request(companion.apiPort, 'GET', '/api/devices', {
        origin: EVIL_ORIGIN,
        timeoutMs: 12000
      });
      expectNoCrossOriginRead(devices.headers, 'GET /api/devices');
      expectRejected(devices, 'cross-origin GET /api/devices');
      expect(devices.body).not.toContain(ROOM_NAME);
    } finally {
      await stopChild(companion.child);
    }
  }, 20000);

  it('rejects unauthenticated reads and a token that is not exact', async () => {
    const companion = await startCompanion();
    try {
      const mark = hits.length;
      const devices = await request(companion.apiPort, 'GET', '/api/devices', {
        origin: EVIL_ORIGIN,
        timeoutMs: 12000
      });
      expectRejected(devices, 'GET /api/devices');
      expect(devices.body).not.toContain(ROOM_NAME);
      expect(devices.body).not.toContain('127.0.0.1');
      const discoveryHits = hits.slice(mark).filter((hit) => hit.path.includes('DeviceProperties'));
      expect(discoveryHits, 'unauthenticated device list must not query speakers').toEqual([]);

      const ws = await openCaptureSocket(companion.wsPort);
      await sleep(200);
      const logs = await request(companion.apiPort, 'GET', '/api/debug/logs?tail=50', {
        origin: EVIL_ORIGIN
      });
      expectRejected(logs, 'GET /api/debug/logs');
      expect(logs.body).not.toContain('client connected');
      expectNoCrossOriginRead(logs.headers, 'GET /api/debug/logs');

      const status = await request(companion.apiPort, 'GET', '/api/stream/status', {
        origin: EVIL_ORIGIN
      });
      expectRejected(status, 'GET /api/stream/status');
      expect(status.body).not.toContain('stream.mp3');

      const health = await request(companion.apiPort, 'GET', '/api/health');
      expectRejected(health, 'GET /api/health');

      const wrong = await request(companion.apiPort, 'GET', '/api/health', {
        token: 'not-the-token'
      });
      expectRejected(wrong, 'wrong token');
      const embedded = await request(companion.apiPort, 'GET', '/api/health', {
        token: `x-${TOKEN}-y`
      });
      expectRejected(embedded, 'token embedded in a longer value');
      const query = await request(
        companion.apiPort,
        'GET',
        `/api/health?token=${encodeURIComponent(TOKEN)}`
      );
      expectRejected(query, 'token query parameter without the header');

      ws.close();
    } finally {
      await stopChild(companion.child);
    }
  }, 20000);

  it('returns discovered speaker names and addresses to an authorized caller', async () => {
    const companion = await startCompanion();
    try {
      const devices = await request(companion.apiPort, 'GET', '/api/devices', {
        token: TOKEN,
        timeoutMs: 12000
      });
      expect(devices.status, devices.body.slice(0, 300)).toBe(200);
      const parsed = JSON.parse(devices.body) as Array<{ id: string; name: string; ip: string }>;
      const ips = parsed.map((device) => device.ip).sort();
      expect(ips).toEqual(['127.0.0.1', '127.0.0.2']);
      for (const device of parsed) {
        expect(device.name).toBe(ROOM_NAME);
      }
      expect(parsed.map((device) => device.id).sort()).toEqual([DEVICE_ID, OTHER_DEVICE_ID].sort());
    } finally {
      await stopChild(companion.child);
    }
  }, 20000);

  it('does not let an unauthenticated caller start playback, even with their own capture socket', async () => {
    const companion = await startCompanion();
    const mark = hits.length;
    let ws: WebSocket | null = null;
    try {
      ws = await openCaptureSocket(companion.wsPort);
      const status = await request(companion.apiPort, 'GET', '/api/stream/status', {
        token: TOKEN
      });
      const parsed = JSON.parse(status.body) as { capturing?: boolean };
      expect(parsed.capturing, `precondition failed: ${status.status} ${status.body}`).toBe(true);

      const pending = request(companion.apiPort, 'POST', '/api/stream/start', {
        origin: EVIL_ORIGIN,
        contentType: 'text/plain',
        body: JSON.stringify({ deviceIds: [DEVICE_ID, OTHER_DEVICE_ID] }),
        timeoutMs: 20000
      }).catch((err: Error) => ({ status: 0, headers: {}, body: err.message }) as HttpResult);
      const started = Date.now();
      let result: HttpResult | null = null;
      let controlSeenAt = 0;
      while (Date.now() - started < 12000) {
        const found = controlHitsSince(mark);
        if (found.length > 0 && controlSeenAt === 0) controlSeenAt = Date.now();
        if (controlSeenAt !== 0 && Date.now() - controlSeenAt > 800) {
          expect(
            found.map((hit) =>
              `${hit.action}@${hit.localAddress}${hit.body.includes('stream.mp3') ? ' stream.mp3' : ''}`
            ),
            'unauthenticated start sent speaker control'
          ).toEqual([]);
        }
        const raced = await Promise.race([pending, sleep(200).then(() => null)]);
        if (raced) {
          result = raced;
          if (raced.status !== 401 && raced.status !== 403 && raced.status !== 0) break;
        }
        await sleep(100);
      }
      const response = result || (await pending);
      expectRejected(response, 'POST /api/stream/start');
      expect(response.body).not.toContain('stream.mp3');
      expectNoCrossOriginRead(response.headers, 'POST /api/stream/start');
      const discovery = hits
        .slice(mark)
        .filter((hit) => hit.path.includes('DeviceProperties') || hit.path.includes('ZoneGroup'));
      expect(discovery, 'unauthenticated start queried speakers').toEqual([]);
      expect(controlHitsSince(mark)).toEqual([]);
    } finally {
      ws?.close();
      await stopChild(companion.child);
    }
  }, 30000);

  it('does not let an unauthenticated caller read the stream address or speaker errors', async () => {
    const companion = await startCompanion();
    let ws: WebSocket | null = null;
    try {
      ws = await openCaptureSocket(companion.wsPort);
      const mark = hits.length;
      const startPromise = request(companion.apiPort, 'POST', '/api/stream/start', {
        token: TOKEN,
        body: JSON.stringify({ deviceIds: [DEVICE_ID] }),
        timeoutMs: 30000
      }).catch((err: Error) => ({ status: 0, headers: {}, body: err.message }) as HttpResult);
      const sawControl = await (async () => {
        const began = Date.now();
        while (Date.now() - began < 15000) {
          if (
            hits.slice(mark).some((hit) => hit.action === 'SetAVTransportURI' && hit.body.includes('stream.mp3'))
          ) {
            return true;
          }
          await sleep(100);
        }
        return false;
      })();
      expect(sawControl, `playback did not reach the speaker: ${companion.logs.slice(-500)}`).toBe(true);

      const logs = await request(companion.apiPort, 'GET', '/api/debug/logs', { token: TOKEN });
      expect(logs.status, logs.body.slice(0, 400)).toBe(200);
      expect(logs.body).toContain('stream.mp3');
      expect(logs.body).toContain(SPEAKER_ERROR);

      const stolen = await request(companion.apiPort, 'GET', '/api/debug/logs?tail=100', {
        origin: EVIL_ORIGIN
      });
      expectRejected(stolen, 'GET /api/debug/logs');
      expect(stolen.body).not.toContain('stream.mp3');
      expect(stolen.body).not.toContain(SPEAKER_ERROR);
      expectNoCrossOriginRead(stolen.headers, 'GET /api/debug/logs');
      await Promise.race([startPromise.catch(() => undefined), sleep(200)]);
    } finally {
      ws?.close();
      await stopChild(companion.child);
    }
  }, 30000);

  it('does not let an unauthenticated caller stop playback or clear the active stream', async () => {
    const companion = await startCompanion();
    let ws: WebSocket | null = null;
    try {
      ws = await openCaptureSocket(companion.wsPort);
      const mark = hits.length;
      const startPromise = request(companion.apiPort, 'POST', '/api/stream/start', {
        token: TOKEN,
        body: JSON.stringify({ deviceIds: [DEVICE_ID] }),
        timeoutMs: 30000
      }).catch((err: Error) => ({ status: 0, headers: {}, body: err.message }) as HttpResult);

      const sawControl = await (async () => {
        const began = Date.now();
        while (Date.now() - began < 15000) {
          if (
            hits
              .slice(mark)
              .some((hit) => hit.action === 'SetAVTransportURI' && hit.localAddress === '127.0.0.1')
          ) {
            return true;
          }
          await sleep(100);
        }
        return false;
      })();
      expect(sawControl, `speaker was not connected: ${companion.logs.slice(-500)}`).toBe(true);

      const stopsBefore = hits.filter((hit) => hit.action === 'Stop').length;
      const stop = await request(companion.apiPort, 'POST', '/api/stream/stop', {
        origin: EVIL_ORIGIN,
        contentType: 'text/plain',
        body: ''
      });
      await sleep(600);
      const stopsAfter = hits.filter((hit) => hit.action === 'Stop').length;
      const after = await request(companion.apiPort, 'GET', '/api/stream/status', {
        token: TOKEN,
        timeoutMs: 12000
      });
      const afterParsed =
        after.status === 200
          ? (JSON.parse(after.body) as { active?: boolean; streamUrl?: string })
          : { active: false, streamUrl: '' };
      const evidence = [
        `status=${stop.status}`,
        `body=${stop.body.slice(0, 180)}`,
        `extraStops=${stopsAfter - stopsBefore}`,
        `stillActive=${String(afterParsed.active)}`,
        `streamUrl=${afterParsed.streamUrl || ''}`
      ].join(' ');
      expect(stop.status === 401 || stop.status === 403, evidence).toBe(true);
      expect(stop.body, evidence).not.toContain('"stopped":true');
      expect(stopsAfter - stopsBefore, evidence).toBe(0);
      expect(afterParsed.active, evidence).toBe(true);
      expect(afterParsed.streamUrl || '', evidence).toContain('stream.mp3');
      expectNoCrossOriginRead(stop.headers, 'POST /api/stream/stop');
      await Promise.race([startPromise.catch(() => undefined), sleep(200)]);
    } finally {
      ws?.close();
      await stopChild(companion.child);
    }
  }, 40000);

  it('lets an authorized caller start only the requested speaker and then stop', async () => {
    const companion = await startCompanion();
    const mark = hits.length;
    let ws: WebSocket | null = null;
    try {
      ws = await openCaptureSocket(companion.wsPort);
      const started = await request(companion.apiPort, 'POST', '/api/stream/start', {
        token: TOKEN,
        body: JSON.stringify({ deviceIds: [DEVICE_ID] }),
        timeoutMs: 30000
      });
      expect(started.status, started.body.slice(0, 400)).toBe(200);
      const startBody = JSON.parse(started.body) as { streamUrl?: string; deviceIds?: string[] };
      expect(startBody.streamUrl || '').toContain('stream.mp3');
      expect(startBody.deviceIds).toEqual([DEVICE_ID]);

      const playback = controlHitsSince(mark).filter((hit) => hit.action !== 'Stop');
      expect(playback.length).toBeGreaterThan(0);
      for (const hit of controlHitsSince(mark)) {
        expect(hit.localAddress, `${hit.action} reached ${hit.localAddress}`).toBe('127.0.0.1');
      }
      expect(controlHitsSince(mark).some((hit) => hit.action === 'Play')).toBe(true);
      expect(
        controlHitsSince(mark).some((hit) => hit.body.includes('stream.mp3') || hit.action === 'Play')
      ).toBe(true);

      const stopped = await request(companion.apiPort, 'POST', '/api/stream/stop', {
        token: TOKEN,
        body: ''
      });
      expect(stopped.status, stopped.body.slice(0, 300)).toBe(200);
      expect(stopped.body).toContain('"stopped":true');
      const status = await request(companion.apiPort, 'GET', '/api/stream/status', {
        token: TOKEN,
        timeoutMs: 12000
      });
      const parsed = JSON.parse(status.body) as { active?: boolean };
      expect(parsed.active).toBe(false);
    } finally {
      ws?.close();
      await stopChild(companion.child);
    }
  }, 40000);

  it('does not serve speaker control on the audio stream port', async () => {
    const companion = await startCompanion();
    const mark = hits.length;
    try {
      const stop = await request(companion.streamPort, 'POST', '/api/stream/stop', {
        origin: EVIL_ORIGIN,
        contentType: 'text/plain',
        body: ''
      });
      expect(stop.status).not.toBe(200);
      expect(stop.body).not.toContain('"stopped":true');
      const devices = await request(companion.streamPort, 'GET', '/api/devices');
      expect(devices.body).not.toContain(ROOM_NAME);
      expect(hits.slice(mark).filter((hit) => hit.action === 'Stop')).toEqual([]);
    } finally {
      await stopChild(companion.child);
    }
  }, 20000);
});
