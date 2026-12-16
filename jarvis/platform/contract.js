'use strict';

/**
 * Platform adapter contract.
 *
 * Every OS-specific path, executable name, shell choice, and process command
 * lives under `jarvis/platform/`. Business code asks the adapter for a
 * capability instead of branching on `process.platform`.
 *
 * A supported adapter must implement every member below. An unsupported
 * adapter implements the same surface but fails closed: capabilities are
 * false, writes are refused, and every operation returns a reason.
 */

/** @typedef {'win32' | 'darwin' | 'linux'} PlatformId */
/** @typedef {'unknown'} UnknownPlatformId */
/** @typedef {'powershell' | 'zsh' | 'bash' | 'sh'} ShellKind */

const PLATFORM_CONTRACT_VERSION = 2;

const PLATFORM_IDS = Object.freeze(['win32', 'darwin', 'linux']);
const UNKNOWN_PLATFORM_ID = 'unknown';
const SHELL_KINDS = Object.freeze(['powershell', 'zsh', 'bash', 'sh']);
const PLATFORM_INFO_ARG_PREFIX = '--jarvis-platform-info=';

function toPlatformInfo(adapter) {
  const id = adapter && typeof adapter.id === 'string' && PLATFORM_IDS.includes(adapter.id)
    ? adapter.id
    : UNKNOWN_PLATFORM_ID;
  const supported = Boolean(adapter && adapter.supported === true);
  const capabilities = adapter && adapter.capabilities
    ? createCapabilities(adapter.capabilities)
    : createCapabilities({});
  const shellKind = adapter && adapter.shell && typeof adapter.shell.kind === 'string'
    ? adapter.shell.kind
    : 'sh';
  const shellLabels = { powershell: 'PowerShell', zsh: 'Zsh', bash: 'Bash', sh: 'Shell' };
  const scriptLanguages = shellKind === 'powershell'
    ? ['powershell', 'python', 'bash']
    : (shellKind === 'zsh' ? ['zsh', 'bash', 'python'] : ['bash', 'python']);
  return Object.freeze({
    id,
    supported,
    capabilities,
    defaultShell: shellKind,
    defaultShellLabel: shellLabels[shellKind] || 'Shell',
    scriptLanguages: Object.freeze(scriptLanguages),
  });
}

const CAPABILITY_NAMES = Object.freeze([
  'tray',
  'globalShortcut',
  'autostart',
  'secureStorage',
  'processControl',
  'shell',
  'voice',
  'faceUnlock',
]);

const PATH_NAMES = Object.freeze([
  'userData',
  'cache',
  'logs',
  'temp',
  'home',
  'downloads',
  'documents',
]);

/**
 * Build a complete capability object. Every known capability defaults to
 * false so a new adapter cannot accidentally advertise a feature it has not
 * implemented.
 *
 * @param {Partial<Record<string, boolean>>} [enabled]
 * @returns {Readonly<Record<string, boolean>>}
 */
function createCapabilities(enabled = {}) {
  const source = enabled && typeof enabled === 'object' ? enabled : {};
  const capabilities = {};
  for (const name of CAPABILITY_NAMES) {
    capabilities[name] = source[name] === true;
  }
  return Object.freeze(capabilities);
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0;
}

/**
 * Validate an adapter against the contract. Returns human-readable errors;
 * an empty array means the adapter is complete.
 *
 * @param {Object} adapter
 * @returns {string[]}
 */
