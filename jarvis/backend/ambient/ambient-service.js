'use strict';

// Phase 5B — background presence.
//
// The ambient service owns the OS login-item registration and the power
// lifecycle hooks. It intentionally has no Electron import: main.js injects
// the app and powerMonitor handles, which keeps the logic testable with fakes.

const fs = require('fs');
const path = require('path');
const {
  AUTOSTART_ARG,
  HIDDEN_ARG,
  buildLoginItemSettings,
  createAutostartAdapter,
  shouldStartHidden,
} = require('../../platform/autostart');
const { detectHostPlatformId } = require('../../platform/host');

const RESUME_DEDUPE_MS = 1500;
const CONFIG_VERSION = 2;
const DEFAULT_START_HIDDEN = true;

function errorMessage(error) {
  const message = error instanceof Error ? error.message : String(error);
  return message.slice(0, 300);
}

class AmbientService {
  constructor({
    app,
    powerMonitor = null,
    scheduler = null,
    mainWindowProvider = () => null,
    configPath = null,
    audit = () => {},
    logger = console,
    platform = null,
    autostart = null,
    home = undefined,
    env = process.env,
    fsImpl = fs,
    argv = process.argv,
    now = Date.now,
    execPath = process.execPath,
  } = {}) {
    if (!app) throw new Error('AmbientService requires an app handle');

    const platformAdapter = platform && typeof platform === 'object' ? platform : null;
    const platformId = platformAdapter
      ? platformAdapter.id
      : (typeof platform === 'string' && platform ? platform : detectHostPlatformId());

    this.app = app;
    this.powerMonitor = powerMonitor;
    this.scheduler = scheduler;
    this.mainWindowProvider = typeof mainWindowProvider === 'function'
      ? mainWindowProvider
      : () => null;
    this.configPath = configPath || path.join(app.getPath('userData'), 'ambient-config.json');
    this.audit = typeof audit === 'function' ? audit : () => {};
    this.logger = logger || console;
    this.platform = platformId;
    this.autostart = autostart
      || (platformAdapter && platformAdapter.autostart && platformAdapter.autostart.supported === true
        ? platformAdapter.autostart
        : null)
      || createAutostartAdapter({
        app,
        platformId,
        execPath,
        home: typeof home === 'string'
          ? home
          : (platformAdapter && platformAdapter.paths && platformAdapter.paths.home),
        env,
        fsImpl,
      });
    this.argv = Array.isArray(argv) ? [...argv] : [];
    this.now = typeof now === 'function' ? now : Date.now;
    this.execPath = execPath;

    this.startHidden = DEFAULT_START_HIDDEN;
    this._configNeedsSave = false;
    this._initialized = false;
    this._disposed = false;
    this._lastSuspendAt = null;
    this._lastResumeAt = null;
    this._lastResumeHandledAt = 0;
    this._resumeInFlight = null;

    this._onSuspend = () => this.handleSuspend('suspend');
    this._onResume = () => this.handleResume('resume');
    this._onUnlock = () => this.handleResume('unlock-screen');
  }

  isSupported() {
    return Boolean(this.autostart && this.autostart.supported === true);
  }

  async init() {
    if (this._initialized) return this.getStatus();
    await this._loadConfig();
    if (this._configNeedsSave) {
      try {
        await this._saveConfig();
        this._configNeedsSave = false;
      } catch (error) {
        const message = errorMessage(error);
        this.audit('AMBIENT_CONFIG', `write_error=${message}`, 'WARN');
        (this.logger.warn || this.logger.log || (() => {}))(
          `[AMBIENT] Could not save background presence config: ${message}`
        );
      }
    }
    this._bindPowerMonitor();
    this._initialized = true;
    return this.getStatus();
  }

  setScheduler(scheduler) {
    this.scheduler = scheduler;
  }

  shouldStartHidden() {
    return shouldStartHidden({
      argv: this.argv,
      platform: this.platform,
      startHidden: this.startHidden,
      loginItemSettings: this._loginItemSettings(),
    });
  }

  getStatus() {
    const login = this._loginItemSettings();
    return {
      ok: true,
      supported: this.isSupported(),
      autoStartEnabled: login.openAtLogin === true,
      startHidden: this.startHidden === true,
      executableWillLaunchAtLogin: login.executableWillLaunchAtLogin === true,
      launchItemStatus: typeof login.status === 'string' ? login.status : null,
      schedulerRunning: Boolean(this.scheduler && this.scheduler.timer),
      trayResident: true,
      lastSuspendAt: this._lastSuspendAt,
      lastResumeAt: this._lastResumeAt,
      platform: this.platform,
    };
  }

