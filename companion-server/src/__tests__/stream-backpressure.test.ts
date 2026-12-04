import { afterEach, describe, expect, it } from 'vitest';
import * as http from 'http';
import * as net from 'net';
import { StreamServer } from '../stream-server';

/**
 * Contract for the stream fan-out. These tests fail while the server retains
 * every unread response and keeps calling write() after the socket is full.
 *
 * A fix should:
 * - retain at most MAX_CONCURRENT_STREAM_CLIENTS live /stream.mp3 responses
 * - keep each slow client's user-space queue at or below MAX_QUEUED_BYTES_PER_SLOW_CLIENT
 * - end a response that stays unreadable while audio is still written, within SLOW_CLIENT_DROP_MS
 * - keep serving a client that reads
 */
const MAX_CONCURRENT_STREAM_CLIENTS = 8;
const MAX_QUEUED_BYTES_PER_SLOW_CLIENT = 1024 * 1024;
const SLOW_CLIENT_DROP_MS = 2000;
const CHUNK_BYTES = 64 * 1024;
const CHUNKS_PAST_CAP = 32;

describe('stream server write backpressure', () => {
  let stream: StreamServer | null = null;
  const openClients: net.Socket[] = [];

  afterEach(async () => {
    for (const client of openClients) {
      client.destroy();
    }
    openClients.length = 0;
    if (stream) {
      await stream.stop();
      stream = null;
    }
  });

  it('does not queue unbounded mp3 data to a client that does not read', async () => {
    const started = await startStream();
    stream = started.stream;
    const client = await openUnreadGet(started.port);
    openClients.push(client);
    const serverSocket = await waitForSocket(started.sockets, 0);

    writeFreshChunks(started.stream, CHUNKS_PAST_CAP);

    expect(serverSocket.writableLength).toBeLessThanOrEqual(MAX_QUEUED_BYTES_PER_SLOW_CLIENT);
  });

  it('does not queue unbounded mp3 data on each of several unread clients', async () => {
    const started = await startStream();
    stream = started.stream;
    const clientCount = 4;
    for (let i = 0; i < clientCount; i++) {
      openClients.push(await openUnreadGet(started.port));
    }
    await waitForSocket(started.sockets, clientCount - 1);

    writeFreshChunks(started.stream, CHUNKS_PAST_CAP);

    const live = started.sockets.filter((socket) => !socket.destroyed);
    expect(live.length).toBeGreaterThan(0);
    for (const socket of live) {
      expect(socket.writableLength).toBeLessThanOrEqual(MAX_QUEUED_BYTES_PER_SLOW_CLIENT);
    }
    const total = live.reduce((sum, socket) => sum + socket.writableLength, 0);
    expect(total).toBeLessThanOrEqual(MAX_QUEUED_BYTES_PER_SLOW_CLIENT * clientCount);
  });

  it('does not hold more concurrent stream clients than the cap', async () => {
    const started = await startStream();
    stream = started.stream;
    const attempted = MAX_CONCURRENT_STREAM_CLIENTS + 16;
    const opening: Promise<net.Socket>[] = [];
    for (let i = 0; i < attempted; i++) {
      opening.push(openUnreadGet(started.port));
    }
    openClients.push(...(await Promise.all(opening)));

    await waitUntil(() => started.sockets.length >= attempted, 2000);
    await new Promise((resolve) => setTimeout(resolve, 300));

    const held = started.sockets.filter((socket) => socket.writable && !socket.destroyed);
    expect(held.length).toBeLessThanOrEqual(MAX_CONCURRENT_STREAM_CLIENTS);
  });

  it('drops a client that stays blocked while audio is still written', async () => {
    const started = await startStream();
    stream = started.stream;
    const client = await openUnreadGet(started.port);
    openClients.push(client);
    const serverSocket = await waitForSocket(started.sockets, 0);

    writeFreshChunks(started.stream, CHUNKS_PAST_CAP);

    const reused = Buffer.allocUnsafe(CHUNK_BYTES);
    const deadline = Date.now() + SLOW_CLIENT_DROP_MS;
    while (Date.now() < deadline) {
      if (serverSocket.destroyed || !serverSocket.writable) {
        break;
      }
      started.stream.write(reused);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }

    expect(serverSocket.destroyed || !serverSocket.writable).toBe(true);
  });

  it('keeps a client that reads and delivers written bytes', async () => {
    const started = await startStream();
    stream = started.stream;
    const client = await openReadingGet(started.port);
    openClients.push(client);
    const received: Buffer[] = [];
    client.on('data', (chunk: Buffer) => {
      received.push(chunk);
    });
    const serverSocket = await waitForSocket(started.sockets, 0);

    const marker = Buffer.from('STREAM-MARKER-7f3a9c');
    const until = Date.now() + SLOW_CLIENT_DROP_MS + 500;
    while (Date.now() < until) {
      started.stream.write(marker);
      if (Buffer.concat(received).includes(marker)) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }

    expect(Buffer.concat(received).includes(marker)).toBe(true);
    expect(serverSocket.destroyed).toBe(false);
    expect(serverSocket.writable).toBe(true);
  });
});

async function startStream(): Promise<{ stream: StreamServer; port: number; sockets: net.Socket[] }> {
  const stream = new StreamServer(0);
  await stream.start();
  const sockets: net.Socket[] = [];
  httpServerOf(stream).on('connection', (socket: net.Socket) => {
    sockets.push(socket);
  });
  return { stream, port: boundPort(stream), sockets };
}

function httpServerOf(stream: StreamServer): http.Server {
  const holder = stream as unknown as { server: http.Server | null };
  if (holder.server === null) {
    throw new Error('stream server is not started');
  }
  return holder.server;
}

function boundPort(stream: StreamServer): number {
  const addr = httpServerOf(stream).address();
  if (addr === null || typeof addr === 'string') {
    throw new Error('stream server is not bound to a TCP port');
  }
  return addr.port;
}

function openUnreadGet(port: number): Promise<net.Socket> {
  return openGet(port, true);
}

function openReadingGet(port: number): Promise<net.Socket> {
  return openGet(port, false);
}

function openGet(port: number, pause: boolean): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1');
    const fail = (err: Error) => {
      socket.destroy();
      reject(err);
    };
    socket.once('error', fail);
    socket.once('connect', () => {
      socket.off('error', fail);
      socket.write(
        'GET /stream.mp3 HTTP/1.1\r\nHost: localhost\r\nConnection: keep-alive\r\n\r\n'
      );
      if (pause) {
        socket.pause();
      }
      resolve(socket);
    });
  });
}

async function waitForSocket(sockets: net.Socket[], index: number): Promise<net.Socket> {
  await waitUntil(() => sockets.length > index && sockets[index].bytesWritten > 0, 2000);
  return sockets[index];
}

async function waitUntil(ready: () => boolean, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!ready()) {
    if (Date.now() > deadline) {
      throw new Error('timed out waiting for stream condition');
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function writeFreshChunks(stream: StreamServer, count: number): void {
  for (let i = 0; i < count; i++) {
    stream.write(Buffer.allocUnsafe(CHUNK_BYTES));
  }
}
