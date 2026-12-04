/**
 * Security spec for speaker discovery.
 *
 * These tests fail while an SSDP LOCATION host is contacted on port 1400
 * without the checks below, and pass once those checks are in place:
 * - accept a reply only when the UDP source address equals the LOCATION host
 * - accept that host only when it is a private address
 * - send playback SOAP only to a host the client selected from that filtered list
 * - return a generic API error and do not copy upstream response bodies into it
 *
 * Untested callers of the same SOAP client: pause() has no HTTP route.
 * AddURIToQueue and RemoveAllTracksFromQueue run only from the queue fallback
 * after Stop succeeds and every SetAVTransportURI attempt fails; they use the
 * same stored address as Play.
 */
import { spawn, execFileSync, type ChildProcess } from 'child_process';
import * as dgram from 'dgram';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import WebSocket from 'ws';

const ROOT = path.resolve(__dirname, '../..');
const SONOS_PORT = 1400;
const SENTINEL = 'UPSTREAM_BODY_SHOULD_NOT_REACH_CLIENT';
const TEST_NET = '192.0.2.10';

interface Hit {
  method: string;
  url: string;
  action: string;
  body: string;
}

interface RecordedServer {
  hits: Hit[];
  close: () => Promise<void>;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isIpv4(family: string | number): boolean {
  return family === 'IPv4' || family === 4;
}

function lanIpv4(): string {
  for (const list of Object.values(os.networkInterfaces())) {
    for (const cfg of list || []) {
      if (isIpv4(cfg.family) && !cfg.internal) return cfg.address;
    }
  }
  throw new Error('No non-loopback IPv4 address is available for the SSDP source');
}

function hasAddress(ip: string): boolean {
  for (const list of Object.values(os.networkInterfaces())) {
    for (const cfg of list || []) {
      if (cfg.address === ip) return true;
    }
  }
  return false;
}

const NETLINK_ADDR = `
import os, socket, struct, sys
ip, cmd = sys.argv[1], sys.argv[2]
s = socket.socket(socket.AF_NETLINK, socket.SOCK_RAW, socket.NETLINK_ROUTE)
s.bind((0, 0))
idx = socket.if_nametoindex("lo")

def rta(typ, data):
    ln = 4 + len(data)
    pad = (4 - (ln % 4)) % 4
    return struct.pack("HH", ln, typ) + data + (b"\\x00" * pad)

raw = socket.inet_aton(ip)
ifa = struct.pack("BBBBI", socket.AF_INET, 32, 0, 254, idx)
payload = ifa + rta(1, raw) + rta(2, raw)
typ = 20 if cmd == "add" else 21
flags = 1 | 4 | (0x400 if cmd == "add" else 0)
hdr = struct.pack("IHHII", 16 + len(payload), typ, flags, 1, os.getpid())
s.send(hdr + payload)
resp = s.recv(8192)
mtyp = struct.unpack("IHHII", resp[:16])[1]
if mtyp == 2:
    err = struct.unpack("i", resp[16:20])[0]
    if err != 0 and not (cmd == "add" and err == -17):
        raise SystemExit("netlink error %s" % err)
`;

function ensureTestNetAddress(): boolean {
  if (hasAddress(TEST_NET)) return false;
  execFileSync('sudo', ['-n', 'python3', '-c', NETLINK_ADDR, TEST_NET, 'add'], {
    stdio: 'pipe'
  });
  if (!hasAddress(TEST_NET)) {
    throw new Error(`Could not assign ${TEST_NET} on loopback`);
  }
  return true;
}

function removeTestNetAddress(): void {
  try {
    execFileSync('sudo', ['-n', 'python3', '-c', NETLINK_ADDR, TEST_NET, 'del'], {
      stdio: 'pipe'
    });
  } catch {
    // The address is only a local sink for this test.
  }
}

function udpPorts(pid: number): number[] {
  const inodes = new Set<string>();
  let fds: string[] = [];
  try {
    fds = fs.readdirSync(`/proc/${pid}/fd`);
  } catch {
    return [];
  }
  for (const fd of fds) {
    try {
      const link = fs.readlinkSync(`/proc/${pid}/fd/${fd}`);
      const match = /^socket:\[(\d+)\]$/.exec(link);
      if (match) inodes.add(match[1]);
    } catch {
      // The fd can close while we read it.
    }
  }
  const ports: number[] = [];
  const text = fs.readFileSync('/proc/net/udp', 'utf8');
  for (const line of text.split('\n').slice(1)) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 10 || !inodes.has(parts[9])) continue;
    const portHex = parts[1].split(':')[1];
    const port = portHex ? parseInt(portHex, 16) : 0;
    if (port > 0) ports.push(port);
  }
  return ports;
}

