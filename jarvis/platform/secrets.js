'use strict';

/**
 * Cross-platform Electron `safeStorage` backend policy.
 *
 * `safeStorage.getSelectedStorageBackend()` is Linux-only in Electron and may
 * be absent or return `'unknown'` on Windows and macOS. On Linux, `'unknown'`
 * means no supported OS keyring was detected, so we fail closed there.
 * `'basic_text'` is rejected on every platform.
 */

const OS_BACKENDS = Object.freeze({
  win32: Object.freeze(['dpapi']),
  darwin: Object.freeze(['keychain']),
  linux: Object.freeze(['gnome_libsecret', 'kwallet', 'kwallet5', 'kwallet6']),
});

const REJECTED_BACKENDS = Object.freeze(['basic_text']);

const BACKEND_LABELS = Object.freeze({
  dpapi: 'Windows DPAPI',
  keychain: 'macOS Keychain',
  gnome_libsecret: 'Linux Secret Service (libsecret)',
  kwallet: 'KDE KWallet',
  kwallet5: 'KDE KWallet 5',
  kwallet6: 'KDE KWallet 6',
  basic_text: 'basic_text (plaintext fallback)',
  unavailable: 'Unavailable',
  unknown: 'Unknown',
});

function inspectSafeStorage({ safeStorage, platformId = process.platform } = {}) {
  if (!safeStorage || typeof safeStorage.isEncryptionAvailable !== 'function') {
    return {
      ok: false,
      backend: 'unavailable',
      label: BACKEND_LABELS.unavailable,
      reason: 'OS-backed encryption is unavailable',
    };
  }

  const hasBackendFn = typeof safeStorage.getSelectedStorageBackend === 'function';
  let backend = 'unknown';
  if (hasBackendFn) {
    try {
      const raw = safeStorage.getSelectedStorageBackend();
      backend = String(raw || '').trim() || 'unknown';
    } catch {
      return {
        ok: false,
        backend: 'unknown',
        label: BACKEND_LABELS.unknown,
        reason: 'OS-backed encryption backend check failed',
      };
    }
  }

  if (REJECTED_BACKENDS.includes(backend.toLowerCase())) {
    return {
      ok: false,
      backend: 'basic_text',
      label: BACKEND_LABELS.basic_text,
      reason: 'OS-backed encryption is unavailable (basic_text backend is rejected)',
    };
  }

  let available = false;
  try {
    available = safeStorage.isEncryptionAvailable() === true;
  } catch (error) {
    return {
      ok: false,
      backend: hasBackendFn ? backend : 'unavailable',
      label: BACKEND_LABELS[backend] || backend,
      reason: error && error.message ? error.message : 'OS-backed encryption check failed',
    };
  }

  if (!available) {
    const hint = platformId === 'linux'
      ? ' (install or unlock GNOME Keyring libsecret or KDE KWallet)'
      : '';
    return {
      ok: false,
      backend: hasBackendFn ? backend : 'unavailable',
      label: BACKEND_LABELS[hasBackendFn ? backend : 'unavailable'] || backend,
      reason: `OS-backed encryption is unavailable${hint}`,
    };
  }

  const allowed = OS_BACKENDS[platformId];
  if (!allowed) {
    return {
      ok: false,
      backend,
      label: BACKEND_LABELS[backend] || backend,
      reason: `OS-backed encryption is unavailable on unsupported platform "${platformId}"`,
    };
  }

  if (platformId === 'linux' && (!hasBackendFn || !allowed.includes(backend))) {
    return {
      ok: false,
      backend,
      label: BACKEND_LABELS[backend] || backend,
      reason: `OS-backed encryption is unavailable on linux (unsupported backend "${backend}"; requires ${allowed.join(', ')})`,
    };
  }
  if (hasBackendFn && platformId !== 'linux' && !allowed.includes(backend) && backend !== 'unknown') {
    return {
      ok: false,
      backend,
      label: BACKEND_LABELS[backend] || backend,
      reason: `OS-backed encryption is unavailable on ${platformId} (unsupported backend "${backend}")`,
    };
  }

  const label = backend === 'unknown'
    ? (platformId === 'win32' ? BACKEND_LABELS.dpapi
      : platformId === 'darwin' ? BACKEND_LABELS.keychain
        : BACKEND_LABELS.unknown)
    : (BACKEND_LABELS[backend] || backend);

  return {
    ok: true,
    backend,
    label,
    reason: null,
  };
}

module.exports = {
  BACKEND_LABELS,
  OS_BACKENDS,
  REJECTED_BACKENDS,
  inspectSafeStorage,
};
