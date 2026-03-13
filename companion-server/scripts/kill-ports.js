#!/usr/bin/env node
'use strict';
const { execSync } = require('child_process');
const PORTS = [8765, 3000, 8000];
const isWin = process.platform === 'win32';
for (const port of PORTS) {
  try {
    if (isWin) {
      const out = execSync(`netstat -ano | findstr :${port}`, { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] });
      const lines = out.trim().split(/\r?\n/);
      const pids = new Set();
      for (const line of lines) {
        const m = line.trim().split(/\s+/);
        const pid = m[m.length - 1];
        if (pid && pid !== '0' && /^\d+$/.test(pid)) pids.add(pid);
      }
      for (const pid of pids) {
        try {
          execSync(`taskkill /PID ${pid} /F`, { stdio: 'ignore' });
        } catch {
          // Process may have exited
        }
      }
    } else {
      try {
        const pids = execSync(`lsof -ti:${port}`, { encoding: 'utf8' }).trim();
        if (pids) {
          execSync(`kill -9 ${pids}`, { stdio: 'ignore' });
        }
      } catch {
        // Port not in use
      }
    }
  } catch {
    // Port not in use, ignore
  }
}