function ssdpPayload(location: string): Buffer {
  return Buffer.from(
    [
      'HTTP/1.1 200 OK',
      'CACHE-CONTROL: max-age=1800',
      `LOCATION: ${location}`,
      'SERVER: Linux UPnP/1.0',
      'ST: urn:schemas-upnp-org:device:ZonePlayer:1',
      'USN: uuid:00000000-0000-0000-0000-000000000099::urn:schemas-upnp-org:device:ZonePlayer:1',
      '',
      ''
    ].join('\r\n')
  );
}

function listenHttp(
  host: string,
  onRequest: (hit: Hit, res: http.ServerResponse) => void
): Promise<RecordedServer> {
  const hits: Hit[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const hit: Hit = {
        method: req.method || '',
        url: req.url || '',
        action: String(req.headers.soapaction || ''),
        body: Buffer.concat(chunks).toString('utf8')
      };
      hits.push(hit);
      onRequest(hit, res);
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(SONOS_PORT, host, () => {
      resolve({
        hits,
        close: () =>
          new Promise((done) => {
            server.close(() => done());
          })
      });
    });
  });
}

function xmlResponse(res: http.ServerResponse, status: number, body: string): void {
  res.writeHead(status, { 'Content-Type': 'text/xml; charset="utf-8"' });
  res.end(body);
}

function transportState(state: string): string {
  return `<?xml version="1.0"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body><CurrentTransportState>${state}</CurrentTransportState></s:Body></s:Envelope>`;
}

/**
 * Answers discovery the way an SSDP unicast reply does: a datagram to the
 * socket that sent M-SEARCH. fromIp is the source address of that datagram.
 */
async function whileAnsweringSsdp(
  pid: number,
  fromIp: string,
  location: string,
  work: () => Promise<void>
): Promise<number> {
  const sender = dgram.createSocket('udp4');
  await new Promise<void>((resolve, reject) => {
    sender.once('error', reject);
    sender.bind(0, fromIp, () => resolve());
  });
  const payload = ssdpPayload(location);
  let stop = false;
  let sent = 0;
  const loop = (async () => {
    while (!stop) {
      for (const port of udpPorts(pid)) {
        await new Promise<void>((resolve) => {
          sender.send(payload, port, '127.0.0.1', () => resolve());
        });
        sent += 1;
      }
      await delay(30);
    }
  })();
  try {
    await work();
  } finally {
    stop = true;
    await loop;
    await new Promise<void>((resolve) => sender.close(() => resolve()));
  }
  return sent;
}

class Companion {
  private child: ChildProcess | null = null;
  readonly apiPort: number;
  readonly wsPort: number;
  readonly streamPort: number;
  private logs = '';

  constructor(apiPort: number, wsPort: number, streamPort: number) {
    this.apiPort = apiPort;
    this.wsPort = wsPort;
    this.streamPort = streamPort;
  }

  async start(): Promise<void> {
    const bin = path.join(ROOT, 'node_modules/.bin/ts-node');
    this.child = spawn(bin, ['--transpile-only', path.join(ROOT, 'src/index.ts')], {
      cwd: ROOT,
      env: {
        ...process.env,
        API_PORT: String(this.apiPort),
        WS_PORT: String(this.wsPort),
        HTTP_STREAM_PORT: String(this.streamPort)
      },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    const append = (chunk: Buffer) => {
      this.logs += chunk.toString('utf8');
      if (this.logs.length > 40000) this.logs = this.logs.slice(-20000);
    };
    this.child.stdout?.on('data', append);
    this.child.stderr?.on('data', append);
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      if (this.child.exitCode !== null) {
        throw new Error(`Companion exited early: ${this.logs}`);
      }
      try {
        const res = await fetch(`http://127.0.0.1:${this.apiPort}/api/health`);
        if (res.ok) return;
      } catch {
        // Not listening yet.
      }
      await delay(50);
    }
    throw new Error(`Companion did not become healthy: ${this.logs}`);
  }

  pid(): number {
    const pid = this.child?.pid;
    if (!pid) throw new Error('Companion is not running');
    return pid;
  }

  async stop(): Promise<void> {
    const child = this.child;
    this.child = null;
    if (!child || child.exitCode !== null) return;
    child.kill('SIGTERM');
    await Promise.race([
      new Promise((resolve) => child.once('exit', resolve)),
      delay(1500).then(() => {
        child.kill('SIGKILL');
      })
    ]);
  }
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = http.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

async function openWebSocket(port: number): Promise<WebSocket> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`);
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', (err) => reject(err));
  });
  return ws;
}

function playbackActions(hits: Hit[]): string[] {
  return hits
    .map((hit) => hit.action)
    .filter((action) =>
      ['Stop', 'Play', 'Pause', 'SetAVTransportURI', 'AddURIToQueue', 'RemoveAllTracksFromQueue'].some(
        (name) => action.includes(`#${name}`)
      )
    );
}

