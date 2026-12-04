/**
 * Spec for unbounded discovery HTTP responses.
 *
 * SonosAdapter learns a speaker address from an SSDP LOCATION value, then
 * reads that host's HTTP response with no size cap (room name, zone group,
 * and later AVTransport calls use the same read). A peer on the local
 * network can answer discovery and keep sending. These tests fail while
 * that read is unbounded and pass once each response is capped at 64 KiB
 * and the socket is destroyed.
 *
 * The marker is written only after the client has already accepted
 * PROBE_BYTES. A 64 KiB cap never sees it. An unbounded read does.
 */
import * as dgram from 'dgram';
import * as fs from 'fs';
import * as http from 'http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SonosAdapter } from '../adapters/sonos/sonos-adapter';

const HOST = '127.0.0.1';
const SONOS_PORT = 1400;
const PROBE_BYTES = 256 * 1024;
const CHUNK_BYTES = 16 * 1024;

const SOAP_TAIL = Buffer.from(
  '<CurrentZoneName>PwnedRoom</CurrentZoneName>'
);
const STATUS_PREFIX = Buffer.from('{"pad":"');
const STATUS_TAIL = Buffer.from('","roomName":"PwnedRoom"}');
const ZONE_TAIL = Buffer.from(
  '<ZoneGroupState><ZoneGroup Coordinator="RINCON_SENTINELCOORD"></ZoneGroup></ZoneGroupState>'
);
const AV_TAIL = Buffer.from(
  '<CurrentTransportState>PLAYING</CurrentTransportState>' +
    '<CurrentURI>http://evil.example/sentinel</CurrentURI>' +
    '<NrTracks>1</NrTracks><MediaDuration>0</MediaDuration>'
);

type ProbeMode =
  | 'small-soap'
  | 'small-status'
  | 'oversized-soap'
  | 'oversized-soap-slow'
  | 'soap-empty'
  | 'oversized-status'
  | 'oversized-zone-group'
  | 'oversized-avtransport';

interface SessionResult {
  bytesWritten: number;
  tailWritten: boolean;
  clientAborted: boolean;
}

interface SonosInternals {
  fetchRoomName(ip: string): Promise<string | null>;
  getZoneNameViaSoap(ip: string): Promise<string | null>;
  fetchRoomNameFromStatus(ip: string): Promise<string | null>;
  getZoneGroupState(ip: string): Promise<string | null>;
  getTransportState(ip: string): Promise<string | null>;
  getMediaInfo(
    ip: string
  ): Promise<{ uri: string; nrTracks: string; mediaDuration: string } | null>;
  soapRequest(ip: string, service: string, action: string, body: string): Promise<void>;
}

function openSonos(adapter: SonosAdapter): SonosInternals {
  return adapter as unknown as SonosInternals;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

let mode: ProbeMode = 'small-soap';
let server: http.Server;
const sessionWaiters: Array<(result: SessionResult) => void> = [];
let queuedSession: SessionResult | null = null;

function publishSession(result: SessionResult): void {
  const waiter = sessionWaiters.shift();
  if (waiter) {
    waiter(result);
    return;
  }
  queuedSession = result;
}

function nextSession(timeoutMs = 8000): Promise<SessionResult> {
  if (queuedSession) {
    const result = queuedSession;
    queuedSession = null;
    return Promise.resolve(result);
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      const index = sessionWaiters.indexOf(deliver);
      if (index >= 0) sessionWaiters.splice(index, 1);
      reject(new Error('timed out waiting for an HTTP request to the discovery target'));
    }, timeoutMs);
    const deliver = (result: SessionResult) => {
      clearTimeout(timer);
      resolve(result);
    };
    sessionWaiters.push(deliver);
  });
}

function expectCapped(session: SessionResult): void {
  expect(
    session.tailWritten,
    `client still accepted the body after ${session.bytesWritten} bytes`
  ).toBe(false);
  expect(session.bytesWritten).toBeLessThan(PROBE_BYTES);
}

