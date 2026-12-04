import * as crypto from 'crypto';
import type { IncomingMessage } from 'http';

const MIN_TOKEN_LENGTH = 16;

export interface ApiToken {
  value: string;
  generated: boolean;
}

/**
 * Resolve the shared secret the extension must send to the control API.
 * When COMPANION_API_TOKEN is unset, a random per-process token is generated so
 * the API never runs without a credential.
 */
export function resolveApiToken(env: NodeJS.ProcessEnv = process.env): ApiToken {
  const configured = (env.COMPANION_API_TOKEN || '').trim();
  if (configured) {
    if (configured.length < MIN_TOKEN_LENGTH) {
      console.warn(
        `[Startup] COMPANION_API_TOKEN is shorter than ${MIN_TOKEN_LENGTH} characters. Use a long random value.`
      );
    }
    return { value: configured, generated: false };
  }
  return { value: crypto.randomBytes(32).toString('base64url'), generated: true };
}

function digest(value: string): Buffer {
  return crypto.createHash('sha256').update(value, 'utf8').digest();
}

/**
 * Exact, constant-time comparison of "Authorization: Bearer <token>".
 * Query parameters, cookies, and partial matches are not accepted.
 */
export function isAuthorized(req: IncomingMessage, token: string): boolean {
  const header = req.headers.authorization;
  if (typeof header !== 'string') return false;
  const match = /^Bearer (.+)$/.exec(header);
  if (!match) return false;
  return crypto.timingSafeEqual(digest(match[1]), digest(token));
}