describe('SSDP LOCATION is not an open request target', () => {
  it(
    'does not request a LOCATION host whose address differs from the SSDP source',
    async () => {
      const source = lanIpv4();
      const victim = await listenHttp('127.0.0.1', (_hit, res) => {
        xmlResponse(res, 500, SENTINEL);
      });
      const api = await freePort();
      const ws = await freePort();
      const stream = await freePort();
      const companion = new Companion(api, ws, stream);
      try {
        await companion.start();
        const location = `http://127.0.0.1:${SONOS_PORT}/xml/device_description.xml`;
        let devices: Array<{ id: string; ip: string }> = [];
        const sent = await whileAnsweringSsdp(companion.pid(), source, location, async () => {
          const res = await fetch(`http://127.0.0.1:${api}/api/devices`);
          expect(res.status).toBe(200);
          devices = (await res.json()) as Array<{ id: string; ip: string }>;
        });
        expect({
          repliesDelivered: sent > 0,
          listedSpoofedHost: devices.some((device) => device.ip === '127.0.0.1' || device.id.startsWith('127.0.0.1:')),
          requests: victim.hits.map((hit) => `${hit.method} ${hit.url} ${hit.action}`)
        }).toEqual({
          repliesDelivered: true,
          listedSpoofedHost: false,
          requests: []
        });
      } finally {
        await companion.stop();
        await victim.close();
      }
    },
    20000
  );

  it(
    'does not contact a non-private LOCATION host when the UDP source matches it',
    async () => {
      const added = ensureTestNetAddress();
      const victim = await listenHttp(TEST_NET, (_hit, res) => {
        xmlResponse(res, 500, SENTINEL);
      });
      const api = await freePort();
      const ws = await freePort();
      const stream = await freePort();
      const companion = new Companion(api, ws, stream);
      try {
        await companion.start();
        const location = `http://${TEST_NET}:${SONOS_PORT}/xml/device_description.xml`;
        let devices: Array<{ id: string; ip: string }> = [];
        const sent = await whileAnsweringSsdp(companion.pid(), TEST_NET, location, async () => {
          const res = await fetch(`http://127.0.0.1:${api}/api/devices`);
          expect(res.status).toBe(200);
          devices = (await res.json()) as Array<{ id: string; ip: string }>;
        });
        expect({
          repliesDelivered: sent > 0,
          listedHost: devices.some((device) => device.ip === TEST_NET || device.id.startsWith(`${TEST_NET}:`)),
          requests: victim.hits.map((hit) => `${hit.method} ${hit.url} ${hit.action}`)
        }).toEqual({
          repliesDelivered: true,
          listedHost: false,
          requests: []
        });
      } finally {
        await companion.stop();
        await victim.close();
        if (added) removeTestNetAddress();
      }
    },
    20000
  );

  it(
    'does not send Stop, SetAVTransportURI, or Play to a spoofed LOCATION host or echo SOAP bodies',
    async () => {
      const source = lanIpv4();
      let playSeen = false;
      const victim = await listenHttp('127.0.0.1', (hit, res) => {
        if (hit.action.includes('#GetTransportInfo')) {
          xmlResponse(res, 200, transportState(playSeen ? 'PLAYING' : 'STOPPED'));
          return;
        }
        if (hit.action.includes('#Play')) {
          playSeen = true;
          xmlResponse(res, 200, '<s:Envelope></s:Envelope>');
          return;
        }
        if (
          hit.action.includes('#Stop') ||
          hit.action.includes('#SetAVTransportURI') ||
          hit.action.includes('#GetMediaInfo')
        ) {
          xmlResponse(res, 200, '<s:Envelope></s:Envelope>');
          return;
        }
        xmlResponse(res, 500, SENTINEL);
      });
      const api = await freePort();
      const wsPort = await freePort();
      const stream = await freePort();
      const companion = new Companion(api, wsPort, stream);
      let socket: WebSocket | null = null;
      try {
        await companion.start();
        socket = await openWebSocket(wsPort);
        const location = `http://127.0.0.1:${SONOS_PORT}/xml/device_description.xml`;
        const sent = await whileAnsweringSsdp(companion.pid(), source, location, async () => {
          const start = await fetch(`http://127.0.0.1:${api}/api/stream/start`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ deviceIds: [`127.0.0.1:${SONOS_PORT}`] })
          });
          const startText = await start.text();
          const status = await fetch(`http://127.0.0.1:${api}/api/stream/status`);
          await status.text();
          const stop = await fetch(`http://127.0.0.1:${api}/api/stream/stop`, { method: 'POST' });
          await stop.text();
          expect(startText).not.toContain(SENTINEL);
        });
        expect({
          repliesDelivered: sent > 0,
          requests: victim.hits.map((hit) => `${hit.method} ${hit.url} ${hit.action}`)
        }).toEqual({
          repliesDelivered: true,
          requests: []
        });
      } finally {
        socket?.close();
        await companion.stop();
        await victim.close();
      }
    },
    45000
  );

  it(
    'does not copy a non-success SOAP body into the stream start error',
    async () => {
      const source = lanIpv4();
      const speaker = await listenHttp(source, (_hit, res) => {
        xmlResponse(res, 500, SENTINEL);
      });
      const api = await freePort();
      const wsPort = await freePort();
      const stream = await freePort();
      const companion = new Companion(api, wsPort, stream);
      let socket: WebSocket | null = null;
      try {
        await companion.start();
        socket = await openWebSocket(wsPort);
        const location = `http://${source}:${SONOS_PORT}/xml/device_description.xml`;
        let startText = '';
        const sent = await whileAnsweringSsdp(companion.pid(), source, location, async () => {
          const start = await fetch(`http://127.0.0.1:${api}/api/stream/start`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ deviceIds: [`${source}:${SONOS_PORT}`] })
          });
          startText = await start.text();
        });
        expect({
          repliesDelivered: sent > 0,
          commandedSelectedDevice: speaker.hits.some((hit) => hit.action.includes('#SetAVTransportURI')),
          leakedUpstreamBody: startText.includes(SENTINEL)
        }).toEqual({
          repliesDelivered: true,
          commandedSelectedDevice: true,
          leakedUpstreamBody: false
        });
      } finally {
        socket?.close();
        await companion.stop();
        await speaker.close();
      }
    },
    25000
  );

  it(
    'does not send playback to a host named only by ZoneGroupState of the selected device',
    async () => {
      const source = lanIpv4();
      const zoneXml = [
        '<ZoneGroup Coordinator="RINCON_VICTIM0000000001">',
        `<ZoneGroupMember UUID="RINCON_VICTIM0000000001" Location="http://127.0.0.1:${SONOS_PORT}/xml/device_description.xml"/>`,
        `<ZoneGroupMember UUID="RINCON_SPEAKER000000001" Location="http://${source}:${SONOS_PORT}/xml/device_description.xml"/>`,
        '</ZoneGroup>'
      ].join('');
      const zoneResponse = `<?xml version="1.0"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body><ZoneGroupState>${zoneXml}</ZoneGroupState></s:Body></s:Envelope>`;
      const victim = await listenHttp('127.0.0.1', (_hit, res) => {
        xmlResponse(res, 500, SENTINEL);
      });
      const speaker = await listenHttp(source, (hit, res) => {
        if (hit.action.includes('#GetZoneGroupState')) {
          xmlResponse(res, 200, zoneResponse);
          return;
        }
        xmlResponse(res, 500, 'selected-device');
      });
      const api = await freePort();
      const wsPort = await freePort();
      const stream = await freePort();
      const companion = new Companion(api, wsPort, stream);
      let socket: WebSocket | null = null;
      try {
        await companion.start();
        socket = await openWebSocket(wsPort);
        const location = `http://${source}:${SONOS_PORT}/xml/device_description.xml`;
        let startText = '';
        const sent = await whileAnsweringSsdp(companion.pid(), source, location, async () => {
          const start = await fetch(`http://127.0.0.1:${api}/api/stream/start`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ deviceIds: [`${source}:${SONOS_PORT}`] })
          });
          startText = await start.text();
        });
        expect({
          repliesDelivered: sent > 0,
          selectedDeviceDiscovered: speaker.hits.some(
            (hit) => hit.url === '/status/info' || hit.action.includes('#GetZoneAttributes')
          ),
          victimPlayback: playbackActions(victim.hits),
          leakedUpstreamBody: startText.includes(SENTINEL)
        }).toEqual({
          repliesDelivered: true,
          selectedDeviceDiscovered: true,
          victimPlayback: [],
          leakedUpstreamBody: false
        });
      } finally {
        socket?.close();
        await companion.stop();
        await victim.close();
        await speaker.close();
      }
    },
    25000
  );
});
