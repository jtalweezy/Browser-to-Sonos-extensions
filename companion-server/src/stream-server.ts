import * as http from 'http';
import { randomBytes, timingSafeEqual } from 'crypto';
import { streamLog } from './debug-logger';

const MP3_SILENCE_FRAME = Buffer.from([
  0xff, 0xfb, 0x90, 0x64, 0x00, 0x0f, 0xf0, 0x00, 0x00, 0x69, 0x00, 0x00,
  0x00, 0x08, 0x00, 0x00, 0x0d, 0x20, 0x00, 0x00, 0x01, 0x00, 0x00, 0x01,
  0xa4, 0x00, 0x00, 0x00, 0x20, 0x00, 0x00, 0x34, 0x80, 0x00, 0x00, 0x04,
  ...Array(381).fill(0x55)
]);

const FAKE_CONTENT_LENGTH = 1073741824;
const STREAM_TOKEN_BYTES = 32;

function createStreamPath(): string {
  return `/stream/${randomBytes(STREAM_TOKEN_BYTES).toString('base64url')}.mp3`;
}

export class StreamServer {
  private server: http.Server | null = null;
  private clients: http.ServerResponse[] = [];
  private port: number;
  // The unguessable path is the only credential: speakers fetch a plain URL and
  // cannot send headers or cookies.
  private authorizedPath: string = createStreamPath();

  constructor(port: number) {
    this.port = port;
  }

  getAuthorizedPath(): string {
    return this.authorizedPath;
  }

  /**
   * Issue a new stream path and disconnect every listener that was admitted
   * with the previous one.
   */
  rotateAuthorizedPath(): string {
    this.authorizedPath = createStreamPath();
    this.endClients();
    return this.authorizedPath;
  }

  private isAuthorizedPath(url: string | undefined): boolean {
    const requested = Buffer.from((url || '').split('?')[0]);
    const expected = Buffer.from(this.authorizedPath);
    return requested.length === expected.length && timingSafeEqual(requested, expected);
  }

  private endClients(): void {
    const clients = this.clients;
    this.clients = [];
    clients.forEach((res) => {
      try {
        res.end();
      } catch {
        // Ignore
      }
    });
  }

  start(): Promise<number> {
    return new Promise((resolve) => {
      this.server = http.createServer((req, res) => {
        if ((req.method === 'GET' || req.method === 'HEAD') && this.isAuthorizedPath(req.url)) {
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
            // Live stream: ignore Range. Sonos may send Range: bytes=X-; returning 416
            // causes 402. Always stream from start.
            const headers: Record<string, string> = {
              'Content-Type': 'audio/mpeg',
              'Cache-Control': 'no-cache',
              'Accept-Ranges': 'bytes'
            };
            headers['icy-name'] = 'Browser to Sonos';
            const initialFrames = 75;
            headers['Content-Length'] = String(FAKE_CONTENT_LENGTH);
            res.writeHead(200, headers);
            for (let i = 0; i < initialFrames; i++) {
              res.write(MP3_SILENCE_FRAME);
            }
            this.clients.push(res);
            req.on('close', () => {
              const idx = this.clients.indexOf(res);
              if (idx >= 0) this.clients.splice(idx, 1);
            });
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
    const toRemove: number[] = [];
    this.clients.forEach((res, i) => {
      try {
        res.write(chunk);
      } catch {
        toRemove.push(i);
      }
    });
    toRemove.reverse().forEach((i) => this.clients.splice(i, 1));
  }

  stop(): Promise<void> {
    return new Promise((resolve) => {
      this.endClients();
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
