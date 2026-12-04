import * as http from 'http';
import * as os from 'os';
import { Duplex } from 'stream';
import { WebSocket, WebSocketServer } from 'ws';
import { createTranscoder, checkFfmpegAvailable, Transcoder } from './transcoder';
import { authorizeUpgrade, loadWsAuthConfig, WS_BIND_HOST } from './ws-auth';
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
let wsHttpServer: http.Server | null = null;
let apiServer: http.Server | null = null;
let connectedDeviceIds: string[] = [];
let streamUrl: string | null = null;
let wsClientCount = 0;
// Slots held by accepted capture clients until their socket and FFmpeg process are both gone.
let wsSlots = 0;
let sonosDisconnectTimer: ReturnType<typeof setTimeout> | null = null;
const SONOS_DISCONNECT_GRACE_MS = 8000;
const TRANSCODER_EXIT_GRACE_MS = 3000;
const WS_MAX_PAYLOAD_BYTES = 1024 * 1024;

function shutdown(): void {
  if (wss) {
    wss.close();
    wss = null;
  }
  if (wsHttpServer) {
    wsHttpServer.close();
    wsHttpServer = null;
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

function rejectUpgrade(socket: Duplex, status: number): void {
  const reason = http.STATUS_CODES[status] || 'Error';
  try {
    socket.end(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  } catch {
    // Socket already gone
  }
  socket.destroy();
}

function setupWebSocket(): void {
  const authConfig = loadWsAuthConfig();
  const server = http.createServer((_req, res) => {
    res.writeHead(426, { Connection: 'close' });
    res.end();
  });
  const socketServer = new WebSocketServer({ noServer: true, maxPayload: WS_MAX_PAYLOAD_BYTES });

  server.on('clientError', (_err, socket) => socket.destroy());
  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => socket.destroy());
    const decision = authorizeUpgrade(authConfig, req);
    if (!decision.ok) {
      websocketLog(`rejected connection from ${req.socket.remoteAddress}: ${decision.reason}`);
      rejectUpgrade(socket, decision.status);
      return;
    }
    if (wsSlots >= authConfig.maxClients) {
      websocketLog(`rejected connection: ${authConfig.maxClients} capture client(s) already active`);
      rejectUpgrade(socket, 503);
      return;
    }
    socketServer.handleUpgrade(req, socket, head, (ws) => {
      if (wsSlots >= authConfig.maxClients) {
        ws.terminate();
        return;
      }
      wsSlots++;
      acceptCaptureClient(ws);
    });
  });

  server.listen(WS_PORT, WS_BIND_HOST, () => {
    console.log(`WebSocket server on ${WS_BIND_HOST}:${WS_PORT} (token from ${authConfig.tokenSource}, max ${authConfig.maxClients} client(s))`);
    if (authConfig.allowedOrigins.length === 0) {
      console.log('[Tip] Set COMPANION_ALLOWED_ORIGIN=chrome-extension://<extension-id> to accept only your extension.');
    }
  });
  wss = socketServer;
  wsHttpServer = server;
}

/**
 * Runs only for a socket whose handshake was authorized and which holds a
 * slot. The slot is released once both the socket and its FFmpeg process
 * are gone, so the cap also bounds live transcoder processes.
 */
function acceptCaptureClient(ws: WebSocket): void {
  if (sonosDisconnectTimer) {
    clearTimeout(sonosDisconnectTimer);
    sonosDisconnectTimer = null;
  }
  wsClientCount++;
  websocketLog('client connected');

  let socketClosed = false;
  let processExited = true;
  let slotReleased = false;
  const releaseSlotIfDone = (): void => {
    if (slotReleased || !socketClosed || !processExited) return;
    slotReleased = true;
    wsSlots = Math.max(0, wsSlots - 1);
  };

  let transcoder: Transcoder | null = null;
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

  ws.on('close', () => {
    socketClosed = true;
    wsClientCount = Math.max(0, wsClientCount - 1);
    websocketLog('client disconnected');
    if (transcoder) {
      const active = transcoder;
      active.input.end();
      const killTimer = setTimeout(() => active.kill(), TRANSCODER_EXIT_GRACE_MS);
      active.exited.then(() => clearTimeout(killTimer));
    }
    releaseSlotIfDone();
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
    transcoder?.input.destroy();
  });

  try {
    transcoder = createTranscoder();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    transcoderLog(`Failed to create transcoder: ${msg}`, true);
    try {
      ws.close(1011, 'Transcoder failed: FFmpeg not available');
    } catch {
      // Ignore
    }
    return;
  }

  const { input, output, exited } = transcoder;
  processExited = false;
  exited.then(() => {
    processExited = true;
    if (!socketClosed) {
      transcoderOk = false;
      ws.close(1011, 'Transcoder exited');
    }
    releaseSlotIfDone();
  });

  input.on('error', handleTranscoderError);
  output.on('error', handleTranscoderError);

  output.on('data', (chunk: Buffer) => {
    if (transcoderOk) streamServer?.write(chunk);
  });

  ws.on('message', (data: Buffer) => {
    if (transcoderOk) input.write(data);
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
