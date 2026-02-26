import * as http from 'http';
import * as os from 'os';
import { WebSocketServer } from 'ws';
import { createTranscoder } from './transcoder';
import { StreamServer } from './stream-server';
import { SonosAdapter } from './adapters/sonos/sonos-adapter';
import { UnifiAdapter } from './adapters/unifi/unifi-adapter';
import { Device, StreamStatus } from './types';
import { DeviceAdapter } from './adapters/types';

const WS_PORT = parseInt(process.env.WS_PORT || '8765', 10);
const HTTP_STREAM_PORT = parseInt(process.env.HTTP_STREAM_PORT || '8000', 10);
const API_PORT = parseInt(process.env.API_PORT || '3000', 10);

const adapters: DeviceAdapter[] = [
  new SonosAdapter(),
  new UnifiAdapter()
];

let streamServer: StreamServer | null = null;
let connectedDeviceIds: string[] = [];
let streamUrl: string | null = null;

function getLocalIp(): string {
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

function setupStreamServer(): void {
  streamServer = new StreamServer(HTTP_STREAM_PORT);
  streamServer.start().then(() => {
    console.log(`HTTP stream server on port ${HTTP_STREAM_PORT}`);
  });
}

function setupWebSocket(): void {
  const wss = new WebSocketServer({ port: WS_PORT });
  console.log(`WebSocket server on port ${WS_PORT}`);

  wss.on('connection', (ws) => {
    console.log('WebSocket client connected');
    const { input, output } = createTranscoder();

    output.on('data', (chunk: Buffer) => {
      streamServer?.write(chunk);
    });

    ws.on('message', (data: Buffer) => {
      input.write(data);
    });

    ws.on('close', () => {
      input.end();
      console.log('WebSocket client disconnected');
    });

    ws.on('error', () => {
      input.destroy();
    });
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
        try {
          const { deviceIds } = JSON.parse(body || '{}');
          if (!Array.isArray(deviceIds) || deviceIds.length === 0) {
            res.writeHead(400);
            res.end(JSON.stringify({ error: 'deviceIds required' }));
            return;
          }

          if (!streamServer) {
            res.writeHead(503);
            res.end(JSON.stringify({ error: 'Stream server not ready' }));
            return;
          }

          const localIp = getLocalIp();
          streamUrl = `http://${localIp}:${HTTP_STREAM_PORT}/stream.mp3`;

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

          res.writeHead(200);
          res.end(JSON.stringify({ streamUrl, deviceIds }));
        } catch (err) {
          res.writeHead(500);
          res.end(JSON.stringify({ error: String(err) }));
        }
      });
      return;
    }

    if (path === '/api/stream/stop' && req.method === 'POST') {
      for (const adapter of adapters) {
        await adapter.disconnect();
      }
      streamUrl = null;
      connectedDeviceIds = [];
      res.writeHead(200);
      res.end(JSON.stringify({ stopped: true }));
      return;
    }

    if (path === '/api/stream/status' && req.method === 'GET') {
      const status: StreamStatus = {
        active: !!streamUrl,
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

  server.listen(API_PORT, '0.0.0.0', () => {
    console.log(`API server on port ${API_PORT}`);
  });
}

function main(): void {
  setupStreamServer();
  setupWebSocket();
  setupApi();
  console.log(`Companion server ready. Stream URL: http://${getLocalIp()}:${HTTP_STREAM_PORT}/stream.mp3`);
}

main();
