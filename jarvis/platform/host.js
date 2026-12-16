'use strict';

const { spawn: defaultSpawn } = require('node:child_process');

const { createAppLauncher } = require('./apps');
const { createPathResolver } = require('./binaries');
const { PLATFORM_IDS, UNKNOWN_PLATFORM_ID } = require('./contract');
const { createPosixProcesses, createWindowsProcesses } = require('./processes');
const { createSecurityAudit } = require('./security-audit');
const { createShell } = require('./shell');

/**
 * Resolve the host platform for local-only callers such as the process skills.
 * This is the only place outside an adapter that reads `process.platform`.
 */
function detectHostPlatformId(processHandle = process) {
  const value = processHandle && typeof processHandle.platform === 'string'
    ? processHandle.platform
    : '';
  return PLATFORM_IDS.includes(value) ? value : UNKNOWN_PLATFORM_ID;
}

function shellMetadata(platformId) {
  if (platformId === 'win32') return { kind: 'powershell', executable: 'powershell.exe' };
  if (platformId === 'darwin') return { kind: 'zsh', executable: 'zsh' };
  if (platformId === 'linux') return { kind: 'bash', executable: 'bash' };
  return { kind: 'sh', executable: 'sh' };
}

/**
 * Build the process, shell, and app surfaces without an Electron app handle.
 * Used by controllers that were constructed without a platform adapter and by
 * standalone process skills.
 */
function createHostRuntime({
  platformId = detectHostPlatformId(),
  spawn = defaultSpawn,
  kill = process.kill,
  wait = ms => new Promise(resolve => setTimeout(resolve, ms)),
  openPath = null,
  env = process.env,
} = {}) {
  if (!PLATFORM_IDS.includes(platformId)) {
    const reason = `Process control is unsupported on platform: ${platformId}`;
    const refuse = async () => {
      throw new Error(reason);
    };
    return Object.freeze({
      id: platformId,
      processes: Object.freeze({
        list: refuse,
        killTree: refuse,
        terminate: refuse,
        killByName: refuse,
        terminateChild: () => false,
        isProtected: () => true,
      }),
      shell: Object.freeze({
        kind: 'sh',
        executable: '',
        run: refuse,
        launch() {
          throw new Error(reason);
        },
      }),
      apps: Object.freeze({
        isAllowed: () => false,
        async open() {
          return { ok: false, error: reason };
        },
        async openUrl() {
          return { ok: false, error: reason };
        },
      }),
      audit: Object.freeze({
        async signedProcesses() {
          return { ok: false, error: reason };
        },
      }),
    });
  }

  const windows = platformId === 'win32';
  const processes = windows
    ? createWindowsProcesses({ spawn })
    : createPosixProcesses({ spawn, kill, wait });
  const metadata = shellMetadata(platformId);
  const shell = createShell({
    kind: metadata.kind,
    executable: metadata.executable,
    spawn,
    platformId,
    terminate: processes.terminateChild,
  });
  const apps = createAppLauncher({ platformId, spawn, openPath });
  const audit = createSecurityAudit({ platformId, spawn, env });
  const binaries = createPathResolver({ platformId, env });
  return Object.freeze({
    id: platformId,
    processes,
    shell,
    apps,
    audit,
    binaries,
  });
}

module.exports = {
  createHostRuntime,
  detectHostPlatformId,
  shellMetadata,
};
