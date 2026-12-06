/**
 * Bounds for SSDP speaker search.
 *
 * One search may keep at most MAX_DEVICES_PER_SEARCH devices and may start
 * at most that many room-name HTTP requests. Overlapping searches may start
 * at most MAX_INFLIGHT_LOOKUPS room-name requests together. The slot for a
 * reply has to be reserved before the room-name request is opened: a check
 * that runs again only after that request returns still fails these tests.
 *
 * These assertions fail while search accepts every reply.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as dgram from 'dgram';
import * as http from 'http';
import * as os from 'os';
import { spawn, type ChildProcess } from 'child_process';
import WebSocket from 'ws';
import { SonosAdapter } from '../adapters/sonos/sonos-adapter';

const MAX_DEVICES_PER_SEARCH = 32;
const MAX_CONCURRENT_SEARCHES = 2;
const MAX_INFLIGHT_LOOKUPS = MAX_DEVICES_PER_SEARCH * MAX_CONCURRENT_SEARCHES;

const ROOM_PORT = 1400;
const SSDP_PORT = 1900;
const API_PORT = 3000;
const WS_PORT = 8765;
const FLOOD = 80;
const SETTLE_MS = 800;

interface SearchTarget {
  address: string;
  port: number;
}

interface ListedDevice {
  id: string;
  ip: string;
  name?: string;
  room?: string;
}

const lookups: string[] = [];
const held: http.ServerResponse[] = [];
let roomServer: http.Server;
let sniff: dgram.Socket;
let companion: ChildProcess | null = null;
let companionLog = '';
let lanAddress = '';
let sessionSocket: WebSocket | null = null;

function normalizeAddress(address: string | undefined): string {
  if (!address) return '';
  return address.startsWith('::ffff:') ? address.slice('::ffff:'.length) : address;
}

function hostForIndex(index: number): string {
  const third = Math.floor((index - 1) / 254);
  const fourth = ((index - 1) % 254) + 1;
  return `127.0.${third}.${fourth}`;
}

function hostsFrom(start: number, count: number): string[] {
  const hosts: string[] = [];
  for (let n = 0; n < count; n++) hosts.push(hostForIndex(start + n));
  return hosts;
}

function ssdpReply(host: string): Buffer {
  return Buffer.from(
    [
      'HTTP/1.1 200 OK',
      'CACHE-CONTROL: max-age=1800',
      'EXT:',
      `LOCATION: http://${host}:${ROOM_PORT}/xml/device_description.xml`,
      'SERVER: Linux UPnP/1.0 Sonos/1.0',
      'ST: urn:schemas-upnp-org:device:ZonePlayer:1',
      `USN: uuid:RINCON_${host.replace(/\./g, '')}::urn:schemas-upnp-org:device:ZonePlayer:1`,
      '',
      ''
    ].join('\r\n')
  );
}

function resetLookups(): void {
  lookups.length = 0;
}

function releaseLookups(): void {
  const body = '<CurrentZoneName>Room</CurrentZoneName>';
  const pending = held.splice(0, held.length);
  for (const res of pending) {
    if (res.writableEnded || res.destroyed) continue;
    res.writeHead(200, {
      'Content-Type': 'text/xml',
      'Content-Length': Buffer.byteLength(body)
    });
    res.end(body);
  }
}

function armSearchCollector(): { stop: () => SearchTarget[] } {
  const found: SearchTarget[] = [];
  const onMessage = (msg: Buffer, rinfo: dgram.RemoteInfo): void => {
    if (!msg.toString().startsWith('M-SEARCH')) return;
    found.push({ address: rinfo.address, port: rinfo.port });
  };
  sniff.on('message', onMessage);
  return {
    stop(): SearchTarget[] {
      sniff.off('message', onMessage);
      return found.slice();
    }
  };
}

async function sendReplies(target: SearchTarget, hosts: string[]): Promise<void> {
  await Promise.all(hosts.map((host) => new Promise<void>((resolve, reject) => {
    const sock = dgram.createSocket('udp4');
    const fail = (err: Error): void => {
      sock.close();
      reject(err);
    };
    sock.once('error', fail);
    sock.bind(0, host, () => {
      sock.send(ssdpReply(host), target.port, target.address, (err) => {
        sock.close();
        if (err) reject(err);
        else resolve();
      });
    });
  })));
}

async function sendDuplicates(target: SearchTarget, host: string, count: number): Promise<void> {
  const sock = dgram.createSocket('udp4');
  await new Promise<void>((resolve, reject) => {
    sock.once('error', reject);
    sock.bind(0, host, () => resolve());
  });
  const packet = ssdpReply(host);
  for (let n = 0; n < count; n++) {
    await new Promise<void>((resolve, reject) => {
      sock.send(packet, target.port, target.address, (err) => {
        if (err) reject(err);
        else resolve();
      });
    });
  }
  sock.close();
}

function settle(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function finishSearches(pending: Promise<unknown> | Promise<unknown>[]): Promise<void> {
  const searches = Array.isArray(pending) ? pending : [pending];
  releaseLookups();
  await Promise.all(searches.map((search) => search.catch(() => undefined)));
}

function nonInternalIPv4(): string {
  const interfaces = os.networkInterfaces();
  for (const entries of Object.values(interfaces)) {
    for (const entry of entries || []) {
      if (entry.family === 'IPv4' && !entry.internal) return entry.address;
    }
  }
  throw new Error('no non-internal IPv4 address');
}

function httpRequest(
  method: 'GET' | 'POST',
  url: string,
  payload?: unknown
): Promise<{ status: number; body: string }> {
  const parsed = new URL(url);
  const body = payload === undefined ? null : Buffer.from(JSON.stringify(payload));
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: parsed.port,
        path: parsed.pathname,
        method,
        headers: body
          ? {
              'Content-Type': 'application/json',
              'Content-Length': body.length
            }
          : undefined
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            status: res.statusCode || 0,
            body: Buffer.concat(chunks).toString('utf8')
          });
        });
      }
    );
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

async function floodObservedSearches(targets: SearchTarget[], perSearch: number): Promise<void> {
  await Promise.all(targets.map((target, index) => {
    const start = 1 + index * perSearch;
    return sendReplies(target, hostsFrom(start, perSearch));
  }));
}

beforeAll(async () => {
  roomServer = http.createServer((req, res) => {
    lookups.push(`${normalizeAddress(req.socket.localAddress)} ${req.method} ${req.url}`);
    held.push(res);
  });
  roomServer.on('clientError', () => {});
  await new Promise<void>((resolve, reject) => {
    roomServer.once('error', reject);
    roomServer.listen(ROOM_PORT, '0.0.0.0', () => resolve());
  });

  sniff = dgram.createSocket({ type: 'udp4', reuseAddr: true });
  await new Promise<void>((resolve, reject) => {
    sniff.once('error', reject);
    sniff.bind(SSDP_PORT, () => {
      sniff.addMembership('239.255.255.250');
      resolve();
    });
  });
});

afterAll(async () => {
  releaseLookups();
  if (sessionSocket) {
    sessionSocket.close();
    sessionSocket = null;
  }
  if (companion && companion.exitCode === null && !companion.killed) {
    companion.kill('SIGTERM');
    await new Promise<void>((resolve) => companion?.once('exit', () => resolve()));
  }
  await new Promise<void>((resolve) => sniff.close(() => resolve()));
  if (typeof roomServer.closeAllConnections === 'function') {
    roomServer.closeAllConnections();
  }
  await new Promise<void>((resolve) => roomServer.close(() => resolve()));
});

describe('Sonos discovery reply limits', () => {
  it('returns every speaker when only a few distinct replies arrive', async () => {
    resetLookups();
    const hosts = hostsFrom(1, 3);
    const collector = armSearchCollector();
    const adapter = new SonosAdapter();
    const pending = adapter.discover();
    try {
      await settle(200);
      const targets = collector.stop();
      expect(targets.length).toBeGreaterThan(0);
      await sendReplies(targets[0], hosts);
      await settle(200);
      releaseLookups();
      const devices = await pending;
      const ips = devices.map((device) => device.ip).sort();
      expect(ips).toEqual([...hosts].sort());
      expect(devices.every((device) => device.room === 'Room')).toBe(true);
      expect(lookups.length).toBe(hosts.length);
    } finally {
      collector.stop();
      await finishSearches(pending);
    }
  }, 15000);

  it('does not open more than one room-name lookup for duplicate replies from one host', async () => {
    resetLookups();
    const host = hostForIndex(1);
    const collector = armSearchCollector();
    const adapter = new SonosAdapter();
    const pending = adapter.discover();
    try {
      await settle(200);
      const targets = collector.stop();
      expect(targets.length).toBeGreaterThan(0);
      await sendDuplicates(targets[0], host, 40);
      await settle(SETTLE_MS);
      expect(lookups.length, `room-name lookups: ${lookups.length}`).toBe(1);
      releaseLookups();
      const devices = await pending;
      expect(devices).toHaveLength(1);
      expect(devices[0].ip).toBe(host);
    } finally {
      collector.stop();
      await finishSearches(pending);
    }
  }, 15000);

  it('caps devices and room-name lookups for one search', async () => {
    resetLookups();
    const collector = armSearchCollector();
    const adapter = new SonosAdapter();
    const pending = adapter.discover();
    try {
      await settle(200);
      const targets = collector.stop();
      expect(targets.length).toBeGreaterThan(0);
      await sendReplies(targets[0], hostsFrom(1, FLOOD));
      await settle(SETTLE_MS);
      expect(lookups.length, `room-name lookups: ${lookups.length}`).toBeLessThanOrEqual(
        MAX_DEVICES_PER_SEARCH
      );
      expect(lookups.length).toBeGreaterThan(0);
      releaseLookups();
      const devices = await pending;
      expect(devices.length).toBeGreaterThan(0);
      expect(devices.length).toBeLessThanOrEqual(MAX_DEVICES_PER_SEARCH);
      const ids = new Set(devices.map((device) => device.id));
      expect(ids.size).toBe(devices.length);
    } finally {
      collector.stop();
      await finishSearches(pending);
    }
  }, 15000);

  it('caps room-name lookups across overlapping searches', async () => {
    resetLookups();
    const collector = armSearchCollector();
    const adapter = new SonosAdapter();
    const pending = [adapter.discover(), adapter.discover(), adapter.discover(), adapter.discover()];
    try {
      await settle(SETTLE_MS);
      const targets = collector.stop();
      expect(targets.length).toBeGreaterThan(0);
      expect(targets.length).toBeLessThanOrEqual(MAX_CONCURRENT_SEARCHES);
      await floodObservedSearches(targets, FLOOD);
      await settle(SETTLE_MS);
      expect(lookups.length, `room-name lookups: ${lookups.length}`).toBeLessThanOrEqual(
        MAX_INFLIGHT_LOOKUPS
      );
      releaseLookups();
      const results = await Promise.all(pending);
      for (const devices of results) {
        expect(devices.length).toBeLessThanOrEqual(MAX_DEVICES_PER_SEARCH);
      }
    } finally {
      collector.stop();
      await finishSearches(pending);
    }
  }, 20000);
});

describe('device API discovery limits', () => {
  beforeAll(async () => {
    lanAddress = nonInternalIPv4();
    companionLog = '';
    companion = spawn(process.execPath, ['-r', 'ts-node/register', 'src/index.ts'], {
      cwd: process.cwd(),
      env: process.env,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    companion.stdout?.on('data', (chunk: Buffer) => {
      companionLog += chunk.toString();
    });
    companion.stderr?.on('data', (chunk: Buffer) => {
      companionLog += chunk.toString();
    });
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`companion did not listen: ${companionLog}`));
      }, 15000);
      const timerPoll = setInterval(() => {
        if (companionLog.includes('API server on port') && companionLog.includes('WebSocket server on port')) {
          clearTimeout(timer);
          clearInterval(timerPoll);
          resolve();
        }
      }, 50);
      companion.once('exit', (code) => {
        clearTimeout(timer);
        clearInterval(timerPoll);
        reject(new Error(`companion exited ${code}: ${companionLog}`));
      });
    });
  }, 20000);

  it('serves the device list on the LAN address with no credentials and caps the search', async () => {
    resetLookups();
    const collector = armSearchCollector();
    const responsePromise = httpRequest('GET', `http://${lanAddress}:${API_PORT}/api/devices`);
    try {
      await settle(SETTLE_MS);
      const targets = collector.stop();
      expect(targets.length).toBeGreaterThan(0);
      expect(targets.length).toBeLessThanOrEqual(MAX_CONCURRENT_SEARCHES);
      await sendReplies(targets[0], hostsFrom(1, FLOOD));
      await settle(SETTLE_MS);
      expect(lookups.length, `room-name lookups: ${lookups.length}`).toBeLessThanOrEqual(
        MAX_DEVICES_PER_SEARCH
      );
      releaseLookups();
      const response = await responsePromise;
      expect(response.status).toBe(200);
      const devices = JSON.parse(response.body) as ListedDevice[];
      expect(Array.isArray(devices)).toBe(true);
      expect(devices.length).toBeGreaterThan(0);
      expect(devices.length).toBeLessThanOrEqual(MAX_DEVICES_PER_SEARCH);
    } finally {
      collector.stop();
      await finishSearches(responsePromise);
    }
  }, 20000);

  it('overlapping device-list requests do not multiply room-name lookups', async () => {
    resetLookups();
    const collector = armSearchCollector();
    const responses = [0, 1, 2, 3].map(() =>
      httpRequest('GET', `http://${lanAddress}:${API_PORT}/api/devices`)
    );
    try {
      await settle(SETTLE_MS);
      const targets = collector.stop();
      expect(targets.length).toBeGreaterThan(0);
      expect(targets.length).toBeLessThanOrEqual(MAX_CONCURRENT_SEARCHES);
      await floodObservedSearches(targets, FLOOD);
      await settle(SETTLE_MS);
      expect(lookups.length, `room-name lookups: ${lookups.length}`).toBeLessThanOrEqual(
        MAX_INFLIGHT_LOOKUPS
      );
      releaseLookups();
      const settled = await Promise.all(responses);
      for (const response of settled) {
        expect(response.status).toBe(200);
        const devices = JSON.parse(response.body) as ListedDevice[];
        expect(devices.length).toBeLessThanOrEqual(MAX_DEVICES_PER_SEARCH);
      }
    } finally {
      collector.stop();
      await finishSearches(responses);
    }
  }, 25000);

  it('stream start searches through the same lookup cap', async () => {
    sessionSocket = new WebSocket(`ws://${lanAddress}:${WS_PORT}`);
    await new Promise<void>((resolve, reject) => {
      sessionSocket?.once('open', () => resolve());
      sessionSocket?.once('error', reject);
    });

    resetLookups();
    const collector = armSearchCollector();
    const responsePromise = httpRequest(
      'POST',
      `http://${lanAddress}:${API_PORT}/api/stream/start`,
      { deviceIds: ['10.254.254.254:1400'] }
    );
    try {
      await settle(SETTLE_MS);
      const targets = collector.stop();
      expect(targets.length).toBeGreaterThan(0);
      await sendReplies(targets[0], hostsFrom(1, FLOOD));
      await settle(SETTLE_MS);
      expect(lookups.length, `room-name lookups: ${lookups.length}`).toBeLessThanOrEqual(
        MAX_DEVICES_PER_SEARCH
      );
      releaseLookups();
      const response = await responsePromise;
      expect(response.status).toBe(200);
    } finally {
      collector.stop();
      await finishSearches(responsePromise);
    }
  }, 20000);

  it('stream status searches through the same lookup cap while a session is active', async () => {
    resetLookups();
    const collector = armSearchCollector();
    const responsePromise = httpRequest('GET', `http://${lanAddress}:${API_PORT}/api/stream/status`);
    let stopPromise: Promise<unknown> = Promise.resolve();
    try {
      await settle(SETTLE_MS);
      const targets = collector.stop();
      expect(targets.length).toBeGreaterThan(0);
      await sendReplies(targets[0], hostsFrom(1, FLOOD));
      await settle(SETTLE_MS);
      expect(lookups.length, `room-name lookups: ${lookups.length}`).toBeLessThanOrEqual(
        MAX_DEVICES_PER_SEARCH
      );
      releaseLookups();
      const response = await responsePromise;
      expect(response.status).toBe(200);
      stopPromise = httpRequest('POST', `http://${lanAddress}:${API_PORT}/api/stream/stop`, {});
      await stopPromise;
    } finally {
      collector.stop();
      await finishSearches([responsePromise, stopPromise]);
    }
  }, 20000);
});
