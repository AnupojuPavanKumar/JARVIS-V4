const path = require('path');
const fs = require('fs');
const http = require('http');
const os = require('os');
const { createHostRuntime } = require('../../platform/host');
const { createTranscriptionService } = require('../voice/transcription-service');
const { createWhisperSidecar } = require('../voice/whisper-sidecar');
const { WHISPER_ASSET_MANIFEST } = require('../voice/whisper-assets-manifest');

const OLLAMA_HOST = '127.0.0.1';
const OLLAMA_PORT = 11434;
const OLLAMA_ALLOWED = Object.freeze(['/api/generate', '/api/chat', '/api/tags', '/api/embeddings']);
const ALLOWED_OLLAMA_METHODS = new Set(['GET', 'POST', 'DELETE']);
const STREAM_REQ_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_WEB_SEARCH_BYTES = 2 * 1024 * 1024;
const MAX_OLLAMA_FETCH_BYTES = 8 * 1024 * 1024;
const MAX_PIPER_TEXT_CHARS = 8000;

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function safeSend(sender, channel, payload) {
  if (!sender || typeof sender.send !== 'function') return false;
  if (typeof sender.isDestroyed === 'function' && sender.isDestroyed()) return false;
  try {
    sender.send(channel, payload);
    return true;
  } catch (_) {
    return false;
  }
}

async function readBoundedText(response, maxBytes) {
  if (!response.body || typeof response.body.getReader !== 'function') {
    const text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new Error(`Response exceeded ${maxBytes} bytes`);
    }
    return text;
  }
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        try { await reader.cancel(); } catch (_) {}
        throw new Error(`Response exceeded ${maxBytes} bytes`);
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    try { reader.releaseLock(); } catch (_) {}
  }
  return Buffer.concat(chunks).toString('utf8');
}

