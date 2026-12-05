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
// MediaRecorder emits a few KB every 250 ms; anything near this size is not capture audio.
const WS_MAX_PAYLOAD_BYTES = 1024 * 1024;
// Each ingest connection spawns an FFmpeg process; only one capture is meaningful at a time.
const MAX_INGEST_CLIENTS = 4;
const API_MAX_BODY_BYTES = 64 * 1024;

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

function getStreamHostForDevices(deviceIds: string[]): string {
  const override = process.env.STREAM_HOST;
  if (override) return override;
  const deviceIps = deviceIds.map((id) => id.split(':')[0]).filter(Boolean);
  if (deviceIps.length === 0) return getStreamHost();
  const deviceSubnet = deviceIps[0].split('.').slice(0, 3).join('.');
  const interfaces = os.networkInterfaces();
  for (const name of Object.keys(interfaces)) {
    const iface = interfaces[name];
    if (!iface) continue;
    for (const config of iface) {
      if (config.family === 'IPv4' && !config.internal && config.address) {
        const ourSubnet = config.address.split('.').slice(0, 3).join('.');
        if (ourSubnet === deviceSubnet) {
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
  wss = new WebSocketServer({ port: WS_PORT, maxPayload: WS_MAX_PAYLOAD_BYTES });
  console.log(`WebSocket server on port ${WS_PORT}`);

  wss.on('connection', (ws) => {
    if (wsClientCount >= MAX_INGEST_CLIENTS) {
      websocketLog(`client rejected: ${MAX_INGEST_CLIENTS} ingest clients already connected`);
      ws.close(1013, 'Too many ingest clients');
      return;
    }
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

      // Stop reading from the socket while FFmpeg is behind so unread audio stays in the
      // sender's buffers instead of this process.
      ws.on('message', (data: Buffer) => {
        if (!transcoderOk) return;
        if (!input.write(data)) ws.pause();
      });
      input.on('drain', () => ws.resume());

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
      let bodyTooLarge = false;
      req.on('data', (chunk) => {
        if (bodyTooLarge) return;
        body += chunk;
        if (body.length > API_MAX_BODY_BYTES) {
          bodyTooLarge = true;
          body = '';
          res.writeHead(413);
          res.end(JSON.stringify({ error: 'Request body too large' }), () => req.destroy());
        }
      });
      req.on('end', async () => {
        if (bodyTooLarge) return;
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

          const streamHost = getStreamHostForDevices(deviceIds);
          streamUrl = `http://${streamHost}:${HTTP_STREAM_PORT}/stream.mp3`;
          const coordinatorIps = deviceIds.map((id) => id.split(':')[0]).join(', ');
          console.log(`[stream/start] deviceIds=${deviceIds.join(',')} streamUrl=${streamUrl} (Sonos will connect from ${coordinatorIps})`);
          const deviceSubnet = deviceIds[0]?.split(':')[0]?.split('.').slice(0, 3).join('.') || '';
          const hostSubnet = streamHost.split('.').slice(0, 3).join('.');
          if (deviceSubnet && hostSubnet !== deviceSubnet) {
            streamLog(`start Stream host ${streamHost} on different subnet than Sonos (${deviceSubnet}.x). Set STREAM_HOST`);
          }
          if (streamHost === 'localhost' || streamHost === '127.0.0.1') {
            streamLog('start Stream host is localhost. Sonos cannot reach it. Set STREAM_HOST to LAN IP');
          }

          connectedDeviceIds = deviceIds;
          for (const adapter of adapters) {
            const adapterDevices = (await adapter.discover()).filter((d) =>
              deviceIds.includes(d.id)
            );
            if (adapterDevices.length > 0) {
              const ids = adapterDevices.map((d) => d.id);
              await adapter.connect(streamUrl, ids);
              await adapter.play();
            }
          }

          sendResponse(200, { streamUrl, deviceIds });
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
