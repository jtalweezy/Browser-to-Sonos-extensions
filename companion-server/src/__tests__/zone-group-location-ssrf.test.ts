import * as dgram from 'dgram';
import * as http from 'http';
import * as path from 'path';
import { ChildProcess, spawn } from 'child_process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { SonosAdapter } from '../adapters/sonos/sonos-adapter';

/**
 * Spec for coordinator selection. These tests fail while a zone-group
 * Location can redirect speaker control onto a host that discovery did not
 * return and the caller did not select.
 *
 * The selected speaker must still receive the control commands. Both members
 * are required: the selected address is replaced only when it appears in the
 * group whose Coordinator location names the other host.
 */

const SELECTED_HOST = '127.0.0.1';
const UNTRUSTED_HOST = '127.0.0.2';
const SPEAKER_PORT = 1400;
const SELECTED_ID = `${SELECTED_HOST}:${SPEAKER_PORT}`;
const SSDP_MULTICAST = '239.255.255.250';
const SSDP_PORT = 1900;
const API_PORT = 13011;
const WS_PORT = 18766;
const HTTP_STREAM_PORT = 18011;
const SELECTED_MARKER = 'SELECTED-HOST-BODY';
const UNTRUSTED_MARKER = 'UNTRUSTED-HOST-BODY';
const STREAM_URL = `http://${SELECTED_HOST}:${HTTP_STREAM_PORT}/stream.mp3`;

const COORDINATOR_UUID = 'RINCON_UNTRUSTED00001400';
const SELECTED_UUID = 'RINCON_SELECTED0000001400';

interface RecordedRequest {
  host: string;
  method: string;
  path: string;
  action: string | null;
  body: string;
}

type ControlMode = 'reject' | 'play';

const speakerState: {
  escapedTopology: boolean;
  controlMode: ControlMode;
  selectedPlaying: boolean;
  untrustedPlaying: boolean;
} = {
  escapedTopology: true,
  controlMode: 'reject',
  selectedPlaying: false,
  untrustedPlaying: false
};

const selectedHits: RecordedRequest[] = [];
const untrustedHits: RecordedRequest[] = [];

let selectedServer: http.Server;
let untrustedServer: http.Server;
let ssdp: dgram.Socket;
let companion: ChildProcess | null = null;
let companionLog = '';
let audioSocket: WebSocket | null = null;

function zoneGroupDocument(): string {
  return [
    '<ZoneGroups>',
    `<ZoneGroup Coordinator="${COORDINATOR_UUID}" ID="${COORDINATOR_UUID}:1">`,
    `<ZoneGroupMember UUID="${SELECTED_UUID}" Location="http://${SELECTED_HOST}:${SPEAKER_PORT}/xml/device_description.xml" ZoneName="Living Room"/>`,
    `<ZoneGroupMember UUID="${COORDINATOR_UUID}" Location="http://${UNTRUSTED_HOST}:${SPEAKER_PORT}/xml/device_description.xml" ZoneName="Office"/>`,
    '</ZoneGroup>',
    '</ZoneGroups>'
  ].join('');
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function zoneGroupSoap(): string {
  const inner = zoneGroupDocument();
  const payload = speakerState.escapedTopology ? escapeXml(inner) : inner;
  return [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">',
    '<s:Body>',
    '<u:GetZoneGroupStateResponse xmlns:u="urn:schemas-upnp-org:service:ZoneGroupTopology:1">',
    `<ZoneGroupState>${payload}</ZoneGroupState>`,
    '</u:GetZoneGroupStateResponse>',
    '</s:Body>',
    '</s:Envelope>'
  ].join('');
}

function actionOf(headers: http.IncomingHttpHeaders, body: string): string | null {
  const raw = headers.soapaction;
  const header = Array.isArray(raw) ? raw[0] : raw;
  if (header) {
    const match = header.match(/#([^"#]+)/);
    if (match) return match[1];
  }
  const fromBody = body.match(/<u:([A-Za-z0-9]+)/);
  return fromBody ? fromBody[1] : null;
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function sendXml(res: http.ServerResponse, status: number, body: string): void {
  res.writeHead(status, { 'Content-Type': 'text/xml; charset="utf-8"' });
  res.end(body);
}

function controlResponse(host: string, action: string, res: http.ServerResponse): void {
  const marker = host === SELECTED_HOST ? SELECTED_MARKER : UNTRUSTED_MARKER;
  if (speakerState.controlMode === 'reject') {
    sendXml(res, 500, `${marker} ${action}`);
    return;
  }

  if (action === 'Play') {
    if (host === SELECTED_HOST) speakerState.selectedPlaying = true;
    else speakerState.untrustedPlaying = true;
  }

  if (action === 'GetTransportInfo') {
    const playing = host === SELECTED_HOST
      ? speakerState.selectedPlaying
      : speakerState.untrustedPlaying;
    const state = playing ? 'PLAYING' : 'STOPPED';
    sendXml(res, 200, `<CurrentTransportState>${state}</CurrentTransportState>`);
    return;
  }

  if (action === 'GetMediaInfo') {
    sendXml(
      res,
      200,
      '<CurrentURI>http://selected/stream.mp3</CurrentURI><NrTracks>1</NrTracks><MediaDuration>0:00:00</MediaDuration>'
    );
    return;
  }

  sendXml(res, 200, '<ok/>');
}

function createSpeaker(host: string, hits: RecordedRequest[]): Promise<http.Server> {
  const server = http.createServer(async (req, res) => {
    const body = await readBody(req);
    const action = actionOf(req.headers, body);
    hits.push({
      host,
      method: req.method || '',
      path: req.url || '',
      action,
      body
    });

    if (req.url === '/status/info') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ roomName: 'Living Room' }));
      return;
    }

    if (action === 'GetZoneAttributes') {
      sendXml(res, 200, '<CurrentZoneName>Living Room</CurrentZoneName>');
      return;
    }

    if (action === 'GetZoneGroupState') {
      sendXml(res, 200, zoneGroupSoap());
      return;
    }

    controlResponse(host, action || 'unknown', res);
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(SPEAKER_PORT, host, () => resolve(server));
  });
}

