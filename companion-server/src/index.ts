import * as http from 'http';
import * as os from 'os';
import { WebSocketServer } from 'ws';
import { createTranscoder, checkFfmpegAvailable } from './transcoder';
import { StreamServer } from './stream-server';
import { SonosAdapter } from './adapters/sonos/sonos-adapter';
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

function ipv4Subnet(ip: string): string {
  return ip.split('.').slice(0, 3).join('.');
}

/**
 * Only pass devices returned by discovery. The chosen interface address is
 * sent back to the API caller, so matching against caller-supplied ids would
 * let any caller probe which subnets this host is attached to.
 */
function getStreamHostForDevices(devices: Device[]): string {
  const override = process.env.STREAM_HOST;
  if (override) return override;
  const deviceIps = devices.map((d) => d.ip).filter(Boolean);
  if (deviceIps.length === 0) return getStreamHost();
  const deviceSubnet = ipv4Subnet(deviceIps[0]);
  const interfaces = os.networkInterfaces();
  for (const name of Object.keys(interfaces)) {
    const iface = interfaces[name];
    if (!iface) continue;
    for (const config of iface) {
      if (config.family === 'IPv4' && !config.internal && config.address) {
        if (ipv4Subnet(config.address) === deviceSubnet) {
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
          if (
            !Array.isArray(deviceIds) ||
            deviceIds.length === 0 ||
            !deviceIds.every((id) => typeof id === 'string')
          ) {
            sendResponse(400, { error: 'deviceIds required' });
            return;
          }
          const requestedIds = new Set<string>(deviceIds);

          if (!streamServer) {
            sendResponse(503, { error: 'Stream server not ready' });
            return;
          }
          if (wsClientCount === 0) {
            streamLog('start rejected: no WebSocket client. Click Start streaming first.');
            sendResponse(503, { error: 'Start streaming first. Click "Start streaming" in the extension, then "Stream to selected".' });
            return;
          }

          const targets: Array<{ adapter: DeviceAdapter; devices: Device[] }> = [];
          for (const adapter of adapters) {
            const devices = (await adapter.discover()).filter((d) => requestedIds.has(d.id));
            if (devices.length > 0) targets.push({ adapter, devices });
          }
          const targetDevices = targets.flatMap((t) => t.devices);
          if (targetDevices.length === 0) {
            streamLog('start rejected: none of the requested devices were discovered');
            sendResponse(404, { error: 'None of the selected devices were found. Refresh the device list and try again.' });
            return;
          }

          const targetIds = targetDevices.map((d) => d.id);
          const streamHost = getStreamHostForDevices(targetDevices);
          const targetStreamUrl = `http://${streamHost}:${HTTP_STREAM_PORT}/stream.mp3`;
          const coordinatorIps = targetDevices.map((d) => d.ip).join(', ');
          console.log(`[stream/start] deviceIds=${targetIds.join(',')} streamUrl=${targetStreamUrl} (Sonos will connect from ${coordinatorIps})`);
          const deviceSubnet = targetDevices[0].ip ? ipv4Subnet(targetDevices[0].ip) : '';
          if (deviceSubnet && ipv4Subnet(streamHost) !== deviceSubnet) {
            streamLog(`start Stream host ${streamHost} on different subnet than Sonos (${deviceSubnet}.x). Set STREAM_HOST`);
          }
          if (streamHost === 'localhost' || streamHost === '127.0.0.1') {
            streamLog('start Stream host is localhost. Sonos cannot reach it. Set STREAM_HOST to LAN IP');
          }

          streamUrl = targetStreamUrl;
          connectedDeviceIds = targetIds;
          for (const { adapter, devices } of targets) {
            await adapter.connect(targetStreamUrl, devices.map((d) => d.id));
            await adapter.play();
          }

          sendResponse(200, { streamUrl: targetStreamUrl, deviceIds: targetIds });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          streamLog(`start error: ${msg}`);
          sendResponse(500, { error: msg });
        }
      });
      return;
    }

    if (path === '/api/stream/stop' && req.method === 'POST') {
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