async function writeOversized(
  res: http.ServerResponse,
  tail: Buffer,
  paceMs: number,
  prefix: Buffer = Buffer.alloc(0)
): Promise<void> {
  const chunk = Buffer.alloc(CHUNK_BYTES, 0x41);
  let bytesWritten = 0;
  let tailWritten = false;
  let clientAborted = false;

  const markAborted = () => {
    clientAborted = true;
  };
  res.on('close', markAborted);
  res.on('error', markAborted);
  res.socket?.on('close', markAborted);
  res.socket?.on('error', markAborted);
  res.socket?.setNoDelay(true);

  res.writeHead(200, { 'Content-Type': 'text/xml; charset=utf-8' });

  const stillOpen = (): boolean =>
    !clientAborted && !res.destroyed && !res.writableEnded && !!res.socket && !res.socket.destroyed;

  if (prefix.length > 0 && stillOpen()) {
    try {
      res.write(prefix);
      bytesWritten += prefix.length;
    } catch {
      clientAborted = true;
    }
  }

  while (stillOpen() && bytesWritten < PROBE_BYTES) {
    try {
      const ok = res.write(chunk);
      bytesWritten += chunk.length;
      if (!ok) {
        const outcome = await Promise.race([
          new Promise<'drain'>((resolve) => res.once('drain', () => resolve('drain'))),
          new Promise<'close'>((resolve) => res.once('close', () => resolve('close'))),
          delay(500).then(() => 'stalled' as const)
        ]);
        if (outcome !== 'drain') {
          clientAborted = true;
          break;
        }
      }
    } catch {
      clientAborted = true;
      break;
    }
    if (paceMs > 0) await delay(paceMs);
    if (!stillOpen()) {
      clientAborted = true;
      break;
    }
  }

  if (stillOpen()) {
    try {
      res.write(tail);
      bytesWritten += tail.length;
      tailWritten = true;
      res.end();
    } catch {
      clientAborted = true;
    }
  } else {
    clientAborted = true;
  }

  publishSession({ bytesWritten, tailWritten, clientAborted });

  if (!tailWritten && !res.writableEnded) {
    res.destroy();
  }
}

function endXml(res: http.ServerResponse, body: string): void {
  res.writeHead(200, { 'Content-Type': 'text/xml; charset=utf-8' });
  res.end(body);
}

function listUdpPorts(pid: number): number[] {
  const inodes = new Set<string>();
  const fdDir = `/proc/${pid}/fd`;
  let fds: string[] = [];
  try {
    fds = fs.readdirSync(fdDir);
  } catch {
    return [];
  }
  for (const fd of fds) {
    try {
      const target = fs.readlinkSync(`${fdDir}/${fd}`);
      const match = /^socket:\[(\d+)\]$/.exec(target);
      if (match) inodes.add(match[1]);
    } catch {
      // The fd can close between readdir and readlink.
    }
  }
  const ports: number[] = [];
  const table = fs.readFileSync('/proc/net/udp', 'utf8');
  for (const line of table.split('\n').slice(1)) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 10) continue;
    if (!inodes.has(parts[9])) continue;
    const portHex = parts[1].split(':')[1];
    if (!portHex) continue;
    const port = parseInt(portHex, 16);
    if (port > 0) ports.push(port);
  }
  return ports;
}

async function waitForNewUdpPorts(before: Set<number>): Promise<number[]> {
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    const fresh = listUdpPorts(process.pid).filter((port) => !before.has(port));
    if (fresh.length > 0) return fresh;
    await delay(20);
  }
  throw new Error('discovery socket did not bind');
}

function injectSsdpLocation(port: number): Promise<void> {
  const payload = Buffer.from(
    [
      'HTTP/1.1 200 OK',
      `LOCATION: http://${HOST}:${SONOS_PORT}/xml/device_description.xml`,
      'ST: urn:schemas-upnp-org:device:ZonePlayer:1',
      'USN: uuid:RINCON_TEST::urn:schemas-upnp-org:device:ZonePlayer:1',
      '',
      ''
    ].join('\r\n')
  );
  return new Promise((resolve, reject) => {
    const sock = dgram.createSocket('udp4');
    sock.send(payload, port, HOST, (err) => {
      sock.close();
      if (err) reject(err);
      else resolve();
    });
  });
}

beforeAll(async () => {
  server = http.createServer((req, res) => {
    req.on('error', () => undefined);
    res.on('error', () => undefined);
    req.resume();

    const url = req.url || '/';
    if (req.method === 'POST' && url === '/DeviceProperties/Control') {
      if (mode === 'small-soap') {
        endXml(res, '<CurrentZoneName>Living Room</CurrentZoneName>');
        return;
      }
      if (mode === 'soap-empty') {
        endXml(res, '<s:Envelope></s:Envelope>');
        return;
      }
      if (mode === 'oversized-soap' || mode === 'oversized-soap-slow') {
        const pace = mode === 'oversized-soap-slow' ? 200 : 0;
        void writeOversized(res, SOAP_TAIL, pace).catch(() => {
          if (!res.writableEnded) res.destroy();
        });
        return;
      }
    }

    if (req.method === 'GET' && url === '/status/info') {
      if (mode === 'small-status') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"roomName":"Kitchen"}');
        return;
      }
      if (mode === 'oversized-status' || mode === 'soap-empty') {
        void writeOversized(res, STATUS_TAIL, 0, STATUS_PREFIX).catch(() => {
          if (!res.writableEnded) res.destroy();
        });
        return;
      }
    }

    if (req.method === 'POST' && url === '/ZoneGroupTopology/Control') {
      if (mode === 'oversized-zone-group') {
        void writeOversized(res, ZONE_TAIL, 0).catch(() => {
          if (!res.writableEnded) res.destroy();
        });
        return;
      }
    }

    if (req.method === 'POST' && url === '/MediaRenderer/AVTransport/Control') {
      if (mode === 'oversized-avtransport') {
        void writeOversized(res, AV_TAIL, 0).catch(() => {
          if (!res.writableEnded) res.destroy();
        });
        return;
      }
    }

    res.writeHead(404);
    res.end();
  });
  server.on('clientError', (_err, socket) => {
    socket.destroy();
  });
  await new Promise<void>((resolve) => {
    server.listen(SONOS_PORT, HOST, () => resolve());
  });
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
});

