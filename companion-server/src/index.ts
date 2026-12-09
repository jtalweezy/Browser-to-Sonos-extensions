import * as http from 'http';
import * as os from 'os';
import { WebSocketServer } from 'ws';
import { createTranscoder, checkFfmpegAvailable } from './transcoder';
import { StreamServer } from './stream-server';
import { SonosAdapter, PlaybackCancelledError } from './adapters/sonos/sonos-adapter';
import { UnifiAdapter } from './adapters/unifi/unifi-adapter';
import { Device, StreamStatus } from './types';
import { DeviceAdapter } from './adapters/types';
import { streamLog, websocketLog, transcoderLog, getLogsRaw } from './debug-logger';

const WS_PORT = parseInt(process.env.WS_PORT || '8765', 10);
const HTTP_STREAM_PORT = parseInt(process.env.HTTP_STREAM_PORT || '8000', 10);
const API_PORT = parseInt(process.env.API_PORT || '3000', 10);

const adapters: DeviceAdapter[] = [
  new SonosAdapter(),
  new UnifiAdapter()
];

let streamServer: StreamServer | null = null;
let wss: WebSocketServer | null = null;
let apiServer: http.Server | null = null;
let connectedDeviceIds: string[] = [];
let streamUrl: string | null = null;
// Bumped on every start and stop so a stop cancels any start still in flight.
let streamSession = 0;
let wsClientCount = 0;
let sonosDisconnectTimer: ReturnType<typeof setTimeout> | null = null;
const SONOS_DISCONNECT_GRACE_MS = 8000;

function shutdown(): void {
  if (wss) {
    wss.close();
    wss = null;
  }
  if (apiServer) {
    apiServer.close();
    apiServer = null;
  }
  if (streamServer) {
    streamServer.stop().catch(() => {});
    streamServer = null;
  }
  process.exit(0);
}

function getStreamHost(): string {
  const override = process.env.STREAM_HOST;
  if (override) return override;
  const interfaces = os.networkInterfaces();
  for (const name of Object.keys(interfaces)) {
    const iface = interfaces[name];
    if (!iface) continue;
    for (const config of iface) {
      if (config.family === 'IPv4' && !config.internal) {
        return config.address;
      }
    }
  }
  return 'localhost';
}

function subnetOf(ip: string): string {
  return ip.split('.').slice(0, 3).join('.');
}

/**
 * Pick the stream host from an interface that shares a subnet with a speaker
 * returned by discovery. Callers must pass discovered devices, never raw
 * request ids, so a client cannot steer the address speakers are told to fetch.
 */
function getStreamHostForDevices(discovered: Device[]): string {
  const override = process.env.STREAM_HOST;
  if (override) return override;
  const deviceSubnets = new Set(discovered.map((d) => subnetOf(d.ip)));
  if (deviceSubnets.size === 0) return getStreamHost();
  const interfaces = os.networkInterfaces();
  for (const name of Object.keys(interfaces)) {
    const iface = interfaces[name];
    if (!iface) continue;
    for (const config of iface) {
      if (config.family === 'IPv4' && !config.internal && config.address) {
        if (deviceSubnets.has(subnetOf(config.address))) {
          return config.address;
        }
      }
    }
  }
  return getStreamHost();
}

function setupStreamServer(): void {
  streamServer = new StreamServer(HTTP_STREAM_PORT);
  streamServer.start().then(() => {
    console.log(`HTTP stream server on port ${HTTP_STREAM_PORT}`);
  });
}