function startSsdp(): Promise<dgram.Socket> {
  const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
  socket.on('message', (msg, rinfo) => {
    const text = msg.toString();
    if (!text.includes('M-SEARCH')) return;
    if (!text.includes('ZonePlayer') && !text.includes('ssdp:all')) return;
    const response = [
      'HTTP/1.1 200 OK',
      'CACHE-CONTROL: max-age=1800',
      `LOCATION: http://${SELECTED_HOST}:${SPEAKER_PORT}/xml/device_description.xml`,
      'ST: urn:schemas-upnp-org:device:ZonePlayer:1',
      `USN: uuid:${SELECTED_UUID}::urn:schemas-upnp-org:device:ZonePlayer:1`,
      '',
      ''
    ].join('\r\n');
    socket.send(response, rinfo.port, rinfo.address);
  });

  return new Promise((resolve, reject) => {
    socket.once('error', reject);
    socket.bind(SSDP_PORT, () => {
      socket.addMembership(SSDP_MULTICAST);
      resolve(socket);
    });
  });
}

function httpCall(
  method: string,
  urlString: string,
  body?: string
): Promise<{ status: number; body: string }> {
  const url = new URL(urlString);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        method,
        hostname: url.hostname,
        port: url.port,
        path: `${url.pathname}${url.search}`,
        headers: body
          ? {
              'Content-Type': 'application/json',
              'Content-Length': Buffer.byteLength(body)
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

async function waitForHealth(): Promise<void> {
  const deadline = Date.now() + 10000;
  let lastError = '';
  while (Date.now() < deadline) {
    try {
      const res = await httpCall('GET', `http://127.0.0.1:${API_PORT}/api/health`);
      if (res.status === 200) return;
      lastError = `status ${res.status}`;
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`companion did not start: ${lastError}\n${companionLog}`);
}

function startCompanion(): ChildProcess {
  const child = spawn(
    process.execPath,
    ['-r', 'ts-node/register/transpile-only', path.join('src', 'index.ts')],
    {
      cwd: path.resolve(__dirname, '../..'),
      env: {
        ...process.env,
        API_PORT: String(API_PORT),
        WS_PORT: String(WS_PORT),
        HTTP_STREAM_PORT: String(HTTP_STREAM_PORT),
        STREAM_HOST: SELECTED_HOST
      },
      stdio: ['ignore', 'pipe', 'pipe']
    }
  );
  child.stdout?.on('data', (chunk: Buffer) => {
    companionLog += chunk.toString();
  });
  child.stderr?.on('data', (chunk: Buffer) => {
    companionLog += chunk.toString();
  });
  return child;
}

function openAudioSocket(): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${WS_PORT}`);
    ws.once('open', () => resolve(ws));
    ws.once('error', reject);
  });
}

function resetSpeakers(escapedTopology: boolean, controlMode: ControlMode): void {
  speakerState.escapedTopology = escapedTopology;
  speakerState.controlMode = controlMode;
  speakerState.selectedPlaying = false;
  speakerState.untrustedPlaying = false;
  selectedHits.length = 0;
  untrustedHits.length = 0;
}

function actions(hits: RecordedRequest[]): string[] {
  return hits.map((hit) => hit.action || `${hit.method} ${hit.path}`);
}

function assertControlStayedOnSelectedSpeaker(requiredActions: string[]): void {
  expect(actions(untrustedHits)).toEqual([]);
  expect(actions(selectedHits)).toEqual(expect.arrayContaining(requiredActions));
}

async function postStart(): Promise<{ status: number; body: string }> {
  return httpCall(
    'POST',
    `http://127.0.0.1:${API_PORT}/api/stream/start`,
    JSON.stringify({ deviceIds: [SELECTED_ID] })
  );
}

describe('zone-group coordinator locations', () => {
  beforeAll(async () => {
    selectedServer = await createSpeaker(SELECTED_HOST, selectedHits);
    untrustedServer = await createSpeaker(UNTRUSTED_HOST, untrustedHits);
    ssdp = await startSsdp();
    companion = startCompanion();
    await waitForHealth();
    audioSocket = await openAudioSocket();
  }, 20000);

  afterAll(async () => {
    if (audioSocket) {
      audioSocket.close();
      audioSocket = null;
    }
    if (companion && companion.exitCode === null) {
      companion.kill('SIGTERM');
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          companion?.kill('SIGKILL');
          resolve();
        }, 3000);
        companion?.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    await new Promise<void>((resolve) => ssdp.close(() => resolve()));
    await new Promise<void>((resolve, reject) => {
      selectedServer.close((err) => (err ? reject(err) : resolve()));
    });
    await new Promise<void>((resolve, reject) => {
      untrustedServer.close((err) => (err ? reject(err) : resolve()));
    });
  });

  it(
    'start does not send control or return error bodies for a host named only in escaped zone-group XML',
    async () => {
      resetSpeakers(true, 'reject');
      const started = await postStart();

      expect(started.status).toBe(500);
      expect(started.body).toContain('SOAP SetAVTransportURI failed');
      expect(started.body).toContain(SELECTED_MARKER);
      expect(started.body).not.toContain(UNTRUSTED_MARKER);
      expect(actions(selectedHits)).toContain('GetZoneGroupState');
      assertControlStayedOnSelectedSpeaker([
        'Stop',
        'SetAVTransportURI',
        'RemoveAllTracksFromQueue',
        'AddURIToQueue'
      ]);

      const stopped = await httpCall('POST', `http://127.0.0.1:${API_PORT}/api/stream/stop`);
      expect(stopped.status).toBe(200);
      expect(actions(untrustedHits)).toEqual([]);
      expect(actions(selectedHits)).toContain('Stop');
    },
    30000
  );

  it(
    'start does not control a host named only in raw zone-group XML',
    async () => {
      resetSpeakers(false, 'reject');
      const started = await postStart();

      expect(started.status).toBe(500);
      expect(started.body).toContain(SELECTED_MARKER);
      expect(started.body).not.toContain(UNTRUSTED_MARKER);
      expect(actions(selectedHits)).toContain('GetZoneGroupState');
      assertControlStayedOnSelectedSpeaker([
        'Stop',
        'SetAVTransportURI',
        'RemoveAllTracksFromQueue',
        'AddURIToQueue'
      ]);
    },
    30000
  );

  it(
    'start sends play and transport queries to the selected speaker when zone-group XML names another host',
    async () => {
      resetSpeakers(true, 'play');
      const started = await postStart();

      expect(started.status).toBe(200);
      expect(started.body).not.toContain(UNTRUSTED_MARKER);
      expect(actions(selectedHits)).toContain('GetZoneGroupState');
      assertControlStayedOnSelectedSpeaker([
        'Stop',
        'SetAVTransportURI',
        'GetTransportInfo',
        'GetMediaInfo',
        'Play'
      ]);
    },
    40000
  );

  it(
    'pause and disconnect stay on the selected speaker when zone-group XML names another host',
    async () => {
      resetSpeakers(true, 'play');
      const adapter = new SonosAdapter();
      await adapter.connect(STREAM_URL, [SELECTED_ID]);
      await adapter.pause();
      await adapter.disconnect();

      expect(actions(selectedHits)).toContain('GetZoneGroupState');
      assertControlStayedOnSelectedSpeaker(['Pause', 'Stop']);
    },
    15000
  );
});
