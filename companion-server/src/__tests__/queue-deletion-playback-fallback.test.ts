import { execFileSync, spawn, type ChildProcess } from 'child_process';
import * as dgram from 'dgram';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';

const COMPANION_ROOT = path.resolve(__dirname, '../..');
const API_PORT = 13000;
const WS_PORT = 18765;
const HTTP_STREAM_PORT = 18000;
const SPEAKER_PORT = 1400;
const SSDP_PORT = 1900;

interface QueueTrack {
  uri: string;
  title: string;
}

interface SoapCall {
  action: string;
  uri: string | null;
}

interface Ipv4Address {
  iface: string;
  address: string;
}

const ORIGINAL_QUEUE: QueueTrack[] = [
  { uri: 'x-file-cifs://music/library/track-a.mp3', title: 'Track A' },
  { uri: 'x-file-cifs://music/library/track-b.mp3', title: 'Track B' }
];

function listExternalIpv4(): Ipv4Address[] {
  const found: Ipv4Address[] = [];
  const interfaces = os.networkInterfaces();
  for (const iface of Object.keys(interfaces)) {
    for (const config of interfaces[iface] || []) {
      if (config.family === 'IPv4' && !config.internal) {
        found.push({ iface, address: config.address });
      }
    }
  }
  return found;
}

function subnetOf(ip: string): string {
  return ip.split('.').slice(0, 3).join('.');
}

function addAddress(address: string, prefix: number, iface: string): void {
  try {
    execFileSync('sudo', ['-n', 'ip', 'addr', 'add', `${address}/${prefix}`, 'dev', iface], {
      stdio: 'pipe'
    });
  } catch (err) {
    const text = `${err instanceof Error ? err.message : String(err)}`;
    if (!text.includes('File exists')) {
      throw err;
    }
  }
}

function deleteAddress(address: string, prefix: number, iface: string): void {
  try {
    execFileSync('sudo', ['-n', 'ip', 'addr', 'del', `${address}/${prefix}`, 'dev', iface], {
      stdio: 'pipe'
    });
  } catch {
    // The address may already be gone when the suite tears down.
  }
}

function soapResponse(action: string, inner: string): string {
  return [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">',
    '<s:Body>',
    `<u:${action}Response xmlns:u="urn:schemas-upnp-org:service:AVTransport:1">`,
    inner,
    `</u:${action}Response>`,
    '</s:Body>',
    '</s:Envelope>'
  ].join('');
}