  async setAutoStart({ enabled, startHidden } = {}) {
    if (typeof enabled !== 'boolean') {
      return { ok: false, error: 'enabled must be a boolean' };
    }
    if (startHidden !== undefined && typeof startHidden !== 'boolean') {
      return { ok: false, error: 'startHidden must be a boolean' };
    }
    if (!this.isSupported()) {
      const status = this.getStatus();
      const reason = (this.autostart && this.autostart.readStatus && this.autostart.readStatus().reason)
        || 'Auto-start is not supported on this platform.';
      return {
        ...status,
        ok: false,
        supported: false,
        error: reason,
      };
    }

    const nextHidden = startHidden === undefined ? this.startHidden : startHidden;
    try {
      const res = await this.autostart.set(enabled);
      if (!res || res.ok !== true) {
        const message = (res && res.reason) || 'Could not update auto-start';
        this.audit('AMBIENT_AUTOSTART', `enabled=${enabled} error=${message}`, 'ERROR');
        return { ...this.getStatus(), ok: false, error: message };
      }
      this.startHidden = nextHidden;
      await this._saveConfig();
      this.audit(
        'AMBIENT_AUTOSTART',
        `enabled=${enabled} startHidden=${nextHidden}`,
        'SUCCESS'
      );
      return { ok: true, ...this.getStatus() };
    } catch (error) {
      const message = errorMessage(error);
      this.audit('AMBIENT_AUTOSTART', `enabled=${enabled} error=${message}`, 'ERROR');
      (this.logger.error || this.logger.log || (() => {}))(`[AMBIENT] Could not update auto-start: ${message}`);
      return { ...this.getStatus(), ok: false, error: message };
    }
  }

  handleSuspend(source = 'suspend') {
    const now = this.now();
    this._lastSuspendAt = new Date(now).toISOString();
    this.audit('AMBIENT_SUSPEND', String(source).slice(0, 80), 'INFO');

    // Persist any pending scheduler mutation before the OS freezes the process,
    // then stop the timer. The resume hook restarts it and immediately ticks so
    // jobs that came due during sleep are not skipped until the next interval.
    if (this.scheduler) {
      try {
        const pendingSave = typeof this.scheduler.saveJobs === 'function'
          ? this.scheduler.saveJobs()
          : null;
        if (pendingSave && typeof pendingSave.catch === 'function') {
          pendingSave.catch(error => {
            (this.logger.warn || this.logger.log || (() => {}))(
              `[AMBIENT] Could not flush scheduler before suspend: ${errorMessage(error)}`
            );
          });
        }
      } catch (error) {
        (this.logger.warn || this.logger.log || (() => {}))(
          `[AMBIENT] Could not flush scheduler before suspend: ${errorMessage(error)}`
        );
      }
      try {
        if (typeof this.scheduler.shutdown === 'function') this.scheduler.shutdown();
      } catch (error) {
        (this.logger.warn || this.logger.log || (() => {}))(
          `[AMBIENT] Could not stop scheduler on suspend: ${errorMessage(error)}`
        );
      }
    }

    return { ok: true, at: this._lastSuspendAt };
  }

  handleResume(source = 'resume') {
    const now = this.now();
    if (this._lastResumeHandledAt && now - this._lastResumeHandledAt < RESUME_DEDUPE_MS) {
      return this._resumeInFlight || Promise.resolve({ ok: true, deduped: true, at: this._lastResumeAt });
    }

    this._lastResumeHandledAt = now;
    this._lastResumeAt = new Date(now).toISOString();
    this.audit('AMBIENT_RESUME', String(source).slice(0, 80), 'SUCCESS');

    const window = this.mainWindowProvider();
    const windowDestroyed = Boolean(
      window
      && typeof window.isDestroyed === 'function'
      && window.isDestroyed()
    );
    if (window && !windowDestroyed && window.webContents) {
      try {
        window.webContents.send('ambient-resumed', {
          at: this._lastResumeAt,
          source: String(source).slice(0, 80),
        });
      } catch (error) {
        (this.logger.warn || this.logger.log || (() => {}))(
          `[AMBIENT] Could not notify renderer after resume: ${errorMessage(error)}`
        );
      }
    }

    if (!this.scheduler) {
      return Promise.resolve({ ok: true, at: this._lastResumeAt });
    }

    try {
      if (typeof this.scheduler.startLoop === 'function') this.scheduler.startLoop();
    } catch (error) {
      (this.logger.warn || this.logger.log || (() => {}))(
        `[AMBIENT] Could not restart scheduler after resume: ${errorMessage(error)}`
      );
    }

    if (typeof this.scheduler.tick !== 'function') {
      return Promise.resolve({ ok: true, at: this._lastResumeAt });
    }

    this._resumeInFlight = Promise.resolve()
      .then(() => this.scheduler.tick())
      .then(() => ({ ok: true, at: this._lastResumeAt }))
      .catch(error => {
        const message = errorMessage(error);
        this.audit('AMBIENT_RESUME', `tick_error=${message}`, 'ERROR');
        (this.logger.error || this.logger.log || (() => {}))(
          `[AMBIENT] Scheduler tick failed after resume: ${message}`
        );
        return { ok: false, error: message, at: this._lastResumeAt };
      })
      .finally(() => {
        this._resumeInFlight = null;
      });

    return this._resumeInFlight;
  }

