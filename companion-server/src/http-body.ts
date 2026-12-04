import { IncomingMessage } from 'http';

export class BodyTooLargeError extends Error {
  readonly limit: number;

  constructor(limit: number) {
    super(`Body exceeds ${limit} bytes`);
    this.name = 'BodyTooLargeError';
    this.limit = limit;
  }
}

/**
 * Read an HTTP message body as UTF-8, holding at most maxBytes in memory.
 * Rejects with BodyTooLargeError as soon as the declared or received size
 * passes the limit. After rejecting, further data is discarded rather than
 * stored; the caller is responsible for closing the connection.
 */
export function readBody(message: IncomingMessage, maxBytes: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;

    const cleanup = (): void => {
      message.removeListener('data', onData);
      message.removeListener('end', onEnd);
      message.removeListener('error', onError);
      message.removeListener('close', onClose);
    };
    const fail = (err: Error): void => {
      cleanup();
      chunks.length = 0;
      message.resume();
      reject(err);
    };
    const onData = (chunk: Buffer | string): void => {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      size += buf.length;
      if (size > maxBytes) {
        fail(new BodyTooLargeError(maxBytes));
        return;
      }
      chunks.push(buf);
    };
    const onEnd = (): void => {
      cleanup();
      resolve(Buffer.concat(chunks, size).toString('utf8'));
    };
    const onError = (err: Error): void => fail(err);
    const onClose = (): void => fail(new Error('Connection closed before body was complete'));

    const declared = Number(message.headers['content-length']);
    if (Number.isFinite(declared) && declared > maxBytes) {
      message.resume();
      reject(new BodyTooLargeError(maxBytes));
      return;
    }

    message.on('data', onData);
    message.on('end', onEnd);
    message.on('error', onError);
    message.on('close', onClose);
  });
}
