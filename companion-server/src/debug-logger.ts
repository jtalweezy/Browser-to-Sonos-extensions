import * as fs from 'fs';
import * as path from 'path';

const MAX_LINES = 500;
const MAX_FILE_BYTES = 100 * 1024;
const LOG_DIR = path.join(__dirname, '..', 'logs');
const LOG_FILE = path.join(LOG_DIR, 'debug.log');

export type LogCategory = 'stream' | 'sonos' | 'websocket' | 'transcoder' | 'startup';

export interface LogEntry {
  ts: string;
  category: LogCategory;
  message: string;
  raw: string;
}

const buffer: LogEntry[] = [];
let fileHandle: fs.WriteStream | null = null;

function timestamp(): string {
  const d = new Date();
  return d.toTimeString().slice(0, 12) + '.' + String(d.getMilliseconds()).padStart(3, '0');
}

function ensureLogDir(): void {
  try {
    if (!fs.existsSync(LOG_DIR)) {
      fs.mkdirSync(LOG_DIR, { recursive: true });
    }
  } catch {
    // Ignore
  }
}

function openLogFile(): void {
  if (fileHandle) return;
  ensureLogDir();
  try {
    fileHandle = fs.createWriteStream(LOG_FILE, { flags: 'a' });
  } catch {
    // Ignore
  }
}

function truncateIfNeeded(): void {
  try {
    if (fs.existsSync(LOG_FILE)) {
      const stat = fs.statSync(LOG_FILE);
      if (stat.size > MAX_FILE_BYTES) {
        fileHandle?.end();
        fileHandle = null;
        const content = fs.readFileSync(LOG_FILE, 'utf8');
        const lines = content.split('\n');
        const keep = lines.slice(-Math.floor(MAX_FILE_BYTES / 80));
        fs.writeFileSync(LOG_FILE, keep.join('\n') + '\n', 'utf8');
        openLogFile();
      }
    }
  } catch {
    // Ignore
  }
}

const STREAM_TOKEN_PATTERN = /\/stream\/[A-Za-z0-9_-]+\.mp3/g;

/**
 * Replace the secret stream path token. Logs are served by the unauthenticated
 * /api/debug/logs endpoint, so they must never contain a playable stream URL.
 */
export function redactStreamToken(text: string): string {
  return text.replace(STREAM_TOKEN_PATTERN, '/stream/<redacted>.mp3');
}

function append(category: LogCategory, unsafeMessage: string): string {
  const message = redactStreamToken(unsafeMessage);
  const ts = timestamp();
  const raw = `[${ts}] [${category}] ${message}`;
  const entry: LogEntry = { ts, category, message, raw };

  buffer.push(entry);
  if (buffer.length > MAX_LINES) {
    buffer.shift();
  }

  openLogFile();
  truncateIfNeeded();
  if (fileHandle) {
    fileHandle.write(raw + '\n');
  }
  return message;
}

export function streamLog(message: string): void {
  console.log(`[stream] ${append('stream', message)}`);
}

export function sonosLog(message: string): void {
  console.log(`[Sonos] ${append('sonos', message)}`);
}

export function sonosError(message: string): void {
  console.error(`[Sonos] ${append('sonos', message)}`);
}

export function websocketLog(message: string): void {
  console.log(`[WebSocket] ${append('websocket', message)}`);
}

export function transcoderLog(message: string, isError = false): void {
  const safe = append('transcoder', message);
  if (isError) {
    console.error(`[Transcoder] ${safe}`);
  } else {
    console.log(`[Transcoder] ${safe}`);
  }
}

export function startupLog(message: string): void {
  console.log(append('startup', message));
}

export function getLogs(tail?: number): LogEntry[] {
  const arr = [...buffer];
  if (tail && tail > 0) {
    return arr.slice(-tail);
  }
  return arr;
}

export function getLogsRaw(tail?: number): string[] {
  return getLogs(tail).map((e) => e.raw);
}

export function getLogFilePath(): string {
  return LOG_FILE;
}