function readXmlTag(body: string, tag: string): string | null {
  const match = body.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`));
  return match ? match[1] : null;
}

/**
 * Speaks the slice of the Sonos UPnP API that SonosAdapter actually calls.
 * RemoveAllTracksFromQueue flushes the queue, which is the effect documented
 * for that action. The stand-in does not invent a second control path.
 */
class SpeakerFixture {
  readonly calls: SoapCall[] = [];
  queue: QueueTrack[] = ORIGINAL_QUEUE.map((track) => ({ ...track }));
  stopCount = 0;
  cancelOnFallback = false;
  fallbackStopSeen = false;
  apiStopFinishedBeforeClear: boolean | null = null;
  fallbackStopDone: Promise<void> | null = null;
  private server: http.Server | null = null;
  private ssdp: dgram.Socket | null = null;
  private clearRequested = false;

  constructor(
    private readonly speakerIp: string,
    private readonly postStop: () => Promise<void>
  ) {}

  reset(): void {
    this.calls.length = 0;
    this.queue = ORIGINAL_QUEUE.map((track) => ({ ...track }));
    this.stopCount = 0;
    this.cancelOnFallback = false;
    this.fallbackStopSeen = false;
    this.apiStopFinishedBeforeClear = null;
    this.fallbackStopDone = null;
    this.clearRequested = false;
  }

  streamUris(): string[] {
    return this.calls
      .map((call) => call.uri)
      .filter((uri): uri is string => typeof uri === 'string' && uri.length > 0);
  }

  async start(): Promise<void> {
    await this.listenHttp();
    await this.listenSsdp();
  }

  async stop(): Promise<void> {
    const closing: Array<Promise<void>> = [];
    if (this.server) {
      const server = this.server;
      this.server = null;
      closing.push(new Promise((resolve) => server.close(() => resolve())));
    }
    if (this.ssdp) {
      const ssdp = this.ssdp;
      this.ssdp = null;
      closing.push(new Promise((resolve) => ssdp.close(() => resolve())));
    }
    await Promise.all(closing);
  }

  private listenHttp(): Promise<void> {
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        const outcome = this.handleHttp(req.url || '/', req.headers['soapaction'], body);
        res.writeHead(outcome.status, { 'Content-Type': outcome.contentType });
        res.end(outcome.payload);
      });
    });
    this.server = server;
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(SPEAKER_PORT, this.speakerIp, () => resolve());
    });
  }

  private listenSsdp(): Promise<void> {
    const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    this.ssdp = socket;
    socket.on('message', (msg, rinfo) => {
      const text = msg.toString();
      if (!text.startsWith('M-SEARCH')) return;
      if (!/ZonePlayer:1/i.test(text)) return;
      const response = [
        'HTTP/1.1 200 OK',
        `LOCATION: http://${this.speakerIp}:${SPEAKER_PORT}/xml/device_description.xml`,
        'ST: urn:schemas-upnp-org:device:ZonePlayer:1',
        'USN: uuid:RINCON_SPEAKER',
        '',
        ''
      ].join('\r\n');
      socket.send(response, rinfo.port, rinfo.address);
    });
    return new Promise((resolve, reject) => {
      socket.once('error', reject);
      socket.bind(SSDP_PORT, () => {
        try {
          socket.addMembership('239.255.255.250');
        } catch (err) {
          reject(err);
          return;
        }
        resolve();
      });
    });
  }

  private handleHttp(
    urlPath: string,
    soapActionHeader: string | string[] | undefined,
    body: string
  ): { status: number; contentType: string; payload: string } {
    if (urlPath.startsWith('/status/info')) {
      return {
        status: 200,
        contentType: 'application/json',
        payload: JSON.stringify({ roomName: 'Office' })
      };
    }

    const header = Array.isArray(soapActionHeader) ? soapActionHeader[0] : soapActionHeader || '';
    const actionMatch = header.match(/#([A-Za-z0-9]+)/);
    const action = actionMatch ? actionMatch[1] : '';

    if (urlPath.startsWith('/DeviceProperties/Control') && action === 'GetZoneAttributes') {
      return {
        status: 200,
        contentType: 'text/xml',
        payload: soapResponse(action, '<CurrentZoneName>Office</CurrentZoneName>')
      };
    }

    if (urlPath.startsWith('/ZoneGroupTopology/Control') && action === 'GetZoneGroupState') {
      const zoneGroup = [
        '<ZoneGroupState>',
        '<ZoneGroups>',
        '<ZoneGroup Coordinator="RINCON_SPEAKER" ID="RINCON_SPEAKER:1">',
        `<ZoneGroupMember UUID="RINCON_SPEAKER" Location="http://${this.speakerIp}:${SPEAKER_PORT}/xml/device_description.xml" ZoneName="Office"/>`,
        '</ZoneGroup>',
        '</ZoneGroups>',
        '</ZoneGroupState>'
      ].join('');
      return {
        status: 200,
        contentType: 'text/xml',
        payload: soapResponse(action, zoneGroup)
      };
    }

    if (!urlPath.startsWith('/MediaRenderer/AVTransport/Control')) {
      return { status: 404, contentType: 'text/plain', payload: 'not found' };
    }

    const currentUri = readXmlTag(body, 'CurrentURI');
    const enqueuedUri = readXmlTag(body, 'EnqueuedURI');
    this.calls.push({ action, uri: currentUri || enqueuedUri });

    if (action === 'Stop') {
      this.stopCount += 1;
      if (this.cancelOnFallback && this.stopCount === 7) {
        this.fallbackStopSeen = true;
        this.fallbackStopDone = this.postStop()
          .then(() => {
            if (!this.clearRequested) this.apiStopFinishedBeforeClear = true;
          })
          .catch(() => {
            this.apiStopFinishedBeforeClear = false;
          });
      }
    }

    if (action === 'RemoveAllTracksFromQueue') {
      this.clearRequested = true;
      if (this.apiStopFinishedBeforeClear === null && this.fallbackStopSeen) {
        this.apiStopFinishedBeforeClear = false;
      }
      this.queue = [];
    }

    if (action === 'AddURIToQueue' && enqueuedUri) {
      this.queue.push({ uri: enqueuedUri, title: 'enqueued-by-companion' });
    }

    if (action === 'GetTransportInfo') {
      return {
        status: 200,
        contentType: 'text/xml',
        payload: soapResponse(action, '<CurrentTransportState>STOPPED</CurrentTransportState>')
      };
    }

    if (action === 'GetMediaInfo') {
      return {
        status: 200,
        contentType: 'text/xml',
        payload: soapResponse(action, '<CurrentURI></CurrentURI><NrTracks>2</NrTracks><MediaDuration>0:00:00</MediaDuration>')
      };
    }

    return { status: 200, contentType: 'text/xml', payload: soapResponse(action || 'Action', '') };
  }
}