function validatePlatformAdapter(adapter) {
  const errors = [];

  if (!adapter || typeof adapter !== 'object' || Array.isArray(adapter)) {
    return ['adapter must be an object'];
  }

  const supported = adapter.supported === true;
  const id = adapter.id;
  if (
    id !== UNKNOWN_PLATFORM_ID
    && !PLATFORM_IDS.includes(id)
  ) {
    errors.push(`id must be one of ${PLATFORM_IDS.join(', ')}, or "${UNKNOWN_PLATFORM_ID}"`);
  }
  if (typeof adapter.supported !== 'boolean') {
    errors.push('supported must be a boolean');
  }
  if (typeof adapter.reason !== 'string') {
    errors.push('reason must be a string');
  }
  if (supported && typeof adapter.reason === 'string' && adapter.reason.length > 0) {
    errors.push('reason must be empty when supported is true');
  }
  if (!supported && !isNonEmptyString(adapter.reason)) {
    errors.push('reason must explain why an unsupported adapter is unavailable');
  }

  if (!adapter.capabilities || typeof adapter.capabilities !== 'object') {
    errors.push('capabilities must be an object');
  } else {
    for (const name of CAPABILITY_NAMES) {
      if (typeof adapter.capabilities[name] !== 'boolean') {
        errors.push(`capabilities.${name} must be a boolean`);
      }
    }
  }

  if (!adapter.paths || typeof adapter.paths !== 'object') {
    errors.push('paths must be an object');
  } else {
    for (const name of PATH_NAMES) {
      const value = adapter.paths[name];
      if (typeof value !== 'string') {
        errors.push(`paths.${name} must be a string`);
      } else if (supported && value.length === 0) {
        errors.push(`paths.${name} must not be empty on a supported platform`);
      }
    }
  }

  if (!adapter.shell || typeof adapter.shell !== 'object') {
    errors.push('shell must be an object');
  } else {
    if (!SHELL_KINDS.includes(adapter.shell.kind)) {
      errors.push(`shell.kind must be one of ${SHELL_KINDS.join(', ')}`);
    }
    if (typeof adapter.shell.executable !== 'string') {
      errors.push('shell.executable must be a string');
    } else if (supported && adapter.shell.executable.length === 0) {
      errors.push('shell.executable must not be empty on a supported platform');
    }
    if (typeof adapter.shell.run !== 'function') {
      errors.push('shell.run must be a function');
    }
    if (typeof adapter.shell.launch !== 'function') {
      errors.push('shell.launch must be a function');
    }
  }

  if (!adapter.processes || typeof adapter.processes !== 'object') {
    errors.push('processes must be an object');
  } else {
    if (typeof adapter.processes.list !== 'function') errors.push('processes.list must be a function');
    if (typeof adapter.processes.killTree !== 'function') errors.push('processes.killTree must be a function');
    if (typeof adapter.processes.terminate !== 'function') errors.push('processes.terminate must be a function');
    if (typeof adapter.processes.killByName !== 'function') errors.push('processes.killByName must be a function');
    if (typeof adapter.processes.terminateChild !== 'function') errors.push('processes.terminateChild must be a function');
    if (typeof adapter.processes.isProtected !== 'function') errors.push('processes.isProtected must be a function');
  }

  if (!adapter.apps || typeof adapter.apps !== 'object') {
    errors.push('apps must be an object');
  } else {
    if (typeof adapter.apps.isAllowed !== 'function') errors.push('apps.isAllowed must be a function');
    if (typeof adapter.apps.open !== 'function') errors.push('apps.open must be a function');
    if (typeof adapter.apps.openUrl !== 'function') errors.push('apps.openUrl must be a function');
  }

  if (!adapter.autostart || typeof adapter.autostart !== 'object') {
    errors.push('autostart must be an object');
  } else {
    if (typeof adapter.autostart.set !== 'function') errors.push('autostart.set must be a function');
    if (typeof adapter.autostart.get !== 'function') errors.push('autostart.get must be a function');
  }

  if (!adapter.binaries || typeof adapter.binaries !== 'object') {
    errors.push('binaries must be an object');
  } else {
    if (typeof adapter.binaries.resolve !== 'function') errors.push('binaries.resolve must be a function');
    if (typeof adapter.binaries.verify !== 'function') errors.push('binaries.verify must be a function');
  }

  if (!adapter.secrets || typeof adapter.secrets !== 'object') {
    errors.push('secrets must be an object');
  } else {
    if (typeof adapter.secrets.available !== 'function') errors.push('secrets.available must be a function');
    if (typeof adapter.secrets.backend !== 'function') errors.push('secrets.backend must be a function');
    if (typeof adapter.secrets.encrypt !== 'function') errors.push('secrets.encrypt must be a function');
    if (typeof adapter.secrets.decrypt !== 'function') errors.push('secrets.decrypt must be a function');
  }

  if (!adapter.desktop || typeof adapter.desktop !== 'object') {
    errors.push('desktop must be an object');
  } else {
    if (typeof adapter.desktop.setAppId !== 'function') errors.push('desktop.setAppId must be a function');
    if (typeof adapter.desktop.openPath !== 'function') errors.push('desktop.openPath must be a function');
    if (typeof adapter.desktop.reveal !== 'function') errors.push('desktop.reveal must be a function');
    if (typeof adapter.desktop.notify !== 'function') errors.push('desktop.notify must be a function');
  }

  return errors;
}

/**
 * Throw when an adapter does not implement the full contract.
 *
 * @template T
 * @param {T} adapter
 * @returns {T}
 */
function assertPlatformAdapter(adapter) {
  const errors = validatePlatformAdapter(adapter);
  if (errors.length > 0) {
    throw new TypeError(`Invalid platform adapter: ${errors.join('; ')}`);
  }
  return adapter;
}

module.exports = {
  CAPABILITY_NAMES,
  PATH_NAMES,
  PLATFORM_CONTRACT_VERSION,
  PLATFORM_IDS,
  PLATFORM_INFO_ARG_PREFIX,
  SHELL_KINDS,
  UNKNOWN_PLATFORM_ID,
  assertPlatformAdapter,
  createCapabilities,
  toPlatformInfo,
  validatePlatformAdapter,
};
