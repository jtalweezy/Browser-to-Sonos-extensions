import * as crypto from 'crypto';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';

export const WS_BIND_HOST = '127.0.0.1';

const DEFAULT_MAX_WS_CLIENTS = 2;
const EXTENSION_ORIGIN_PREFIX = 'chrome-extension://';
const LOOPBACK_ADDRESSES = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

export interface WsAuthConfig {
  tokenDigest: Buffer;
  tokenSource: string;
  allowedOrigins: string[];
  maxClients: number;
}

export type UpgradeDecision =
  | { ok: true }
  | { ok: false; status: number; reason: string };

function digest(value: string): Buffer {
  return crypto.createHash('sha256').update(value, 'utf8').digest();
}

function defaultTokenFile(): string {
  return path.join(os.homedir(), '.browser-to-sonos', 'ws-token');
}

/**
 * Reads the per-install secret from tokenFile, creating it with a fresh
 * random value (owner-only permissions) if it does not exist yet.
 */
function loadOrCreateTokenFile(tokenFile: string): string {
  try {
    const existing = fs.readFileSync(tokenFile, 'utf8').trim();
    if (existing.length > 0) return existing;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  fs.mkdirSync(path.dirname(tokenFile), { recursive: true, mode: 0o700 });
  const token = crypto.randomBytes(32).toString('base64url');
  try {
    fs.writeFileSync(tokenFile, token + '\n', { mode: 0o600, flag: 'wx' });
    return token;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    const raced = fs.readFileSync(tokenFile, 'utf8').trim();
    if (raced.length === 0) throw new Error(`WebSocket token file ${tokenFile} is empty`);
    return raced;
  }
}

function parseMaxClients(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return DEFAULT_MAX_WS_CLIENTS;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`COMPANION_MAX_WS_CLIENTS must be a positive integer, got "${raw}"`);
  }
  return value;
}

export function loadWsAuthConfig(env: NodeJS.ProcessEnv = process.env): WsAuthConfig {
  const envToken = env.COMPANION_WS_TOKEN;
  let token: string;
  let tokenSource: string;
  if (envToken !== undefined && envToken.length > 0) {
    token = envToken;
    tokenSource = 'COMPANION_WS_TOKEN';
  } else {
    const tokenFile = env.COMPANION_TOKEN_FILE || defaultTokenFile();
    token = loadOrCreateTokenFile(tokenFile);
    tokenSource = tokenFile;
  }

  const allowedOrigins = (env.COMPANION_ALLOWED_ORIGIN || '')
    .split(',')
    .map((origin) => origin.trim())
    .filter((origin) => origin.length > 0);

  return {
    tokenDigest: digest(token),
    tokenSource,
    allowedOrigins,
    maxClients: parseMaxClients(env.COMPANION_MAX_WS_CLIENTS)
  };
}

function isLoopback(address: string | undefined): boolean {
  return address !== undefined && LOOPBACK_ADDRESSES.has(address);
}

function originAllowed(config: WsAuthConfig, origin: string | undefined): boolean {
  if (!origin) return false;
  if (config.allowedOrigins.length > 0) return config.allowedOrigins.includes(origin);
  // Without an explicit allowlist, only browser-extension pages qualify; web
  // pages cannot forge this scheme, and the token is still required.
  return origin.startsWith(EXTENSION_ORIGIN_PREFIX) && origin.length > EXTENSION_ORIGIN_PREFIX.length;
}

function tokenMatches(config: WsAuthConfig, req: http.IncomingMessage): boolean {
  let tokens: string[];
  try {
    tokens = new URL(req.url || '/', 'ws://localhost').searchParams.getAll('token');
  } catch {
    return false;
  }
  if (tokens.length !== 1) return false;
  return crypto.timingSafeEqual(digest(tokens[0]), config.tokenDigest);
}

/**
 * Decides whether an upgrade request may become an audio capture client.
 * Must be called before the handshake is completed and before any
 * transcoder is created for the connection.
 */
export function authorizeUpgrade(config: WsAuthConfig, req: http.IncomingMessage): UpgradeDecision {
  if (!isLoopback(req.socket.remoteAddress)) {
    return { ok: false, status: 403, reason: 'non-loopback client' };
  }
  if (!originAllowed(config, req.headers.origin)) {
    return { ok: false, status: 403, reason: 'origin not allowed' };
  }
  if (!tokenMatches(config, req)) {
    return { ok: false, status: 401, reason: 'missing or invalid token' };
  }
  return { ok: true };
}
