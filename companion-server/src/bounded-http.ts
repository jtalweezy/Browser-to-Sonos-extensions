import * as http from 'http';

/** Upper bound for any HTTP body read from a speaker or other LAN peer. */
export const MAX_RESPONSE_BYTES = 64 * 1024;

/** Upper bound for JSON bodies accepted by the local control API. */
export const MAX_REQUEST_BODY_BYTES = 16 * 1024;

export interface BoundedResponse {
  statusCode: number;
  body: string;
}

export class BodyTooLargeError extends Error {
  constructor(limit: number) {
    super(`body exceeds ${limit} bytes`);
    this.name = 'BodyTooLargeError';
  }
}

/**
 * Perform an HTTP request and read the response into memory, refusing to hold
 * more than maxBytes. The socket is destroyed as soon as the limit is crossed.
 * timeoutMs is a hard deadline for the whole exchange; unlike
 * req.setTimeout it is not refreshed by incoming data, so a peer cannot keep
 * the connection open by trickling bytes.
 */
export function boundedRequest(
  options: http.RequestOptions,
  body: string | null,
  timeoutMs: number,
  maxBytes: number = MAX_RESPONSE_BYTES
): Promise<BoundedResponse> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let deadline: ReturnType<typeof setTimeout> | null = null;

    const req = http.request(options, (res) => {
      const declared = Number(res.headers['content-length']);
      if (Number.isFinite(declared) && declared > maxBytes) {
        fail(new BodyTooLargeError(maxBytes));
        return;
      }

      let chunks: Buffer[] = [];
      let total = 0;
      res.on('data', (chunk: Buffer) => {
        if (settled) return;
        total += chunk.length;
        if (total > maxBytes) {
          chunks = [];
          fail(new BodyTooLargeError(maxBytes));
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => {
        if (settled) return;
        settled = true;
        if (deadline) clearTimeout(deadline);
        resolve({
          statusCode: res.statusCode ?? 0,
          body: Buffer.concat(chunks, total).toString('utf8')
        });
      });
      res.on('error', (err) => fail(err));
      res.on('close', () => fail(new Error('connection closed before response completed')));
    });

    function fail(err: Error): void {
      if (settled) return;
      settled = true;
      if (deadline) clearTimeout(deadline);
      req.destroy();
      reject(err);
    }

    deadline = setTimeout(() => fail(new Error(`request timed out after ${timeoutMs}ms`)), timeoutMs);
    req.on('error', (err) => fail(err));
    if (body !== null) req.write(body);
    req.end();
  });
}

/**
 * Read an incoming request body, refusing to hold more than maxBytes. Rejects
 * with BodyTooLargeError when the declared or received size exceeds the limit;
 * the caller is responsible for answering and closing the connection.
 */
export function readBoundedRequestBody(
  req: http.IncomingMessage,
  maxBytes: number = MAX_REQUEST_BODY_BYTES
): Promise<string> {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > maxBytes) {
      reject(new BodyTooLargeError(maxBytes));
      return;
    }

    let settled = false;
    let chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        settled = true;
        chunks = [];
        req.pause();
        reject(new BodyTooLargeError(maxBytes));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks, total).toString('utf8'));
    });
    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}
