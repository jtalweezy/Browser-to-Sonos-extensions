import { spawn } from 'child_process';
import { PassThrough } from 'stream';

export function createTranscoder(): { input: PassThrough; output: NodeJS.ReadableStream } {
  const input = new PassThrough();

  const ffmpeg = spawn('ffmpeg', [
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

  ffmpeg.stderr?.on('data', () => {
    // Suppress ffmpeg stderr for cleaner logs
  });

  ffmpeg.on('error', (err) => {
    input.emit('error', err);
  });

  return { input, output: ffmpeg.stdout! };
}
