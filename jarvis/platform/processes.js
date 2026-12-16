'use strict';

const { spawn: defaultSpawn } = require('node:child_process');

const { spawnCollect } = require('./exec');

const MAX_PROCESS_LIST_BYTES = 4 * 1024 * 1024;
const TASKLIST_TIMEOUT_MS = 10000;
const TASKKILL_TIMEOUT_MS = 10000;
const POSIX_TERMINATION_GRACE_MS = 2000;
const SAFE_PROCESS_NAME = /^[A-Za-z0-9_.\- ]{1,64}$/;

// Default-deny list. A process must be explicitly absent from this set to be
// terminated. Names are stored without a trailing `.exe` and compared in
// lowercase, matching the SystemController and the process skills.
const WINDOWS_PROTECTED_PROCESSES = new Set([
  // NT kernel and session manager
  'system', 'registry', 'memory compression', 'secure system',
  'smss', 'csrss', 'lsass', 'lsaiso', 'wininit', 'winlogon',
  // Service control
  'services', 'svchost',
  // Desktop, shell, audio, and font helpers
  'dwm', 'explorer', 'audiodg', 'fontdrvhost', 'sihost',
  // Boot and task helpers
  'spoolsv', 'taskhost', 'taskhostw', 'lsm', 'winrt', 'ntoskrnl',
  // Anti-malware and EDR agents
  'msmpeng', 'smartscreen', 'securityhealthservice',
  'antimalware service executable', 'csfalconservice', 'sentinelagent',
  'cylancesvc', 'cb', 'carbonblack', 'xagt', 'falcon-sensor', 'taniumclient',
  // JARVIS ecosystem: never self-terminate
  'electron', 'jarvis', 'ollama', 'ollama app', 'node',
]);

const POSIX_PROTECTED_PROCESSES = new Set([
  // Init, kernel, and session managers
  'launchd', 'kernel_task', 'init', 'systemd', 'systemd-journal',
  'systemd-journald', 'systemd-logind', 'systemd-udevd',
  // Core daemons
  'dbus-daemon', 'configd', 'notifyd', 'logd', 'securityd',
  'opendirectoryd', 'powerd', 'diskarbitrationd', 'sshd',
  // Desktop session
  'loginwindow', 'windowserver', 'systemuiserver', 'dock', 'finder',
  // JARVIS ecosystem: never self-terminate
  'electron', 'jarvis', 'node',
]);

function normalizeProcessName(value) {
  const raw = String(value || '').trim().toLowerCase();
  const base = raw.split(/[\\/]/).pop() || '';
  return base.replace(/\.exe$/i, '');
}

function validateProcessName(value) {
  if (typeof value !== 'string') return null;
  const name = value.trim();
  if (!name || name.length > 64 || !SAFE_PROCESS_NAME.test(name)) return null;
  return name;
}

function parseCsvLine(line) {
  const fields = [];
  let value = '';
  let quoted = false;

  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if (quoted) {
      if (char === '"' && line[index + 1] === '"') {
        value += '"';
        index += 1;
      } else if (char === '"') {
        quoted = false;
      } else {
        value += char;
      }
    } else if (char === '"') {
      quoted = true;
    } else if (char === ',') {
      fields.push(value);
      value = '';
    } else {
      value += char;
    }
  }
  fields.push(value);
  return fields;
}

function parseTasklistCsv(output) {
  const processes = [];
  for (const line of String(output || '').split(/\r?\n/)) {
    if (!line.trim()) continue;
    const fields = parseCsvLine(line);
    if (fields.length < 2) continue;
    const name = fields[0].trim();
    const pid = Number.parseInt(fields[1], 10);
    if (!name || !Number.isInteger(pid) || pid <= 0) continue;
    processes.push({ pid, name });
  }
  return processes;
}

function parsePosixPs(output) {
  const processes = [];
  for (const line of String(output || '').split(/\r?\n/)) {
    if (!line.trim()) continue;
    const match = line.match(/^\s*(\d+)\s+(.+?)\s*$/);
    if (!match) continue;
    const pid = Number.parseInt(match[1], 10);
    const name = match[2].split(/[\\/]/).pop() || '';
    if (!name || !Number.isInteger(pid) || pid <= 0) continue;
    processes.push({ pid, name });
  }
  return processes;
}

function isWindowsProtected(name) {
  const normalized = normalizeProcessName(name);
  if (!normalized) return true;
  return WINDOWS_PROTECTED_PROCESSES.has(normalized);
}

function isPosixProtected(name) {
  const normalized = normalizeProcessName(name);
  if (!normalized) return true;
  return POSIX_PROTECTED_PROCESSES.has(normalized);
}

