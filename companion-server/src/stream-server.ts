import * as http from 'http';
import { streamLog } from './debug-logger';

const MP3_SILENCE_FRAME = Buffer.from([
  0xff, 0xfb, 0x90, 0x64, 0x00, 0x0f, 0xf0, 0x00, 0x00, 0x69, 0x00, 0x00,
  0x00, 0x08, 0x00, 0x00, 0x0d, 0x20, 0x00, 0x00, 0x01, 0x00, 0x00, 0x01,
  0xa4, 0x00, 0x00, 0x00, 0x20, 0x00, 0x00, 0x34, 0x80, 0x00, 0x00, 0x04,
  ...Array(381).fill(0x55)
]);

const FAKE_CONTENT_LENGTH = 1073741824;

// A real-time player drains the live stream as fast as it is produced, so a
// listener whose unsent backlog exceeds this (~30 s at 128 kbps) is dropped.
const MAX_CLIENT_BACKLOG_BYTES = 512 * 1024;
const MAX_STREAM_CLIENTS = 32;

export class StreamServer {
  private server: http.Server | null = null;
  private clients: http.ServerResponse[] = [];
  private port: number;

  constructor(port: number) {
    this.port = port;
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
            if (this.clients.length >= MAX_STREAM_CLIENTS) {
              streamLog(`GET rejected from ${clientIp}: ${MAX_STREAM_CLIENTS} listeners already connected`);
              res.writeHead(503);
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
      if (res.writableLength > MAX_CLIENT_BACKLOG_BYTES) {
        streamLog(`dropping listener ${res.socket?.remoteAddress || 'unknown'}: not reading the stream`);
        res.destroy();
        toRemove.push(i);
        return;
      }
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
      this.clients.forEach((res) => {
        try {
          res.end();
        } catch {
          // Ignore
        }
      });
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
