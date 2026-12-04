import { spawn } from 'child_process';
import { PassThrough } from 'stream';

const INPUT_BUFFER_KB = 128;
const FFMPEG_CHECK_TTL_MS = 30000;

let ffmpegCheck: { result: Promise<boolean>; at: number } | null = null;

function getFfmpegPath(): string {
  return process.env.FFMPEG_PATH || 'ffmpeg';
}

function runFfmpegCheck(): Promise<boolean> {
  return new Promise((resolve) => {
    const ffmpeg = spawn(getFfmpegPath(), ['-version'], { stdio: 'ignore' });
    ffmpeg.on('error', () => resolve(false));
    ffmpeg.on('close', (code) => resolve(code === 0));
  });
}

/**
 * Cached so that callers (e.g. the health endpoint) cannot spawn one FFmpeg
 * process per request; concurrent callers share the same in-flight check.
 */
export function checkFfmpegAvailable(): Promise<boolean> {
  const now = Date.now();
  if (!ffmpegCheck || now - ffmpegCheck.at > FFMPEG_CHECK_TTL_MS) {
    ffmpegCheck = { result: runFfmpegCheck(), at: now };
  }
  return ffmpegCheck.result;
}

export interface Transcoder {
  input: PassThrough;
  output: NodeJS.ReadableStream;
  /** Resolves once the FFmpeg process has exited or failed to start. */
  exited: Promise<void>;
  kill(): void;
}

export function createTranscoder(): Transcoder {
  const input = new PassThrough({ highWaterMark: INPUT_BUFFER_KB * 1024 });
  const ffmpegPath = getFfmpegPath();

  const ffmpeg = spawn(ffmpegPath, [
    '-fflags', '+nobuffer',
    '-f', 'webm',
    '-i', 'pipe:0',
    '-f', 'mp3',
    '-acodec', 'libmp3lame',
    '-b:a', '128k',
    '-ar', '44100',
    '-ac', '2',
    'pipe:1'
  ], {
    stdio: ['pipe', 'pipe', 'pipe']
  });

  const exited = new Promise<void>((resolve) => {
    ffmpeg.once('close', () => resolve());
    ffmpeg.once('error', () => resolve());
  });

  input.pipe(ffmpeg.stdin);
  ffmpeg.stdin.on('error', () => {
    // EPIPE after FFmpeg exits; exit is reported via `exited`
  });

  ffmpeg.stderr?.on('data', () => {
    // Suppress stderr; errors surface via handleTranscoderError
  });

  ffmpeg.on('error', (err: NodeJS.ErrnoException) => {
    const msg = err.code === 'ENOENT'
      ? 'FFmpeg not found. Install FFmpeg and add to PATH, or set FFMPEG_PATH env var.'
      : err.message;
    input.emit('error', new Error(msg));
  });

  const kill = (): void => {
    if (ffmpeg.exitCode === null && ffmpeg.signalCode === null) {
      ffmpeg.kill('SIGKILL');
    }
  };

  return { input, output: ffmpeg.stdout, exited, kill };
}
