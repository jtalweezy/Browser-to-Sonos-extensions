import { spawn, ChildProcess } from 'child_process';
import * as dgram from 'dgram';
import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';
import { describe, expect, it } from 'vitest';

const SSDP_ADDRESS = '239.255.255.250';
const SSDP_PORT = 1900;
const SERVER_ROOT = path.resolve(__dirname, '../..');
const RUNNER = path.join(__dirname, 'ssdp-discovery-runner.ts');
const SERVER_ENTRY = path.join(SERVER_ROOT, 'src/index.ts');

/**
 * Values that `new URL` rejects. The first is the reply named by the report.
 * Each one is a separate datagram so a handler that catches only one shape
 * still fails the test.
 */
const MALFORMED_LOCATIONS = [
  'not-a-url',
  'http://',
  '://missing',
  'http://[::1',
  'not a url',
  '   ',
  'http://%',
  '///'
];

const VALID_LOCATION = 'http://127.0.0.1:9/xml/device_description.xml';
const VALID_DEVICE_ID = '127.0.0.1:9';

interface ExitResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

interface DeviceRecord {
  id: string;
  type: string;
  ip: string;
}

interface Responder {
  arm(pid: number): void;
  waitUntilSent(): Promise<void>;
  close(): void;
}

function childEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...extra };
  // Vitest may set this in the parent. The child has to be a normal Node
  // process so an unhandled rejection uses the runtime default.
  delete env.NODE_OPTIONS;
  return env;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function ssdpResponse(location: string): Buffer {
  return Buffer.from([
    'HTTP/1.1 200 OK',
    'CACHE-CONTROL: max-age=1800',
    'EXT:',
    'LOCATION: ' + location,
    'ST: urn:schemas-upnp-org:device:ZonePlayer:1',
    'USN: uuid:ssdp-location-test::urn:schemas-upnp-org:device:ZonePlayer:1',
    '',
    ''
  ].join('\r\n'));
}

function sendAll(sock: dgram.Socket, port: number, address: string): Promise<void> {
  const locations = MALFORMED_LOCATIONS.concat([VALID_LOCATION]);
  return new Promise((resolve, reject) => {
    let index = 0;
    const next = (): void => {
      if (index >= locations.length) {
        resolve();
        return;
      }
      const location = locations[index];
      index += 1;
      sock.send(ssdpResponse(location), port, address, (err) => {
        if (err) {
          reject(err);
          return;
        }
        next();
      });
    };
    next();
  });
}

/**
 * Ephemeral UDP port of the discovery socket. Replying there is the same
 * delivery an SSDP response uses after it reads the M-SEARCH source port.
 */
function udpPortsForPid(pid: number): number[] {
  const fdDir = '/proc/' + String(pid) + '/fd';
  let fds: string[] = [];
  try {
    fds = fs.readdirSync(fdDir);
  } catch {
    return [];
  }
  const inodes = new Set<string>();
  for (const fd of fds) {
    try {
      const target = fs.readlinkSync(path.join(fdDir, fd));
      const match = /^socket:\[(\d+)\]$/.exec(target);
      if (match) {
        inodes.add(match[1]);
      }
    } catch {
      // The fd can close between readdir and readlink.
    }
  }
  if (inodes.size === 0) {
    return [];
  }
  let table = '';
  try {
    table = fs.readFileSync('/proc/net/udp', 'utf8');
  } catch {
    return [];
  }
  const ports: number[] = [];
  for (const line of table.split('\n').slice(1)) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 10 || !inodes.has(parts[9])) {
      continue;
    }
    const portHex = parts[1].split(':')[1];
    const port = parseInt(portHex, 16);
    if (port > 0) {
      ports.push(port);
    }
  }
  return ports;
}

function openResponder(): Promise<Responder> {
  return new Promise((resolve, reject) => {
    const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    let sent = false;
    let sendResult: Promise<void> = Promise.resolve();
    let poll: ReturnType<typeof setInterval> | null = null;

    const deliver = (port: number, address: string): void => {
      if (sent) {
        return;
      }
      sent = true;
      if (poll) {
        clearInterval(poll);
        poll = null;
      }
      sendResult = sendAll(sock, port, address);
    };

    sock.on('message', (msg: Buffer, rinfo: dgram.RemoteInfo) => {
      if (!msg.toString().includes('M-SEARCH')) {
        return;
      }
      deliver(rinfo.port, rinfo.address);
    });

    sock.once('error', (err: Error) => {
      reject(err);
    });

    sock.bind(SSDP_PORT, () => {
      try {
        sock.addMembership(SSDP_ADDRESS);
      } catch (err) {
        sock.close();
        reject(err instanceof Error ? err : new Error(String(err)));
        return;
      }
      resolve({
        arm(pid: number): void {
          poll = setInterval(() => {
            if (sent) {
              return;
            }
            const ports = udpPortsForPid(pid).filter((port) => port !== SSDP_PORT);
            if (ports.length === 0) {
              return;
            }
            deliver(ports[0], '127.0.0.1');
          }, 50);
        },
        async waitUntilSent(): Promise<void> {
          const deadline = Date.now() + 4000;
          while (!sent && Date.now() < deadline) {
            await delay(50);
          }
          if (!sent) {
            throw new Error('discovery search was not answered');
          }
          await sendResult;
        },
        close(): void {
          if (poll) {
            clearInterval(poll);
            poll = null;
          }
          try {
            sock.close();
          } catch {
            // Already closed.
          }
        }
      });
    });
  });
}