  dispose() {
    if (this._disposed) return;
    this._disposed = true;
    if (this.powerMonitor && typeof this.powerMonitor.removeListener === 'function') {
      try { this.powerMonitor.removeListener('suspend', this._onSuspend); } catch { /* best effort */ }
      try { this.powerMonitor.removeListener('resume', this._onResume); } catch { /* best effort */ }
      try { this.powerMonitor.removeListener('unlock-screen', this._onUnlock); } catch { /* best effort */ }
    }
  }

  _bindPowerMonitor() {
    if (!this.powerMonitor || typeof this.powerMonitor.on !== 'function') return;
    this.powerMonitor.on('suspend', this._onSuspend);
    this.powerMonitor.on('resume', this._onResume);
    this.powerMonitor.on('unlock-screen', this._onUnlock);
  }

  _loginItemSettings() {
    if (!this.isSupported() || !this.autostart) {
      return {};
    }
    try {
      if (typeof this.autostart.readStatus === 'function') {
        const status = this.autostart.readStatus();
        return (status && status.raw) || { openAtLogin: Boolean(status && status.enabled) };
      }
      return {};
    } catch (error) {
      (this.logger.warn || this.logger.log || (() => {}))(
        `[AMBIENT] Could not read login item settings: ${errorMessage(error)}`
      );
      return {};
    }
  }

  async _loadConfig() {
    let parsed;
    try {
      const raw = await fs.promises.readFile(this.configPath, 'utf8');
      parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
    } catch (error) {
      if (error && error.code === 'ENOENT') {
        this._configNeedsSave = true;
        return;
      }
      this.audit('AMBIENT_CONFIG', `read_error=${errorMessage(error)}`, 'WARN');
      (this.logger.warn || this.logger.log || (() => {}))(
        `[AMBIENT] Could not read background presence config: ${errorMessage(error)}`
      );
      return;
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      this.audit('AMBIENT_CONFIG', 'invalid_shape', 'WARN');
      return;
    }

    const version = Number.isInteger(parsed.version) ? parsed.version : 0;
    if (version >= CONFIG_VERSION) {
      if (typeof parsed.startHidden === 'boolean') {
        this.startHidden = parsed.startHidden;
      } else {
        this.startHidden = DEFAULT_START_HIDDEN;
        this._configNeedsSave = true;
      }
      return;
    }

    // Version 1 shipped with visible login launches as the default. Adopt the
    // tray-first default once; the Settings toggle can turn it back off.
    this.startHidden = DEFAULT_START_HIDDEN;
    this._configNeedsSave = true;
  }

  async _saveConfig() {
    const directory = path.dirname(this.configPath);
    await fs.promises.mkdir(directory, { recursive: true });
    const tempPath = `${this.configPath}.${process.pid}.${this.now()}.tmp`;
    const payload = JSON.stringify({
      version: CONFIG_VERSION,
      startHidden: this.startHidden === true,
    }, null, 2);
    await fs.promises.writeFile(tempPath, payload, { encoding: 'utf8', mode: 0o600 });
    try {
      await fs.promises.rename(tempPath, this.configPath);
    } catch (error) {
      if (!['EEXIST', 'EPERM', 'EACCES'].includes(error && error.code)) throw error;
      await fs.promises.rm(this.configPath, { force: true });
      await fs.promises.rename(tempPath, this.configPath);
    }
  }
}

module.exports = {
  AmbientService,
  AUTOSTART_ARG,
  DEFAULT_START_HIDDEN,
  HIDDEN_ARG,
  buildLoginItemSettings,
  shouldStartHidden,
};
