import { spawn, spawnSync, type ChildProcess } from 'child_process';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';

/**
 * Spec for stream-host selection on POST /api/stream/start.
 *
 * The companion listens without a credential. A caller who can open the audio
 * socket must not learn a local interface address by supplying a device id
 * whose prefix matches that interface. The id under test is not a discovered
 * speaker: its last octet differs from the interface address, and discovery
 * has no such device. The same address must not remain readable from
 * GET /api/stream/status or GET /api/debug/logs after the attempt.
 *
 * IPv6 device ids are not covered. The selector splits on ":" and compares
 * the first three dotted octets, so it only implements an IPv4 prefix match.
 */

const SERVER_ROOT = path.resolve(__dirname, '../..');
const HIDDEN_ADDRESS = '10.88.77.5';
const HIDDEN_PREFIX = '10.88.77';

interface ExternalIpv4 {
  name: string;
  address: string;
}

function externalIpv4InWalkOrder(): ExternalIpv4[] {
  const found: ExternalIpv4[] = [];
  const interfaces = os.networkInterfaces();
  for (const name of Object.keys(interfaces)) {
    const configs = interfaces[name];
    if (!configs) continue;
    for (const config of configs) {
      if (config.family === 'IPv4' && !config.internal && config.address) {
        found.push({ name, address: config.address });
      }
    }
  }
  return found;
}

function ensureHiddenAddress(): { iface: string; added: boolean } {
  const before = externalIpv4InWalkOrder();
  if (before.length === 0) {
    throw new Error('no external IPv4 interface is available');
  }
  const existing = before.find((item) => item.address === HIDDEN_ADDRESS);
  if (existing) {
    if (before[0].address === HIDDEN_ADDRESS) {
      throw new Error('probe address is the default stream host');
    }
    return { iface: existing.name, added: false };
  }
  const iface = before[0].name;
  const added = spawnSync(
    'sudo',
    ['-n', 'ip', 'addr', 'add', `${HIDDEN_ADDRESS}/24`, 'dev', iface],
    { encoding: 'utf8' }
  );
  if (added.status !== 0) {
    const detail = `${added.stderr || ''}${added.stdout || ''}`.trim();
    throw new Error(`could not add ${HIDDEN_ADDRESS} on ${iface}: ${detail}`);
  }
  const after = externalIpv4InWalkOrder();
  if (!after.some((item) => item.address === HIDDEN_ADDRESS)) {
    throw new Error(`${HIDDEN_ADDRESS} was not visible to os.networkInterfaces()`);
  }
  if (after[0].address === HIDDEN_ADDRESS) {
    throw new Error('probe address became the default stream host');
  }
  return { iface, added: true };
}

function removeHiddenAddress(iface: string): void {
  spawnSync(
    'sudo',
    ['-n', 'ip', 'addr', 'del', `${HIDDEN_ADDRESS}/24`, 'dev', iface],
    { encoding: 'utf8' }
  );
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        server.close(() => reject(new Error('could not allocate a port')));
        return;
      }
      const { port } = address;
      server.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function startCompanion(apiPort: number, wsPort: number, streamPort: number): {
  child: ChildProcess;
  output: string[];
} {
  const output: string[] = [];
  const env = { ...process.env };
  delete env.STREAM_HOST;
  env.API_PORT = String(apiPort);
  env.WS_PORT = String(wsPort);
  env.HTTP_STREAM_PORT = String(streamPort);
  const child = spawn(
    path.join(SERVER_ROOT, 'node_modules/.bin/ts-node'),
    ['--transpile-only', path.join(SERVER_ROOT, 'src/index.ts')],
    { cwd: SERVER_ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] }
  );
  const capture = (chunk: Buffer) => {
    output.push(chunk.toString());
  };
  child.stdout?.on('data', capture);
  child.stderr?.on('data', capture);
  return { child, output };
}

async function waitForOutput(output: string[], needle: string): Promise<void> {
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    if (output.join('').includes(needle)) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(
    `timed out waiting for "${needle}". output:\n${output.join('').slice(-4000)}`
  );
}

function stopCompanion(child: ChildProcess): Promise<void> {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
    }, 3000);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
    child.kill('SIGTERM');
  });
}

function openAudioSocket(port: number): Promise<WebSocket> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.terminate();
      reject(new Error('audio socket open timed out'));
    }, 5000);
    ws.once('open', () => {
      clearTimeout(timer);
      resolve(ws);
    });
    ws.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

async function httpText(url: string, init?: RequestInit): Promise<{ status: number; body: string }> {
  const response = await fetch(url, init);
  const body = await response.text();
  return { status: response.status, body };
}

describe('stream host selection', () => {
  it(
    'does not reveal a local interface address for an undiscovered caller-supplied prefix',
    async () => {
      const hidden = ensureHiddenAddress();
      const probeDeviceId = `${HIDDEN_PREFIX}.9:1400`;
      expect(probeDeviceId.startsWith(`${HIDDEN_ADDRESS}:`)).toBe(false);
      expect(probeDeviceId.startsWith(`${HIDDEN_PREFIX}.`)).toBe(true);

      let child: ChildProcess | undefined;
      let audio: WebSocket | undefined;
      try {
        const apiPort = await freePort();
        const wsPort = await freePort();
        const streamPort = await freePort();
        const started = startCompanion(apiPort, wsPort, streamPort);
        child = started.child;
        await waitForOutput(started.output, `API server on port ${apiPort}`);

        audio = await openAudioSocket(wsPort);
        if (audio.readyState !== WebSocket.OPEN) {
          throw new Error('audio socket is not open');
        }

        const headers = { 'Content-Type': 'application/json' };
        const start = await httpText(`http://127.0.0.1:${apiPort}/api/stream/start`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ deviceIds: [probeDeviceId] })
        });
        const status = await httpText(`http://127.0.0.1:${apiPort}/api/stream/status`);
        const logs = await httpText(`http://127.0.0.1:${apiPort}/api/debug/logs`);

        expect(start.body, started.output.join('').slice(-4000)).not.toContain(
          'Start streaming first'
        );

        const leaks: string[] = [];
        if (start.body.includes(HIDDEN_ADDRESS)) {
          leaks.push(`POST /api/stream/start ${start.status}: ${start.body}`);
        }
        if (status.body.includes(HIDDEN_ADDRESS)) {
          leaks.push(`GET /api/stream/status ${status.status}: ${status.body}`);
        }
        if (logs.body.includes(HIDDEN_ADDRESS)) {
          leaks.push(`GET /api/debug/logs ${logs.status}: ${logs.body}`);
        }
        expect(leaks).toEqual([]);
      } finally {
        if (audio) {
          audio.close();
        }
        if (child) {
          await stopCompanion(child);
        }
        if (hidden.added) {
          removeHiddenAddress(hidden.iface);
        }
      }
    },
    40000
  );
});