function createWindowsProcesses({ spawn = defaultSpawn } = {}) {
  if (typeof spawn !== 'function') {
    throw new Error('createWindowsProcesses requires a spawn function');
  }

  async function killTree(pid) {
    if (!Number.isInteger(pid) || pid <= 0) {
      throw new TypeError('processes.killTree requires a positive integer pid');
    }
    const result = await spawnCollect(spawn, 'taskkill', ['/PID', String(pid), '/T', '/F'], {
      timeoutMs: TASKKILL_TIMEOUT_MS,
      maxOutputBytes: 64 * 1024,
    });
    if (result.ok || result.exitCode === 128) return;
    throw new Error(result.error || `taskkill exited with code ${result.exitCode}`);
  }

  return Object.freeze({
    async list() {
      const result = await spawnCollect(spawn, 'tasklist', ['/FO', 'CSV', '/NH'], {
        timeoutMs: TASKLIST_TIMEOUT_MS,
        maxOutputBytes: MAX_PROCESS_LIST_BYTES,
      });
      if (!result.ok) {
        throw new Error(result.error || 'tasklist failed');
      }
      return parseTasklistCsv(result.stdout);
    },
    killTree,
    terminate: killTree,
    terminateChild(child) {
      const pid = child && Number.isInteger(child.pid) ? child.pid : null;
      if (!pid) {
        try {
          child.kill();
        } catch (_) {
          // The process may already have exited.
        }
        return;
      }

      try {
        const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
          shell: false,
          windowsHide: true,
          stdio: 'ignore',
        });
        killer.on('error', () => {
          try {
            child.kill();
          } catch (_) {
            // Best effort after taskkill failed.
          }
        });
        if (typeof killer.unref === 'function') killer.unref();
      } catch (_) {
        try {
          child.kill();
        } catch (_) {
          // Best effort after taskkill could not start.
        }
      }
    },
    async killByName(name) {
      const target = validateProcessName(name);
      if (!target) {
        return { ok: false, error: 'Invalid process name' };
      }
      if (isWindowsProtected(target)) {
        return { ok: false, error: `Refusing to terminate protected process: ${target}` };
      }
      const image = /\.exe$/i.test(target) ? target : `${target}.exe`;
      const result = await spawnCollect(spawn, 'taskkill', ['/IM', image, '/F'], {
        timeoutMs: TASKKILL_TIMEOUT_MS,
        maxOutputBytes: 64 * 1024,
      });
      if (result.ok || result.exitCode === 128) {
        return { ok: true, killed: [target] };
      }
      return { ok: false, error: result.error || `taskkill exited with code ${result.exitCode}` };
    },
    isProtected(name) {
      return isWindowsProtected(name);
    },
  });
}

function createPosixProcesses({
  spawn = defaultSpawn,
  kill = process.kill,
  wait = ms => new Promise(resolve => setTimeout(resolve, ms)),
  graceMs = POSIX_TERMINATION_GRACE_MS,
} = {}) {
  if (typeof spawn !== 'function') {
    throw new Error('createPosixProcesses requires a spawn function');
  }
  if (typeof kill !== 'function') {
    throw new Error('createPosixProcesses requires a kill function');
  }
  if (typeof wait !== 'function') {
    throw new Error('createPosixProcesses requires a wait function');
  }

  function signalGroup(pid, signal) {
    try {
      kill(-pid, signal);
      return true;
    } catch (error) {
      if (!error || error.code !== 'ESRCH') throw error;
    }
    try {
      kill(pid, signal);
      return true;
    } catch (error) {
      if (error && error.code === 'ESRCH') return false;
      throw error;
    }
  }

  async function killTree(pid) {
    if (!Number.isInteger(pid) || pid <= 0) {
      throw new TypeError('processes.killTree requires a positive integer pid');
    }
    if (!signalGroup(pid, 'SIGTERM')) return;
    await wait(graceMs);
    signalGroup(pid, 'SIGKILL');
  }

  async function terminate(pid) {
    if (!Number.isInteger(pid) || pid <= 0) {
      throw new TypeError('processes.terminate requires a positive integer pid');
    }
    try {
      kill(pid, 'SIGTERM');
    } catch (error) {
      if (error && error.code === 'ESRCH') return { ok: true, alreadyExited: true };
      throw error;
    }
    await wait(graceMs);
    try {
      kill(pid, 'SIGKILL');
    } catch (error) {
      if (!error || error.code !== 'ESRCH') throw error;
    }
    return { ok: true };
  }

  return Object.freeze({
    async list() {
      const result = await spawnCollect(spawn, 'ps', ['-A', '-o', 'pid=,comm='], {
        timeoutMs: TASKLIST_TIMEOUT_MS,
        maxOutputBytes: MAX_PROCESS_LIST_BYTES,
      });
      if (!result.ok) {
        throw new Error(result.error || 'ps failed');
      }
      return parsePosixPs(result.stdout);
    },
    killTree,
    terminate,
    terminateChild(child) {
      const pid = child && Number.isInteger(child.pid) ? child.pid : null;
      if (!pid) {
        try {
          child.kill();
        } catch (_) {
          // The process may already have exited.
        }
        return;
      }
      killTree(pid).catch(() => {
        try {
          child.kill('SIGKILL');
        } catch (_) {
          // Best effort after the process group was unavailable.
        }
      });
    },
    async killByName(name) {
      const target = validateProcessName(name);
      if (!target) {
        return { ok: false, error: 'Invalid process name' };
      }
      if (isPosixProtected(target)) {
        return { ok: false, error: `Refusing to terminate protected process: ${target}` };
      }
      const normalized = normalizeProcessName(target);
      const matches = (await this.list()).filter(process => normalizeProcessName(process.name) === normalized);
      for (const process of matches) {
        await terminate(process.pid);
      }
      return { ok: true, killed: matches };
    },
    isProtected(name) {
      return isPosixProtected(name);
    },
  });
}

module.exports = {
  MAX_PROCESS_LIST_BYTES,
  POSIX_PROTECTED_PROCESSES,
  POSIX_TERMINATION_GRACE_MS,
  TASKLIST_TIMEOUT_MS,
  TASKKILL_TIMEOUT_MS,
  WINDOWS_PROTECTED_PROCESSES,
  createPosixProcesses,
  createWindowsProcesses,
  normalizeProcessName,
  parsePosixPs,
  parseTasklistCsv,
  validateProcessName,
};
