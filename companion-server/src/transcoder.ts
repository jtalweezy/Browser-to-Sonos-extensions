import { spawn } from 'child_process';
import { PassThrough } from 'stream';

const INPUT_BUFFER_KB = 128;

function getFfmpegPath(): string {
  return process.env.FFMPEG_PATH || 'ffmpeg';
}

export async function checkFfmpegAvailable(): Promise<boolean> {
  return new Promise((resolve) => {
    const ffmpeg = spawn(getFfmpegPath(), ['-version'], { stdio: 'ignore' });
    ffmpeg.on('error', () => resolve(false));
    ffmpeg.on('close', (code) => resolve(code === 0));
  });
}

export function createTranscoder(): { input: PassThrough; output: NodeJS.ReadableStream } {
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

  input.pipe(ffmpeg.stdin);

  // EPIPE here (FFmpeg exited, e.g. on invalid input) must not crash the process.
  ffmpeg.stdin.on('error', (err) => {
    input.unpipe(ffmpeg.stdin);
    input.emit('error', err);
  });

  ffmpeg.on('exit', (code) => {
    if (code !== 0 && !input.writableEnded) {
      input.unpipe(ffmpeg.stdin);
      input.emit('error', new Error(`FFmpeg exited with code ${code}`));
    }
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

  return { input, output: ffmpeg.stdout! };
}