function setupWebSocket(): void {
  wss = new WebSocketServer({ port: WS_PORT });
  console.log(`WebSocket server on port ${WS_PORT}`);

  wss.on('connection', (ws) => {
    if (sonosDisconnectTimer) {
      clearTimeout(sonosDisconnectTimer);
      sonosDisconnectTimer = null;
    }
    wsClientCount++;
    websocketLog('client connected');
    let transcoderOk = true;
    const handleTranscoderError = (err: Error) => {
      if (!transcoderOk) return;
      transcoderOk = false;
      const msg = err.message || String(err);
      if (msg.includes('ENOENT') || msg.includes('not found') || msg.includes('FFmpeg')) {
        transcoderLog('FFmpeg not found. Install FFmpeg and add to PATH. Set FFMPEG_PATH if using custom location.', true);
      } else {
        transcoderLog(msg, true);
      }
      try {
        ws.close(1011, 'Transcoder failed');
      } catch {
        // Ignore if already closed
      }
    };
    try {
      const { input, output } = createTranscoder();
      input.on('error', handleTranscoderError);
      output.on('error', handleTranscoderError);

      output.on('data', (chunk: Buffer) => {
        if (transcoderOk) streamServer?.write(chunk);
      });

      ws.on('message', (data: Buffer) => {
        if (transcoderOk) input.write(data);
      });

      ws.on('close', async () => {
        input.end();
        wsClientCount = Math.max(0, wsClientCount - 1);
        websocketLog('client disconnected');
        if (streamUrl && connectedDeviceIds.length > 0 && wsClientCount === 0) {
          sonosDisconnectTimer = setTimeout(async () => {
            sonosDisconnectTimer = null;
            if (wsClientCount === 0 && streamUrl && connectedDeviceIds.length > 0) {
              streamSession++;
              for (const adapter of adapters) {
                await adapter.disconnect();
              }
              streamUrl = null;
              connectedDeviceIds = [];
              console.log('[stream] Disconnected Sonos (no WebSocket client after grace period)');
            }
          }, SONOS_DISCONNECT_GRACE_MS);
        }
      });

      ws.on('error', () => {
        input.destroy();
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      transcoderLog(`Failed to create transcoder: ${msg}`, true);
      try {
        ws.close(1011, 'Transcoder failed: FFmpeg not available');
      } catch {
        // Ignore
      }
    }
  });
}

function setupApi(): void {
  const server = http.createServer(async (req, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Access-Control-Allow-Origin', '*');

    if (req.method === 'OPTIONS') {
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      res.writeHead(204);
      res.end();
      return;
    }

    const url = req.url || '/';
    const path = url.split('?')[0];

    if (path === '/api/devices' && req.method === 'GET') {
      const all: Device[] = [];
      for (const adapter of adapters) {
        const devices = await adapter.discover();
        all.push(...devices);
      }
      res.writeHead(200);
      res.end(JSON.stringify(all));
      return;
    }

    if (path === '/api/stream/start' && req.method === 'POST') {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', async () => {
        let responded = false;
        const sendResponse = (code: number, data: object) => {
          if (responded) return;
          responded = true;
          res.writeHead(code);
          res.end(JSON.stringify(data));
        };
        try {
          const { deviceIds } = JSON.parse(body || '{}');
          if (!Array.isArray(deviceIds) || deviceIds.length === 0) {
            sendResponse(400, { error: 'deviceIds required' });
            return;
          }

          if (!streamServer) {
            sendResponse(503, { error: 'Stream server not ready' });
            return;
          }
          if (wsClientCount === 0) {
            streamLog('start rejected: no WebSocket client. Click Start streaming first.');
            sendResponse(503, { error: 'Start streaming first. Click "Start streaming" in the extension, then "Stream to selected".' });
            return;
          }

          const session = ++streamSession;
          const targets: Array<{ adapter: DeviceAdapter; devices: Device[] }> = [];
          for (const adapter of adapters) {
            const adapterDevices = (await adapter.discover()).filter((d) =>
              deviceIds.includes(d.id)
            );
            if (adapterDevices.length > 0) {
              targets.push({ adapter, devices: adapterDevices });
            }
          }
          if (session !== streamSession) {
            sendResponse(409, { error: 'Stream was stopped before it started' });
            return;
          }
          const discovered = targets.flatMap((t) => t.devices);
          if (discovered.length === 0) {
            sendResponse(404, { error: 'None of the requested devices were discovered' });
            return;
          }

          const streamHost = getStreamHostForDevices(discovered);
          const sessionStreamUrl = `http://${streamHost}:${HTTP_STREAM_PORT}/stream.mp3`;
          const discoveredIds = discovered.map((d) => d.id);
          const coordinatorIps = discovered.map((d) => d.ip).join(', ');
          console.log(`[stream/start] deviceIds=${discoveredIds.join(',')} streamUrl=${sessionStreamUrl} (Sonos will connect from ${coordinatorIps})`);
          const hostSubnet = subnetOf(streamHost);
          if (!discovered.some((d) => subnetOf(d.ip) === hostSubnet)) {
            streamLog(`start Stream host ${streamHost} on different subnet than selected speakers. Set STREAM_HOST`);
          }
          if (streamHost === 'localhost' || streamHost === '127.0.0.1') {
            streamLog('start Stream host is localhost. Sonos cannot reach it. Set STREAM_HOST to LAN IP');
          }

          streamUrl = sessionStreamUrl;
          connectedDeviceIds = discoveredIds;
          for (const { adapter, devices } of targets) {
            if (session !== streamSession) break;
            await adapter.connect(sessionStreamUrl, devices.map((d) => d.id));
            if (session !== streamSession) break;
            await adapter.play();
          }
          if (session !== streamSession) {
            sendResponse(409, { error: 'Stream was stopped before it started' });
            return;
          }

          sendResponse(200, { streamUrl: sessionStreamUrl, deviceIds: discoveredIds });
        } catch (err) {
          if (err instanceof PlaybackCancelledError) {
            sendResponse(409, { error: 'Stream was stopped before it started' });
            return;
          }
          const msg = err instanceof Error ? err.message : String(err);
          streamLog(`start error: ${msg}`);
          sendResponse(500, { error: msg });
        }
      });
      return;
    }

    if (path === '/api/stream/stop' && req.method === 'POST') {
      streamSession++;
      if (sonosDisconnectTimer) {
        clearTimeout(sonosDisconnectTimer);
        sonosDisconnectTimer = null;
      }
      for (const adapter of adapters) {
        await adapter.disconnect();
      }
      streamUrl = null;
      connectedDeviceIds = [];
      res.writeHead(200);
      res.end(JSON.stringify({ stopped: true }));
      return;
    }

    if (path === '/api/health' && req.method === 'GET') {
      const ffmpegAvailable = await checkFfmpegAvailable();
      res.writeHead(200);
      res.end(JSON.stringify({ ok: true, ffmpegAvailable }));
      return;
    }

    if (path === '/api/debug/logs' && req.method === 'GET') {
      const url = new URL(req.url || '/api/debug/logs', 'http://localhost');
      const tailParam = url.searchParams.get('tail');
      const tail = tailParam ? parseInt(tailParam, 10) : undefined;
      const logs = getLogsRaw(tail);
      res.writeHead(200);
      res.end(JSON.stringify({ logs, count: logs.length }));
      return;
    }

    if (path === '/api/stream/status' && req.method === 'GET') {
      const status: StreamStatus = {
        active: !!streamUrl,
        capturing: wsClientCount > 0,
        streamUrl: streamUrl || undefined,
        connectedDevices: []
      };
      if (connectedDeviceIds.length > 0) {
        for (const adapter of adapters) {
          const devices = await adapter.discover();
          status.connectedDevices.push(
            ...devices.filter((d) => connectedDeviceIds.includes(d.id))
          );
        }
      }
      res.writeHead(200);
      res.end(JSON.stringify(status));
      return;
    }

    res.writeHead(404);
    res.end(JSON.stringify({ error: 'Not found' }));
  });

  apiServer = server;
  server.listen(API_PORT, '0.0.0.0', () => {
    console.log(`API server on port ${API_PORT}`);
  });
}

async function main(): Promise<void> {
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
  setupStreamServer();
  setupWebSocket();
  setupApi();
  const streamHost = getStreamHost();
  console.log(`Companion server ready. Stream URL: http://${streamHost}:${HTTP_STREAM_PORT}/stream.mp3`);
  const ffmpegOk = await checkFfmpegAvailable();
  if (!ffmpegOk) {
    console.warn('[Startup] FFmpeg not found. Streaming will fail. Install FFmpeg and add to PATH, or set FFMPEG_PATH env var.');
  }
  if (streamHost !== 'localhost' && streamHost !== '127.0.0.1') {
    console.log('[Tip] If Sonos playback fails (error 402): (1) Run scripts/add-firewall-rule.ps1 as Admin (port 8000), (2) Set STREAM_HOST to your PC IP on Sonos subnet');
    console.log('[Tip] Verify: When Sonos connects you should see "[stream] GET from <Sonos-IP>". If not, Sonos cannot reach the stream (firewall/network).');
  }
}

main();
