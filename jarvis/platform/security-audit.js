'use strict';

const { spawn: defaultSpawn } = require('node:child_process');

const { spawnCollect } = require('./exec');

const AUDIT_TIMEOUT_MS = 30000;
const MAX_AUDIT_OUTPUT_BYTES = 1024 * 1024;
const SAFE_PROCESS_NAME = /^[A-Za-z0-9_.-]{1,64}$/;

// Windows-only: verify Authenticode signatures for the top memory consumers.
// The user-supplied process filter travels through the environment, never
// through the script text.
const WINDOWS_SIGNATURE_AUDIT_SCRIPT = `
$ErrorActionPreference = 'SilentlyContinue'
$processes = Get-Process
$target = $env:JV_PROC
if ($target -ne "") {
    $processes = $processes | Where-Object { $_.Name -like "*$target*" }
}

$processes = $processes | Where-Object { $_.Path -ne $null } | Sort-Object WS -Descending | Select-Object -First 15

$results = @()
foreach ($p in $processes) {
    $sig = Get-AuthenticodeSignature $p.Path
    $status = if ($sig) { $sig.Status.ToString() } else { "Unknown" }
    $signer = if ($sig -and $sig.SignerCertificate) { $sig.SignerCertificate.Subject } else { "Unsigned" }

    $results += [PSCustomObject]@{
        ProcessName = $p.Name
        Id = $p.Id
        Path = $p.Path
        SignatureStatus = $status
        Signer = $signer
    }
}

$results | ConvertTo-Json -Compress
`;

async function runWindowsSignatureAudit({
  spawn = defaultSpawn,
  processName = '',
  env = process.env,
} = {}) {
  if (processName && !SAFE_PROCESS_NAME.test(processName)) {
    return { ok: false, error: 'Invalid processName format.' };
  }

  const encoded = Buffer.from(WINDOWS_SIGNATURE_AUDIT_SCRIPT, 'utf16le').toString('base64');
  const result = await spawnCollect(
    spawn,
    'powershell',
    ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
    {
      env: Object.assign({}, env, { JV_PROC: processName }),
      timeoutMs: AUDIT_TIMEOUT_MS,
      maxOutputBytes: MAX_AUDIT_OUTPUT_BYTES,
    }
  );

  if (!result.ok) {
    return { ok: false, error: result.error || 'PowerShell audit failed' };
  }

  try {
    const parsed = JSON.parse(result.stdout.trim() || '[]');
    return { ok: true, data: parsed };
  } catch (error) {
    return {
      ok: false,
      error: `Failed to parse PowerShell JSON: ${error.message}`,
      raw: result.stdout.slice(0, 2000),
    };
  }
}

function createSecurityAudit({
  platformId = 'win32',
  spawn = defaultSpawn,
  env = process.env,
} = {}) {
  return Object.freeze({
    async signedProcesses(processName = '') {
      if (platformId !== 'win32') {
        return { ok: false, error: 'Process signature audit is only available on Windows' };
      }
      return runWindowsSignatureAudit({ spawn, processName, env });
    },
  });
}

module.exports = {
  AUDIT_TIMEOUT_MS,
  MAX_AUDIT_OUTPUT_BYTES,
  WINDOWS_SIGNATURE_AUDIT_SCRIPT,
  createSecurityAudit,
  runWindowsSignatureAudit,
};