describe('queue deletion through playback fallback', () => {
  let primaryIface = '';
  let speakerIp = '';
  let attackerHost = '';
  let fakeDeviceId = '';
  let addedSpeaker = false;
  let addedAttacker = false;
  let speaker: SpeakerFixture;
  let companion: ChildProcess | null = null;
  let companionLog = '';
  let socket: WebSocket | null = null;

  beforeAll(async () => {
    const existing = listExternalIpv4();
    if (existing.length === 0) {
      throw new Error('The companion host has no external IPv4 address to bind a speaker fixture to.');
    }
    primaryIface = existing[0].iface;
    const primarySubnet = subnetOf(existing[0].address);
    speakerIp = `${primarySubnet}.50`;
    if (speakerIp === existing[0].address) {
      speakerIp = `${primarySubnet}.60`;
    }
    const attackerSubnet = primarySubnet === '10.8.0' ? '10.9.0' : '10.8.0';
    attackerHost = `${attackerSubnet}.5`;
    fakeDeviceId = `${attackerSubnet}.9:1400`;

    if (!existing.some((item) => item.address === speakerIp)) {
      addAddress(speakerIp, 24, primaryIface);
      addedSpeaker = true;
    }
    if (!existing.some((item) => item.address === attackerHost)) {
      addAddress(attackerHost, 24, primaryIface);
      addedAttacker = true;
    }

    speaker = new SpeakerFixture(speakerIp, () => postJson('/api/stream/stop', {}));
    await speaker.start();
    companion = startCompanion();
    await waitForHealth();
    socket = await openAudioSocket();
  }, 30000);

  afterAll(async () => {
    if (socket && socket.readyState === WebSocket.OPEN) {
      socket.close();
    }
    if (companion && !companion.killed) {
      companion.kill('SIGTERM');
      await new Promise((resolve) => companion?.once('exit', () => resolve(undefined)));
    }
    if (speaker) await speaker.stop();
    if (addedSpeaker) deleteAddress(speakerIp, 24, primaryIface);
    if (addedAttacker) deleteAddress(attackerHost, 24, primaryIface);
  });

  beforeEach(() => {
    speaker.reset();
  });

  it('does not delete the discovered speaker queue when playback never reaches playing', async () => {
    const speakerId = await discoveredSpeakerId();
    const response = await postJson('/api/stream/start', {
      deviceIds: [fakeDeviceId, speakerId]
    });
    const responseText = await response.text();
    const hosts = directedStreamHosts(responseText);

    expect(speaker.queue.map((track) => track.uri), responseText).toEqual(ORIGINAL_QUEUE.map((track) => track.uri));
    expect(speaker.calls.map((call) => call.action)).not.toContain('RemoveAllTracksFromQueue');
    for (const host of hosts) {
      expect(subnetOf(host)).toBe(subnetOf(speakerIp));
    }
  }, 90000);

  it('does not delete the queue when the only requested speaker never reaches playing', async () => {
    const speakerId = await discoveredSpeakerId();
    const response = await postJson('/api/stream/start', {
      deviceIds: [speakerId]
    });
    const responseText = await response.text();

    expect(speaker.queue.map((track) => track.uri), responseText).toEqual(ORIGINAL_QUEUE.map((track) => track.uri));
    expect(speaker.calls.map((call) => call.action)).not.toContain('RemoveAllTracksFromQueue');
  }, 90000);

  it('does not delete the queue when stop arrives during the playback fallback', async () => {
    speaker.cancelOnFallback = true;
    const speakerId = await discoveredSpeakerId();
    const response = await postJson('/api/stream/start', {
      deviceIds: [fakeDeviceId, speakerId]
    });
    const responseText = await response.text();
    if (speaker.fallbackStopDone) await speaker.fallbackStopDone;

    expect(
      speaker.queue.map((track) => track.uri),
      `stops=${speaker.stopCount} stopFinishedBeforeClear=${String(speaker.apiStopFinishedBeforeClear)} body=${responseText}`
    ).toEqual(ORIGINAL_QUEUE.map((track) => track.uri));
    expect(speaker.calls.map((call) => call.action)).not.toContain('RemoveAllTracksFromQueue');
    for (const host of directedStreamHosts(responseText)) {
      expect(subnetOf(host)).toBe(subnetOf(speakerIp));
    }
  }, 90000);

  function startCompanion(): ChildProcess {
    const preload = path.join(__dirname, 'shorten-playback-delays.cjs');
    const env = { ...process.env };
    delete env.STREAM_HOST;
    delete env.NODE_OPTIONS;
    env.API_PORT = String(API_PORT);
    env.WS_PORT = String(WS_PORT);
    env.HTTP_STREAM_PORT = String(HTTP_STREAM_PORT);
    const child = spawn(
      process.execPath,
      ['-r', preload, '-r', 'ts-node/register/transpile-only', path.join(COMPANION_ROOT, 'src/index.ts')],
      { cwd: COMPANION_ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] }
    );
    const append = (chunk: Buffer) => {
      companionLog += chunk.toString();
      if (companionLog.length > 20000) companionLog = companionLog.slice(-20000);
    };
    child.stdout?.on('data', append);
    child.stderr?.on('data', append);
    return child;
  }

  async function waitForHealth(): Promise<void> {
    const deadline = Date.now() + 15000;
    let lastError = '';
    while (Date.now() < deadline) {
      if (companion && companion.exitCode !== null) {
        throw new Error(`Companion exited ${companion.exitCode} before it was healthy.\n${companionLog}`);
      }
      try {
        const response = await fetch(`http://127.0.0.1:${API_PORT}/api/health`);
        if (response.ok) return;
        lastError = `status ${response.status}`;
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error(`Companion health check failed: ${lastError}\n${companionLog}`);
  }

  function openAudioSocket(): Promise<WebSocket> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${WS_PORT}`);
      const timer = setTimeout(() => reject(new Error(`Audio socket did not open.\n${companionLog}`)), 5000);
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

  async function discoveredSpeakerId(): Promise<string> {
    const response = await fetch(`http://127.0.0.1:${API_PORT}/api/devices`);
    const body = (await response.json()) as Array<{ id: string; ip: string; type: string }>;
    const match = body.find((device) => device.type === 'sonos' && device.ip === speakerIp);
    if (!match) {
      throw new Error(`Discovery did not return ${speakerIp}. Body ${JSON.stringify(body)}\n${companionLog}`);
    }
    expect(match.id).toBe(`${speakerIp}:${SPEAKER_PORT}`);
    return match.id;
  }

  function directedStreamHosts(responseText: string): string[] {
    const hosts = new Set<string>();
    for (const uri of speaker.streamUris()) {
      const host = hostFromStreamUri(uri);
      if (host) hosts.add(host);
    }
    try {
      const parsed = JSON.parse(responseText) as { streamUrl?: string };
      const host = parsed.streamUrl ? hostFromStreamUri(parsed.streamUrl) : null;
      if (host) hosts.add(host);
    } catch {
      // A non-JSON error body has no stream URL to judge.
    }
    return Array.from(hosts);
  }
});

function hostFromStreamUri(uri: string): string | null {
  const matched = uri.match(/(\d{1,3}(?:\.\d{1,3}){3})/);
  return matched ? matched[1] : null;
}

function postJson(urlPath: string, payload: object): Promise<Response> {
  return fetch(`http://127.0.0.1:${API_PORT}${urlPath}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
}
