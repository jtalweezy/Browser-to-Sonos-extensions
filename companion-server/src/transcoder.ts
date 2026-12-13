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

  let failed = false;
  const killFfmpeg = () => {
    if (ffmpeg.exitCode === null && ffmpeg.signalCode === null) {
      ffmpeg.kill('SIGKILL');
    }
  };
  // FFmpeg can exit at any time (e.g. on invalid input). Every pipe error and
  // early exit must end up here so it is reported on `input` instead of being
  // thrown as an unhandled stream error that would take down the process.
  const fail = (err: Error) => {
    if (failed) return;
    failed = true;
    input.unpipe(ffmpeg.stdin);
    ffmpeg.stdin.destroy();
    killFfmpeg();
    input.destroy(err);
  };

  ffmpeg.stdin.on('error', (err: Error) => {
    fail(new Error(`FFmpeg input pipe failed: ${err.message}`));
  });
  ffmpeg.stdout.on('error', (err: Error) => {
    fail(new Error(`FFmpeg output pipe failed: ${err.message}`));
  });
  ffmpeg.stderr.on('error', () => {
    // stderr is only drained; its failure alone does not affect transcoding.
  });

  input.pipe(ffmpeg.stdin);

  ffmpeg.stderr.on('data', () => {
    // Suppress stderr; errors surface via handleTranscoderError
  });

  ffmpeg.on('error', (err: NodeJS.ErrnoException) => {
    const msg = err.code === 'ENOENT'
      ? 'FFmpeg not found. Install FFmpeg and add to PATH, or set FFMPEG_PATH env var.'
      : err.message;
    fail(new Error(msg));
  });

  ffmpeg.on('exit', (code, signal) => {
    if (failed) return;
    if (code !== 0) {
      fail(new Error(`FFmpeg exited with ${code !== null ? `code ${code}` : `signal ${signal}`}`));
    } else if (!input.writableEnded) {
      fail(new Error('FFmpeg exited before the audio input ended'));
    }
  });

  input.on('close', () => {
    if (!input.writableFinished) {
      killFfmpeg();
    }
  });

  return { input, output: ffmpeg.stdout };
}
