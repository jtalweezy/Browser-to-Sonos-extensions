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
/** Budget for one whole /api/stream/start: discovery, coordinator lookup and play. */
const START_DEADLINE_MS = 9000;
/**
 * Only one playback start may run at a time; its controller cancels all of its device I/O.
 * The slot is released only by the start that claimed it, once it has unwound.
 */
let startInFlight: AbortController | null = null;

function cancelStartInFlight(reason: string): void {
  startInFlight?.abort(new Error(reason));
}

function withSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      }
    );
  });
}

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
              cancelStartInFlight('Playback start cancelled: WebSocket client gone');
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
        let controller: AbortController | null = null;
        let deadline: ReturnType<typeof setTimeout> | undefined;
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
          if (startInFlight) {
            streamLog('start rejected: another playback start is still in progress');
            sendResponse(409, { error: 'A playback start is already in progress. Try again when it finishes.' });
            return;
          }
          const active = new AbortController();
          controller = active;
          startInFlight = active;
          deadline = setTimeout(() => {
            active.abort(new Error(`Playback start did not finish within ${START_DEADLINE_MS}ms`));
          }, START_DEADLINE_MS);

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
          const startUrl = streamUrl;
          const { signal } = active;
          for (const adapter of adapters) {
            const adapterDevices = (await withSignal(adapter.discover(), signal)).filter((d) =>
              deviceIds.includes(d.id)
            );
            if (adapterDevices.length > 0) {
              const ids = adapterDevices.map((d) => d.id);
              await adapter.connect(startUrl, ids, signal);
              await adapter.play(signal);
            }
          }

          sendResponse(200, { streamUrl: startUrl, deviceIds });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          streamLog(`start error: ${msg}`);
          sendResponse(500, { error: msg });
        } finally {
          if (controller) {
            clearTimeout(deadline);
            controller.abort(new Error('Playback start finished'));
            if (startInFlight === controller) startInFlight = null;
          }
        }
      });
      return;
    }

    if (path === '/api/stream/stop' && req.method === 'POST') {
      cancelStartInFlight('Playback start cancelled by stop');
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
