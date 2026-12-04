import * as http from 'http';
import { streamLog } from './debug-logger';

const MP3_SILENCE_FRAME = Buffer.from([
  0xff, 0xfb, 0x90, 0x64, 0x00, 0x0f, 0xf0, 0x00, 0x00, 0x69, 0x00, 0x00,
  0x00, 0x08, 0x00, 0x00, 0x0d, 0x20, 0x00, 0x00, 0x01, 0x00, 0x00, 0x01,
  0xa4, 0x00, 0x00, 0x00, 0x20, 0x00, 0x00, 0x34, 0x80, 0x00, 0x00, 0x04,
  ...Array(381).fill(0x55)
]);

const INITIAL_SILENCE_FRAMES = 75;
const INITIAL_SILENCE = Buffer.concat(Array(INITIAL_SILENCE_FRAMES).fill(MP3_SILENCE_FRAME));

const FAKE_CONTENT_LENGTH = 1073741824;

const DEFAULT_MAX_CLIENTS = 8;
const DEFAULT_SLOW_CLIENT_TIMEOUT_MS = 1500;
const MAX_SKIPPED_BYTES_PER_GRACE = 256 * 1024;

export interface StreamServerOptions {
  /** Maximum concurrent /stream.mp3 GET responses. Further requests get 503. */
  maxClients?: number;
  /**
   * Grace period that starts when a client first has a chunk skipped because its
   * socket is full. At the end the client is disconnected if it is still blocked
   * or skipped more than MAX_SKIPPED_BYTES_PER_GRACE in that period.
   */
  slowClientTimeoutMs?: number;
}

interface StreamClient {
  res: http.ServerResponse;
  blocked: boolean;
  skippedBytes: number;
  graceTimer: NodeJS.Timeout | null;
}

function positiveIntFromEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  return Number.isInteger(value) && value > 0 ? value : fallback;
}

export class StreamServer {
  private server: http.Server | null = null;
  private clients: StreamClient[] = [];
  private port: number;
  private maxClients: number;
  private slowClientTimeoutMs: number;

  constructor(port: number, options: StreamServerOptions = {}) {
    this.port = port;
    this.maxClients =
      options.maxClients ?? positiveIntFromEnv('STREAM_MAX_CLIENTS', DEFAULT_MAX_CLIENTS);
    this.slowClientTimeoutMs =
      options.slowClientTimeoutMs ??
      positiveIntFromEnv('STREAM_SLOW_CLIENT_TIMEOUT_MS', DEFAULT_SLOW_CLIENT_TIMEOUT_MS);
  }

  start(): Promise<number> {
    return new Promise((resolve) => {
      this.server = http.createServer((req, res) => {
        if (req.url === '/stream.mp3') {
          const clientIp = req.socket.remoteAddress || 'unknown';
          const rangeInfo = req.headers.range ? ` Range: ${req.headers.range}` : '';
          streamLog(`${req.method} from ${clientIp}${rangeInfo}`);
          if (req.method === 'HEAD') {
            res.writeHead(200, {
              'Content-Type': 'audio/mpeg',
              'Content-Length': FAKE_CONTENT_LENGTH,
              'Cache-Control': 'no-cache',
              'Accept-Ranges': 'bytes'
            });
            res.end();
            return;
          }
          if (req.method === 'GET') {
            if (this.clients.length >= this.maxClients) {
              streamLog(`rejecting GET from ${clientIp}: ${this.clients.length} stream clients already connected`);
              res.writeHead(503, { Connection: 'close', 'Retry-After': '5' });
              res.end();
              return;
            }
            // Live stream: ignore Range. Sonos may send Range: bytes=X-; returning 416
            // causes 402. Always stream from start.
            const headers: Record<string, string> = {
              'Content-Type': 'audio/mpeg',
              'Cache-Control': 'no-cache',
              'Accept-Ranges': 'bytes'
            };
            headers['icy-name'] = 'Browser to Sonos';
            headers['Content-Length'] = String(FAKE_CONTENT_LENGTH);
            res.writeHead(200, headers);
            const client: StreamClient = { res, blocked: false, skippedBytes: 0, graceTimer: null };
            this.clients.push(client);
            res.on('close', () => this.removeClient(client));
            this.send(client, INITIAL_SILENCE);
            return;
          }
        }
        res.writeHead(404);
        res.end();
      });

      this.server.listen(this.port, '0.0.0.0', () => {
        resolve(this.port);
      });
    });
  }

  write(chunk: Buffer): void {
    for (const client of this.clients.slice()) {
      this.send(client, chunk);
    }
  }

  // While a client is blocked its chunks are skipped rather than queued, so the
  // per-client buffer stays at roughly one chunk past the socket highWaterMark.
  // MP3 decoders resync on the next frame header once writes resume.
  private send(client: StreamClient, chunk: Buffer): void {
    if (client.blocked) {
      client.skippedBytes += chunk.length;
      this.startGracePeriod(client);
      return;
    }
    let accepted: boolean;
    try {
      accepted = client.res.write(chunk);
    } catch (err) {
      streamLog(`write failed, dropping client: ${(err as Error).message}`);
      this.dropClient(client);
      return;
    }
    if (accepted) return;
    client.blocked = true;
    client.res.once('drain', () => {
      client.blocked = false;
    });
  }

  // Kernel socket buffers keep accepting data (and emitting 'drain') for a while
  // after a peer stops reading, so the skipped-byte count is what exposes a
  // client that cannot keep up before the kernel buffer is completely full.
  private startGracePeriod(client: StreamClient): void {
    if (client.graceTimer) return;
    client.graceTimer = setTimeout(() => {
      client.graceTimer = null;
      if (client.blocked || client.skippedBytes > MAX_SKIPPED_BYTES_PER_GRACE) {
        streamLog(
          `dropping slow client (blocked=${client.blocked}, skipped ${client.skippedBytes} bytes in ${this.slowClientTimeoutMs} ms)`
        );
        this.dropClient(client);
        return;
      }
      client.skippedBytes = 0;
    }, this.slowClientTimeoutMs);
  }

  private clearGraceTimer(client: StreamClient): void {
    if (client.graceTimer) {
      clearTimeout(client.graceTimer);
      client.graceTimer = null;
    }
  }

  private removeClient(client: StreamClient): void {
    this.clearGraceTimer(client);
    const idx = this.clients.indexOf(client);
    if (idx >= 0) this.clients.splice(idx, 1);
  }

  private dropClient(client: StreamClient): void {
    this.removeClient(client);
    client.res.destroy();
  }

  stop(): Promise<void> {
    return new Promise((resolve) => {
      for (const client of this.clients.slice()) {
        this.clearGraceTimer(client);
        try {
          if (client.blocked) {
            client.res.destroy();
          } else {
            client.res.end();
          }
        } catch {
          // Ignore
        }
      }
      this.clients = [];
      if (this.server) {
        this.server.close(() => {
          this.server = null;
          resolve();
        });
      } else {
        resolve();
      }
    });
  }
}
