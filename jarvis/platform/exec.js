'use strict';

const DEFAULT_COMMAND_TIMEOUT_MS = 30000;
const MAX_COMMAND_TIMEOUT_MS = 120000;
const MAX_COMMAND_OUTPUT_BYTES = 512 * 1024;

function errorMessage(error) {
  const message = error instanceof Error ? error.message : String(error);
  return message.slice(0, 300);
}

function normalizeTimeout(value) {
  if (value === undefined || value === null) return DEFAULT_COMMAND_TIMEOUT_MS;
  const numeric = Number(value);
  if (!Number.isInteger(numeric) || numeric <= 0) {
    throw new TypeError('timeoutMs must be a positive integer');
  }
  return Math.min(numeric, MAX_COMMAND_TIMEOUT_MS);
}

function normalizeMaxOutput(value) {
  if (value === undefined || value === null) return MAX_COMMAND_OUTPUT_BYTES;
  const numeric = Number(value);
  if (!Number.isInteger(numeric) || numeric <= 0) {
    throw new TypeError('maxOutputBytes must be a positive integer');
  }
  return Math.min(numeric, MAX_COMMAND_OUTPUT_BYTES);
}

function validateInvocation(file, args, options) {
  if (typeof file !== 'string' || file.length === 0) {
    throw new TypeError('shell requires an executable');
  }
  if (!Array.isArray(args) || args.some(arg => typeof arg !== 'string')) {
    throw new TypeError('shell requires an array of string arguments');
  }
  if (options !== null && options !== undefined && (typeof options !== 'object' || Array.isArray(options))) {
    throw new TypeError('shell options must be an object');
  }
}

/**
 * Spawn an executable without a shell and collect bounded output.
 *
 * `terminate` is supplied by the process adapter so a timed-out or
 * over-producing command takes its child tree with it on every OS.
 */
function spawnCollect(spawn, file, args, {
  cwd,
  env,
  timeoutMs = DEFAULT_COMMAND_TIMEOUT_MS,
  maxOutputBytes = MAX_COMMAND_OUTPUT_BYTES,
  detached = false,
  terminate = null,
} = {}) {
  return new Promise(resolve => {
    let child;
    try {
      child = spawn(file, args, {
        cwd,
        env,
        shell: false,
        windowsHide: true,
        detached,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      resolve({
        ok: false,
        stdout: '',
        stderr: '',
        exitCode: 1,
        timedOut: false,
        outputLimitExceeded: false,
        error: errorMessage(error),
      });
      return;
    }

    const stdoutChunks = [];
    const stderrChunks = [];
    let collectedBytes = 0;
    let settled = false;
    let timedOut = false;
    let outputLimitExceeded = false;
    let timer = null;
    let forceTimer = null;

    const buildResult = (code) => {
      const ok = !timedOut && !outputLimitExceeded && code === 0;
      let error = null;
      if (timedOut) error = `Command timed out after ${timeoutMs} ms`;
      else if (outputLimitExceeded) error = `Command output exceeded ${maxOutputBytes} bytes and was terminated`;
      else if (code !== 0) error = `Process exited with code ${code}`;
      return {
        ok,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        exitCode: Number.isInteger(code) ? code : 1,
        timedOut,
        outputLimitExceeded,
        error,
      };
    };

    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (forceTimer) clearTimeout(forceTimer);
      resolve(result);
    };

    const stop = () => {
      try {
        if (typeof terminate === 'function') terminate(child);
        else if (child && typeof child.kill === 'function') child.kill();
      } catch (_) {
        // Best effort: the process may already have exited.
      }
      if (!forceTimer) {
        forceTimer = setTimeout(() => finish(buildResult(1)), 2000);
        if (typeof forceTimer.unref === 'function') forceTimer.unref();
      }
    };

    const append = (chunks, chunk) => {
      if (settled || timedOut || outputLimitExceeded) return;
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      const remaining = maxOutputBytes - collectedBytes;
      if (remaining <= 0) {
        outputLimitExceeded = true;
        stop();
        return;
      }
      if (buffer.length > remaining) {
        chunks.push(buffer.subarray(0, remaining));
        collectedBytes = maxOutputBytes;
        outputLimitExceeded = true;
        stop();
        return;
      }
      chunks.push(buffer);
      collectedBytes += buffer.length;
    };

    if (child.stdout && typeof child.stdout.on === 'function') {
      child.stdout.on('data', chunk => append(stdoutChunks, chunk));
      child.stdout.on('error', error => finish({
        ...buildResult(1),
        ok: false,
        error: errorMessage(error),
      }));
    }
    if (child.stderr && typeof child.stderr.on === 'function') {
      child.stderr.on('data', chunk => append(stderrChunks, chunk));
      child.stderr.on('error', error => finish({
        ...buildResult(1),
        ok: false,
        error: errorMessage(error),
      }));
    }
    if (typeof child.on !== 'function') {
      finish({
        ...buildResult(1),
        ok: false,
        error: 'spawned process does not expose an event emitter',
      });
      return;
    }

    child.on('error', error => finish({
      ...buildResult(1),
      ok: false,
      error: errorMessage(error),
    }));
    child.on('close', code => finish(buildResult(Number.isInteger(code) ? code : 1)));

    timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
  });
}

module.exports = {
  DEFAULT_COMMAND_TIMEOUT_MS,
  MAX_COMMAND_OUTPUT_BYTES,
  MAX_COMMAND_TIMEOUT_MS,
  errorMessage,
  normalizeMaxOutput,
  normalizeTimeout,
  spawnCollect,
  validateInvocation,
};