function startOllama({ platform, app, testMode = false, env = process.env, logger = console } = {}) {
  const write = (level, text) => {
    if (logger && typeof logger[level] === 'function') logger[level](text);
  };
  if (testMode || (env && env.JARVIS_OLLAMA_AUTOSTART === '0')) {
    return { started: false, reason: 'disabled' };
  }
  if (!platform || !platform.binaries || typeof platform.binaries.resolve !== 'function') {
    return { started: false, reason: 'platform binary resolver unavailable' };
  }
  const executable = platform.binaries.resolve('ollama');
  if (!executable) {
    const reason = 'Ollama was not found on PATH; local models stay offline until it is started.';
    write('log', `[OLLAMA] ${reason}`);
    return { started: false, reason };
  }
  if (!platform.shell || typeof platform.shell.launch !== 'function') {
    const reason = 'platform shell launch is unavailable';
    write('error', `[OLLAMA] ${reason}`);
    return { started: false, reason };
  }

  try {
    const child = platform.shell.launch(executable, ['serve'], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (child && typeof child.on === 'function') {
      child.on('error', error => write('error', `[OLLAMA] ${error.message}`));
      if (child.stdout && typeof child.stdout.on === 'function') {
        child.stdout.on('data', data => write('log', `[OLLAMA] ${String(data).trim()}`));
      }
      if (child.stderr && typeof child.stderr.on === 'function') {
        child.stderr.on('data', data => write('error', `[OLLAMA] ${String(data).trim()}`));
      }
    }
    if (
      app
      && typeof app.once === 'function'
      && platform.processes
      && typeof platform.processes.terminateChild === 'function'
    ) {
      app.once('before-quit', () => platform.processes.terminateChild(child));
    }
    write('log', '[OLLAMA] Started ollama serve');
    return { started: true, executable, child };
  } catch (error) {
    const reason = error && error.message ? error.message : 'ollama serve could not start';
    write('error', `[OLLAMA] ${reason}`);
    return { started: false, reason };
  }
}

module.exports = function registerAIController({
  ipcMain,
  app,
  paths = null,
  platform = null,
  mainWindowProvider,
  secAudit,
  secCheckRate,
  voicePolicy,
  httpClient = http,
  fetchImpl = fetch,
  enableTelemetry = true,
}) {
  const runtime = platform
    && platform.binaries && typeof platform.binaries.resolve === 'function'
    && platform.shell && typeof platform.shell.launch === 'function'
    ? platform
    : createHostRuntime();
  const userDataPath = paths && typeof paths.userData === 'string' && paths.userData
    ? paths.userData
    : app.getPath('userData');
  const tempPath = paths && typeof paths.temp === 'string' && paths.temp
    ? paths.temp
    : app.getPath('temp');
  const audit = typeof secAudit === 'function' ? secAudit : () => {};
  const checkRate = typeof secCheckRate === 'function' ? secCheckRate : () => true;
  
  // ─── Web Search / DuckDuckGo ────────────────────────────────────────────────────
  ipcMain.handle('web-search', async (_, query) => {
    if (typeof query !== 'string' || !query.trim()) {
      return { ok: false, error: 'Search query must be a non-empty string' };
    }
    if (!checkRate('webSearch', 10)) return { ok: false, error: 'Rate limit' };
    const q = query.trim().slice(0, 512);
    audit('WEB_SEARCH', q, 'ALLOWED');
    try {
      const res = await fetchImpl('https://lite.duckduckgo.com/lite/', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'q=' + encodeURIComponent(q),
        signal: AbortSignal.timeout(15000),
      });
      
      if (!res.ok) {
        throw new Error(`Search failed with status: ${res.status}`);
      }
      
      const html = await readBoundedText(res, MAX_WEB_SEARCH_BYTES);
      const results = [];
      const linkRegex = /<a rel="nofollow" href="([^"]+)" class='result-link'>([^<]+)<\/a>/g;
      const snippetRegex = /<td class='result-snippet'>\s*(.*?)\s*<\/td>/gs;

      let linkMatch;
      while ((linkMatch = linkRegex.exec(html)) !== null && results.length < 5) {
        const url = linkMatch[1];
        const title = linkMatch[2];
        const snippetMatch = snippetRegex.exec(html);
        const snippet = snippetMatch ? snippetMatch[1].replace(/<\/?[^>]+(>|$)/g, "").trim() : "";
        
        // Decode HTML entities (basic)
        const cleanSnippet = snippet.replace(/&quot;/g, '"').replace(/&#x27;/g, "'").replace(/&amp;/g, '&');
        const cleanTitle = title.replace(/&quot;/g, '"').replace(/&#x27;/g, "'").replace(/&amp;/g, '&');
        
        results.push({ url, title: cleanTitle, snippet: cleanSnippet });
      }
      
      return { ok: true, results: results, query: q, fetchedAt: new Date().toISOString() };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  });

  // ─── Ollama Start / Fetch / Stream ──────────────────────────────
  const activeOllamaStreams = new Map();

  // OLLAMA AUTO-START LOGIC
  // Boot smoke tests exercise the real app composition with an isolated
  // userData directory; they must not start GPU/transcription services.
  const testMode = process.env.JARVIS_TEST_MODE === '1';
  startOllama({ platform: runtime, app, testMode });

  ipcMain.handle('ollama-fetch', async (_, payload) => {
    if (!checkRate('ollamaFetch', 60)) return { ok: false, error: 'Rate limit' };
    if (!isPlainObject(payload)) return { ok: false, error: 'Invalid request payload' };
    const reqPath = payload.path;
    if (typeof reqPath !== 'string' || !OLLAMA_ALLOWED.includes(reqPath)) {
      return { ok: false, error: 'Forbidden path' };
    }
    const method = payload.method == null ? 'GET' : String(payload.method).trim().toUpperCase();
    if (!ALLOWED_OLLAMA_METHODS.has(method)) {
      return { ok: false, error: 'Unsupported HTTP method' };
    }

    let serializedBody = null;
    if (payload.body !== undefined && payload.body !== null) {
      serializedBody = typeof payload.body === 'string' ? payload.body : JSON.stringify(payload.body);
    }

    return new Promise((resolve) => {
      let settled = false;
      const done = (result) => {
        if (settled) return;
        settled = true;
        resolve(result);
      };

      let req;
      try {
        const options = {
          hostname: OLLAMA_HOST, port: OLLAMA_PORT, path: reqPath,
          method, headers: { 'Content-Type': 'application/json' },
          timeout: 15000
        };

        req = httpClient.request(options, (res) => {
          const chunks = [];
          let totalBytes = 0;
          res.on('data', chunk => {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            totalBytes += buf.length;
            if (totalBytes > MAX_OLLAMA_FETCH_BYTES) {
              req.destroy();
              done({ ok: false, error: 'Response exceeded maximum size' });
              return;
            }
            chunks.push(buf);
          });
          res.on('error', e => done({ ok: false, error: e.message }));
          res.on('end', () => {
            done({
              ok: res.statusCode >= 200 && res.statusCode < 300,
              status: res.statusCode,
              body: Buffer.concat(chunks).toString('utf8'),
            });
          });
        });

        req.on('error', e => done({ ok: false, error: e.message }));
        req.on('timeout', () => { req.destroy(); done({ ok: false, error: 'Timeout' }); });
        if (serializedBody) req.write(serializedBody);
        req.end();
      } catch (e) {
        if (req && typeof req.destroy === 'function') {
          try { req.destroy(); } catch (_) {}
        }
        done({ ok: false, error: e.message });
      }
    });
  });

  // Sender, frame, URL, and unlocked session checks are enforced globally by
  // ipcGuard before this listener runs.
  ipcMain.on('ollama-stream-start', (event, payload) => {
    const reqId = isPlainObject(payload) && typeof payload.reqId === 'string' ? payload.reqId : '';
    if (!STREAM_REQ_ID_RE.test(reqId)) {
      audit('IPC_BLOCK', 'ollama-stream-start invalid reqId', 'BLOCKED');
      return;
    }
    if (!checkRate('ollamaFetch', 60)) {
      safeSend(event.sender, 'ollama-stream-error', { reqId, error: 'Rate limit' });
      return;
    }
    const reqPath = payload.path;
    if (typeof reqPath !== 'string' || !OLLAMA_ALLOWED.includes(reqPath)) {
      safeSend(event.sender, 'ollama-stream-error', { reqId, error: 'Forbidden path' });
      return;
    }
    const method = payload.method == null ? 'POST' : String(payload.method).trim().toUpperCase();
    if (!ALLOWED_OLLAMA_METHODS.has(method)) {
      safeSend(event.sender, 'ollama-stream-error', { reqId, error: 'Unsupported HTTP method' });
      return;
    }

    const existing = activeOllamaStreams.get(reqId);
    if (existing) {
      activeOllamaStreams.delete(reqId);
      try { existing.destroy(); } catch (_) {}
    }

    let req;
    try {
      let serializedBody = null;
      if (payload.body !== undefined && payload.body !== null) {
        serializedBody = typeof payload.body === 'string' ? payload.body : JSON.stringify(payload.body);
      }

      const options = {
        hostname: OLLAMA_HOST, port: OLLAMA_PORT, path: reqPath,
        method, headers: { 'Content-Type': 'application/json' },
        timeout: 90000
      };

      req = httpClient.request(options, (res) => {
        if (res.statusCode < 200 || res.statusCode >= 300) {
          if (typeof res.resume === 'function') res.resume();
          activeOllamaStreams.delete(reqId);
          safeSend(event.sender, 'ollama-stream-error', { reqId, error: `Ollama ${res.statusCode}` });
          return;
        }
        res.on('data', chunk => {
          if (!safeSend(event.sender, 'ollama-stream-chunk', { reqId, chunk: chunk.toString('utf8') })) {
            activeOllamaStreams.delete(reqId);
            try { req.destroy(); } catch (_) {}
          }
        });
        res.on('error', e => {
          activeOllamaStreams.delete(reqId);
          safeSend(event.sender, 'ollama-stream-error', { reqId, error: e.message });
        });
        res.on('end', () => {
          activeOllamaStreams.delete(reqId);
          safeSend(event.sender, 'ollama-stream-end', { reqId });
        });
      });

      req.on('error', e => {
        activeOllamaStreams.delete(reqId);
        safeSend(event.sender, 'ollama-stream-error', { reqId, error: e.message });
      });
      req.on('timeout', () => {
        activeOllamaStreams.delete(reqId);
        try { req.destroy(); } catch (_) {}
        safeSend(event.sender, 'ollama-stream-error', { reqId, error: 'Timeout' });
      });

      activeOllamaStreams.set(reqId, req);
      if (serializedBody) req.write(serializedBody);
      req.end();
    } catch (e) {
      activeOllamaStreams.delete(reqId);
      if (req && typeof req.destroy === 'function') {
        try { req.destroy(); } catch (_) {}
      }
      safeSend(event.sender, 'ollama-stream-error', { reqId, error: e.message });
    }
  });

  ipcMain.on('ollama-stream-abort', (_event, payload) => {
    const reqId = isPlainObject(payload) && typeof payload.reqId === 'string' ? payload.reqId : '';
    if (!STREAM_REQ_ID_RE.test(reqId)) {
      audit('IPC_BLOCK', 'ollama-stream-abort', 'Forged or unknown reqId');
      return;
    }
    const req = activeOllamaStreams.get(reqId);
    if (!req) {
      audit('IPC_BLOCK', 'ollama-stream-abort', 'Forged or unknown reqId');
      return;
    }
    activeOllamaStreams.delete(reqId);
    try { req.destroy(); } catch (_) {}
  });

  // ═══════════════════════════════════════════════════════════════
  // PIPER TTS ENGINE
  // ═══════════════════════════════════════════════════════════════
  let piperProcess = null;
  let piperCallbacks = {};
  let __piperSeq = 0;
  
  function initPiperProcess() {
    if (piperProcess) return piperProcess;
    const piperExe = runtime.binaries && typeof runtime.binaries.resolve === 'function'
      ? runtime.binaries.resolve('piper')
      : null;
    if (!piperExe) return null;
    const piperRoot = path.dirname(piperExe);
    const jarvisModelPath = path.join(piperRoot, 'models', 'jarvis.onnx');
    const defaultModelPath = path.join(piperRoot, 'models', 'en_GB-alan-medium.onnx');
    const model = fs.existsSync(jarvisModelPath) ? jarvisModelPath : defaultModelPath;
    if (!fs.existsSync(model)) return null;
  
    piperProcess = runtime.shell.launch(piperExe, [
      '--model', model,
      '--json-input',
      '--noise_scale', '0.333',
      '--noise_w', '0.333'
    ], { stdio: ['pipe', 'pipe', 'pipe'] });
  
    let buffer = '';
    piperProcess.stdout.on('data', (data) => {
      buffer += data.toString();
      let lines = buffer.split('\n');
      buffer = lines.pop();
      for (let line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const entry = Object.values(piperCallbacks).find(cb => cb.tmpFile === trimmed);
        if (entry) {
          const seqKey = Object.keys(piperCallbacks).find(k => piperCallbacks[k] === entry);
          delete piperCallbacks[seqKey];
          try {
            if (fs.existsSync(entry.tmpFile)) {
              const wavBuffer = fs.readFileSync(entry.tmpFile);
              fs.unlinkSync(entry.tmpFile);
              entry.resolve({ ok: true, data: wavBuffer });
            } else {
              entry.resolve({ ok: false, error: 'WAV not found' });
            }
          } catch (e) { entry.resolve({ ok: false, error: e.message }); }
        }
      }
    });
  
    piperProcess.on('exit', () => {
      piperProcess = null;
      for (let key in piperCallbacks) {
        piperCallbacks[key].resolve({ ok: false, error: 'Piper process exited' });
      }
      piperCallbacks = {};
    });
    piperProcess.on('error', (error) => {
      piperProcess = null;
      for (let key in piperCallbacks) {
        piperCallbacks[key].resolve({ ok: false, error: error.message });
      }
      piperCallbacks = {};
    });
    return piperProcess;
  }
  
  ipcMain.handle('piper-tts', async (_, text) => {
    if (typeof text !== 'string') {
      return { ok: false, error: 'TTS text must be a string' };
    }
    const trimmed = text.trim();
    if (!trimmed) {
      return { ok: false, error: 'TTS text is empty' };
    }
    if (trimmed.length > MAX_PIPER_TEXT_CHARS) {
      return { ok: false, error: `TTS text exceeds ${MAX_PIPER_TEXT_CHARS} characters` };
    }
    if (!checkRate('piperTts', 30)) {
      return { ok: false, error: 'Rate limit' };
    }
    audit('PIPER_TTS', `${trimmed.length} chars`, 'ALLOWED');

    return new Promise((resolve) => {
      try {
        const p = initPiperProcess();
        if (!p) {
          return resolve({ ok: false, error: 'Piper binary or model not found' });
        }
        const seqId = String(++__piperSeq);
        const tmpFile = path.join(tempPath, `piper_${seqId}.wav`);
        
        const timeoutId = setTimeout(() => {
          if (piperCallbacks[seqId]) {
            delete piperCallbacks[seqId];
            try { if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile); } catch {}
            resolve({ ok: false, error: 'TTS request timed out' });
          }
        }, 30000);
  
        piperCallbacks[seqId] = { 
          tmpFile,
          resolve: (res) => {
            clearTimeout(timeoutId);
            resolve(res);
          }
        };
        
        p.stdin.write(JSON.stringify({ text: trimmed, output_file: tmpFile }) + '\n');
      } catch (e) {
        resolve({ ok: false, error: e.message });
      }
    });
  });

  // ═══════════════════════════════════════════════════════════════
  // NATIVE WHISPER SIDECAR
  // ═══════════════════════════════════════════════════════════════
  // The packaged app carries its own whisper.cpp executable and model under
  // bin/whisper. There is no Python dependency, no cloud fallback, and no
  // resident loopback server. One JARVIS-owned child runs per utterance.
  const whisperSidecar = createWhisperSidecar({
    appPath: app.getAppPath(),
    manifest: WHISPER_ASSET_MANIFEST,
    logger: console,
  });

  if (!testMode) {
    whisperSidecar.initialize().then(result => {
      if (result.ok) {
        console.log('[WHISPER] Bundled local transcription is ready.');
      }
    });
  }

  app.once('will-quit', () => whisperSidecar.dispose('app-quit'));

  const transcriptionService = voicePolicy
    ? createTranscriptionService({
      voicePolicy,
      queueTranscription: whisperSidecar.transcribe,
      audioDirProvider: () => path.join(userDataPath, 'audio-cache'),
      audit: secAudit,
    })
    : null;

  ipcMain.handle('transcribe-audio', async (event, payload) => {
    if (!transcriptionService) {
      return { success: false, error: 'Local voice policy is unavailable' };
    }
    return transcriptionService.handle(event, payload);
  });

  // ─── Telemetry Broadcast ──────────────────────────────────────────────
  let lastCpuInfo = os.cpus();
  function getCpuUsage() {
    const cpus = os.cpus();
    let idle = 0; let total = 0;
    for (const cpu of cpus) { for (const type in cpu.times) { total += cpu.times[type]; } idle += cpu.times.idle; }
    let oldIdle = 0; let oldTotal = 0;
    for (const cpu of lastCpuInfo) { for (const type in cpu.times) { oldTotal += cpu.times[type]; } oldIdle += cpu.times.idle; }
    const idleDiff = idle - oldIdle;
    const totalDiff = total - oldTotal;
    lastCpuInfo = cpus;
    if (totalDiff === 0) return 0;
    return (10000 - Math.round(10000 * idleDiff / totalDiff)) / 100;
  }

  let lastGpuPayload = {};
  let lastGpuFetchTime = 0;

  let telemetryTimer = null;
  if (enableTelemetry) {
    telemetryTimer = setInterval(() => {
      const mainWindow = mainWindowProvider();
      if (mainWindow && !mainWindow.isDestroyed()) {
        const totalMem = os.totalmem();
        const freeMem = os.freemem();
        const usedMem = totalMem - freeMem;
        const hours = Math.floor(os.uptime() / 3600);
        const mins = Math.floor((os.uptime() % 3600) / 60);

        const payload = {
          cpuUsage: getCpuUsage().toFixed(1),
          memUsed: (usedMem / 1024 / 1024 / 1024).toFixed(1),
          memTotal: (totalMem / 1024 / 1024 / 1024).toFixed(1),
          uptime: `${hours}h ${mins}m`
        };

        const now = Date.now();
        // GPU queries spawn an external nvidia-smi process. The performance HUD
        // does not need a fresh sample every few seconds; 30s keeps it useful
        // without keeping the GPU/CPU busy while JARVIS sits idle.
        if (now - lastGpuFetchTime >= 30000) {
          lastGpuFetchTime = now;
          const publish = () => {
            Object.assign(payload, lastGpuPayload);
            if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) {
              mainWindow.webContents.send('telemetry-update', payload);
            }
          };
          runtime.shell.run('nvidia-smi', [
            '--query-gpu=utilization.gpu,memory.used,memory.total,temperature.gpu,name',
            '--format=csv,noheader,nounits',
          ], { timeoutMs: 5000 }).then(result => {
            if (result.ok && result.stdout) {
              const parts = result.stdout.trim().split(',').map(s => s.trim());
              if (parts.length >= 5) {
                lastGpuPayload = {
                  gpuUsage: parts[0],
                  gpuMemUsed: parts[1],
                  gpuMemTotal: parts[2],
                  gpuTemp: parts[3],
                  gpuName: parts[4]
                };
              }
            }
            publish();
          }).catch(publish);
        } else {
          Object.assign(payload, lastGpuPayload);
          if (!mainWindow.webContents.isDestroyed()) {
            mainWindow.webContents.send('telemetry-update', payload);
          }
        }
      }
    }, 5000);
    if (typeof telemetryTimer.unref === 'function') telemetryTimer.unref();
  }

  if (app && typeof app.once === 'function') {
    app.once('will-quit', () => {
      if (telemetryTimer) {
        clearInterval(telemetryTimer);
        telemetryTimer = null;
      }
      for (const req of activeOllamaStreams.values()) {
        try { req.destroy(); } catch (_) {}
      }
      activeOllamaStreams.clear();
      if (piperProcess) {
        const proc = piperProcess;
        piperProcess = null;
        if (runtime.processes && typeof runtime.processes.terminateChild === 'function') {
          runtime.processes.terminateChild(proc);
        } else {
          try { proc.kill(); } catch (_) {}
        }
      }
      for (const key of Object.keys(piperCallbacks)) {
        const cb = piperCallbacks[key];
        try { if (cb && cb.tmpFile && fs.existsSync(cb.tmpFile)) fs.unlinkSync(cb.tmpFile); } catch (_) {}
        if (cb && typeof cb.resolve === 'function') {
          cb.resolve({ ok: false, error: 'App quitting' });
        }
      }
      piperCallbacks = {};
    });
  }

  return Object.freeze({
    getWhisperStatus: () => whisperSidecar.status(),
  });
};

module.exports.startOllama = startOllama;