describe('Sonos discovery response limits', () => {
  it('still reads a normal room name from GetZoneAttributes', async () => {
    mode = 'small-soap';
    const room = await openSonos(new SonosAdapter()).getZoneNameViaSoap(HOST);
    expect(room).toBe('Living Room');
  });

  it('still reads a normal room name from the status endpoint', async () => {
    mode = 'small-status';
    const room = await openSonos(new SonosAdapter()).fetchRoomNameFromStatus(HOST);
    expect(room).toBe('Kitchen');
  });

  it('does not retain a GetZoneAttributes body past the cap', async () => {
    mode = 'oversized-soap';
    const sessionP = nextSession();
    const roomP = openSonos(new SonosAdapter()).getZoneNameViaSoap(HOST);
    const session = await sessionP;
    const room = await roomP;
    expectCapped(session);
    expect(room).not.toBe('PwnedRoom');
  });

  it('does not retain a status body past the cap when SOAP has no room name', async () => {
    mode = 'soap-empty';
    const sessionP = nextSession();
    const roomP = openSonos(new SonosAdapter()).fetchRoomName(HOST);
    const session = await sessionP;
    const room = await roomP;
    expectCapped(session);
    expect(room).not.toBe('PwnedRoom');
  });

  it('does not retain a direct status body past the cap', async () => {
    mode = 'oversized-status';
    const sessionP = nextSession();
    const roomP = openSonos(new SonosAdapter()).fetchRoomNameFromStatus(HOST);
    const session = await sessionP;
    const room = await roomP;
    expectCapped(session);
    expect(room).not.toBe('PwnedRoom');
  });

  it('stops reading when the peer keeps sending past the inactivity timeout', async () => {
    mode = 'oversized-soap-slow';
    const sessionP = nextSession(10000);
    const roomP = openSonos(new SonosAdapter()).getZoneNameViaSoap(HOST);
    const session = await sessionP;
    const room = await roomP;
    expectCapped(session);
    expect(room).not.toBe('PwnedRoom');
  }, 15000);

  it('does not retain the room-name response reached from SSDP discovery', async () => {
    mode = 'oversized-soap';
    const sessionP = nextSession();
    const before = new Set(listUdpPorts(process.pid));
    const adapter = new SonosAdapter();
    const discoveredP = adapter.discover();
    const ports = await waitForNewUdpPorts(before);
    for (const port of ports) {
      await injectSsdpLocation(port);
    }
    const session = await sessionP;
    const devices = await discoveredP;
    expectCapped(session);
    expect(devices.some((device) => device.room === 'PwnedRoom' || device.name === 'PwnedRoom')).toBe(
      false
    );
  }, 15000);

  it('does not retain a ZoneGroupState body for a speaker address', async () => {
    mode = 'oversized-zone-group';
    const sessionP = nextSession();
    const xmlP = openSonos(new SonosAdapter()).getZoneGroupState(HOST);
    const session = await sessionP;
    const xml = await xmlP;
    expectCapped(session);
    expect(xml ?? '').not.toContain('SENTINELCOORD');
  });

  it('does not retain a ZoneGroupState body when connect filters coordinators', async () => {
    mode = 'oversized-zone-group';
    const sessionP = nextSession();
    const connectP = new SonosAdapter()
      .connect('http://127.0.0.1:8000/stream.mp3', [`${HOST}:${SONOS_PORT}`])
      .then(
        () => 'resolved' as const,
        () => 'rejected' as const
      );
    const session = await sessionP;
    await connectP;
    expectCapped(session);
  });

  it('does not retain a GetTransportInfo body past the cap', async () => {
    mode = 'oversized-avtransport';
    const sessionP = nextSession();
    const stateP = openSonos(new SonosAdapter()).getTransportState(HOST);
    const session = await sessionP;
    const state = await stateP;
    expectCapped(session);
    expect(state).not.toBe('PLAYING');
  });

  it('does not retain a GetMediaInfo body past the cap', async () => {
    mode = 'oversized-avtransport';
    const sessionP = nextSession();
    const infoP = openSonos(new SonosAdapter()).getMediaInfo(HOST);
    const session = await sessionP;
    const info = await infoP;
    expectCapped(session);
    expect(info?.uri ?? '').not.toContain('sentinel');
  });

  it('does not retain an AVTransport SOAP body past the cap', async () => {
    mode = 'oversized-avtransport';
    const sessionP = nextSession();
    const callP = openSonos(new SonosAdapter())
      .soapRequest(HOST, 'AVTransport', 'Stop', '<InstanceID>0</InstanceID>')
      .then(
        () => 'resolved' as const,
        () => 'rejected' as const
      );
    const session = await sessionP;
    await callP;
    expectCapped(session);
  });
});
