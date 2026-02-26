import * as http from 'http';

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
        if (req.url === '/stream.mp3' && req.method === 'GET') {
          res.writeHead(200, {
            'Content-Type': 'audio/mpeg',
            'Transfer-Encoding': 'chunked',
            'Cache-Control': 'no-cache'
          });
          this.clients.push(res);
          req.on('close', () => {
            const idx = this.clients.indexOf(res);
            if (idx >= 0) this.clients.splice(idx, 1);
          });
        } else {
          res.writeHead(404);
          res.end();
        }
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
