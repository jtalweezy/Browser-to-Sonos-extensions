import * as fs from 'fs';
import * as path from 'path';

const MAX_LINES = 500;
const MAX_FILE_BYTES = 100 * 1024;
const MAX_MESSAGE_CHARS = 2048;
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

function readFileTail(file: string, size: number, maxBytes: number): string {
  const length = Math.min(size, maxBytes);
  const buf = Buffer.alloc(length);
  const fd = fs.openSync(file, 'r');
  try {
    fs.readSync(fd, buf, 0, length, size - length);
  } finally {
    fs.closeSync(fd);
  }
  return buf.toString('utf8');
}

function truncateIfNeeded(): void {
  try {
    if (fs.existsSync(LOG_FILE)) {
      const stat = fs.statSync(LOG_FILE);
      if (stat.size > MAX_FILE_BYTES) {
        fileHandle?.end();
        fileHandle = null;
        const content = readFileTail(LOG_FILE, stat.size, MAX_FILE_BYTES);
        const lines = content.split('\n');
        // The tail usually starts mid-line.
        lines.shift();
        const keep = lines.slice(-Math.floor(MAX_FILE_BYTES / 80));
        fs.writeFileSync(LOG_FILE, keep.join('\n') + '\n', 'utf8');
        openLogFile();
      }
    }
  } catch {
    // Ignore
  }
}

function append(category: LogCategory, rawMessage: string): void {
  const message = rawMessage.length > MAX_MESSAGE_CHARS
    ? `${rawMessage.slice(0, MAX_MESSAGE_CHARS)}... [${rawMessage.length - MAX_MESSAGE_CHARS} chars truncated]`
    : rawMessage;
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
}

export function streamLog(message: string): void {
  append('stream', message);
  console.log(`[stream] ${message}`);
}

export function sonosLog(message: string): void {
  append('sonos', message);
  console.log(`[Sonos] ${message}`);
}

export function sonosError(message: string): void {
  append('sonos', message);
  console.error(`[Sonos] ${message}`);
}

export function websocketLog(message: string): void {
  append('websocket', message);
  console.log(`[WebSocket] ${message}`);
}

export function transcoderLog(message: string, isError = false): void {
  append('transcoder', message);
  if (isError) {
    console.error(`[Transcoder] ${message}`);
  } else {
    console.log(`[Transcoder] ${message}`);
  }
}

export function startupLog(message: string): void {
  append('startup', message);
  console.log(message);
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
