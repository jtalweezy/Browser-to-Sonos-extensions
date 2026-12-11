import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const SECRET_BYTES = 32;
const MIN_SECRET_LENGTH = 32;
const MIN_CHALLENGE_LENGTH = 16;
const MAX_CHALLENGE_LENGTH = 256;
// O_NOFOLLOW is not defined on Windows; there the file lives in the user profile, which is user-only by default ACL.
const O_NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;

export function getSecretPath(): string {
  return process.env.COMPANION_SECRET_FILE || path.join(os.homedir(), '.browser-to-sonos', 'companion-secret');
}

function assertPrivateFile(stat: fs.Stats, filePath: string): void {
  if (!stat.isFile()) {
    throw new Error(`Companion secret ${filePath} is not a regular file`);
  }
  if (typeof process.getuid === 'function') {
    if (stat.uid !== process.getuid()) {
      throw new Error(`Companion secret ${filePath} is not owned by the current user`);
    }
    if ((stat.mode & 0o077) !== 0) {
      throw new Error(`Companion secret ${filePath} is readable by other users; run chmod 600 on it`);
    }
  }
}

function createSecretFile(filePath: string): string | null {
  let fd: number;
  try {
    fd = fs.openSync(
      filePath,
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | O_NOFOLLOW,
      0o600
    );
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return null;
    throw err;
  }
  try {
    const secret = crypto.randomBytes(SECRET_BYTES).toString('hex');
    fs.writeSync(fd, `${secret}\n`);
    fs.fsyncSync(fd);
    return secret;
  } finally {
    fs.closeSync(fd);
  }
}

function readSecretFile(filePath: string): string {
  const fd = fs.openSync(filePath, fs.constants.O_RDONLY | O_NOFOLLOW);
  try {
    assertPrivateFile(fs.fstatSync(fd), filePath);
    const secret = fs.readFileSync(fd, 'utf8').trim();
    if (secret.length < MIN_SECRET_LENGTH) {
      throw new Error(`Companion secret ${filePath} is too short; delete it to generate a new one`);
    }
    return secret;
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Returns the per-install shared secret, creating it with user-only
 * permissions on first run. The extension must be given the same value.
 */
export function loadOrCreateSecret(filePath: string = getSecretPath()): string {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  return createSecretFile(filePath) ?? readSecretFile(filePath);
}

export function isValidChallenge(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length >= MIN_CHALLENGE_LENGTH &&
    value.length <= MAX_CHALLENGE_LENGTH
  );
}

export function createProof(secret: string, challenge: string): string {
  return crypto.createHmac('sha256', secret).update(challenge, 'utf8').digest('hex');
}

export function verifyProof(secret: string, challenge: string, proof: unknown): boolean {
  if (typeof proof !== 'string') return false;
  const expected = Buffer.from(createProof(secret, challenge), 'utf8');
  const actual = Buffer.from(proof, 'utf8');
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
}

export function createChallenge(): string {
  return crypto.randomBytes(16).toString('hex');
}