function spawnTs(script: string, extraEnv: Record<string, string> = {}): ChildProcess {
  return spawn(process.execPath, [
    '-r',
    'ts-node/register/transpile-only',
    script
  ], {
    cwd: SERVER_ROOT,
    env: childEnv(extraEnv),
    stdio: ['ignore', 'pipe', 'pipe']
  });
}

function waitForExit(child: ChildProcess, timeoutMs: number): Promise<ExitResult> {
  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error('timed out waiting for discovery process\n' + stderr));
    }, timeoutMs);
    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr });
    });
  });
}

function parseDevices(stdout: string): DeviceRecord[] {
  const line = stdout.split('\n').find((entry) => entry.startsWith('DISCOVER_OK '));
  if (!line) {
    throw new Error('discover did not report a device list: ' + stdout);
  }
  return JSON.parse(line.slice('DISCOVER_OK '.length)) as DeviceRecord[];
}

function httpGet(url: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.get(url, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => {
        chunks.push(chunk);
      });
      res.on('end', () => {
        resolve({
          status: res.statusCode || 0,
          body: Buffer.concat(chunks).toString()
        });
      });
    });
    req.on('error', reject);
    req.setTimeout(15000, () => {
      req.destroy(new Error('device list request timed out'));
    });
  });
}

describe('SSDP LOCATION parsing', () => {
  it('keeps discovery alive and returns the valid speaker after malformed LOCATION replies', async () => {
    const responder = await openResponder();
    const child = spawnTs(RUNNER);
    responder.arm(child.pid || 0);
    try {
      const finished = waitForExit(child, 12000);
      await responder.waitUntilSent();
      const result = await finished;
      expect(result.code, result.stderr).toBe(0);
      const devices = parseDevices(result.stdout);
      const match = devices.find((device) => device.id === VALID_DEVICE_ID);
      expect(match).toBeDefined();
      expect(match?.type).toBe('sonos');
      expect(match?.ip).toBe('127.0.0.1');
    } finally {
      if (child.exitCode === null && !child.killed) {
        child.kill('SIGKILL');
      }
      responder.close();
    }
  }, 20000);

  it('serves GET /api/devices after a malformed SSDP LOCATION without exiting', async () => {
    const apiPort = '32123';
    const responder = await openResponder();
    const child = spawnTs(SERVER_ENTRY, {
      API_PORT: apiPort,
      HTTP_STREAM_PORT: '32124',
      WS_PORT: '32125'
    });
    responder.arm(child.pid || 0);
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    try {
      const readyDeadline = Date.now() + 10000;
      while (!stdout.includes('API server on port') && Date.now() < readyDeadline) {
        if (child.exitCode !== null) {
          throw new Error('server exited during startup: ' + stderr);
        }
        await delay(50);
      }
      expect(stdout).toContain('API server on port');

      const request = httpGet('http://127.0.0.1:' + apiPort + '/api/devices')
        .then(
          (response) => ({ ok: true as const, response }),
          (err: unknown) => ({ ok: false as const, err })
        );
      await responder.waitUntilSent();
      const outcome = await request;
      if (!outcome.ok) {
        throw new Error(
          'device list request failed: ' + String(outcome.err) +
          '\nexit=' + String(child.exitCode) + '\n' + stderr
        );
      }
      const response = outcome.response;
      expect(response.status, stderr).toBe(200);
      const devices = JSON.parse(response.body) as DeviceRecord[];
      const match = devices.find((device) => device.id === VALID_DEVICE_ID);
      expect(match).toBeDefined();
      expect(match?.type).toBe('sonos');
      expect(match?.ip).toBe('127.0.0.1');
      expect(child.exitCode).toBeNull();
    } finally {
      if (child.exitCode === null && !child.killed) {
        child.kill('SIGKILL');
      }
      responder.close();
    }
  }, 20000);
});
