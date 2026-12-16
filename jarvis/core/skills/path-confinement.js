'use strict';

const fs = require('fs');
const path = require('path');

const { isSecretProjectFile } = require('../../backend/security/secret-files');

const BINARY_EXTENSIONS = new Set([
  '.exe', '.dll', '.png', '.jpg', '.jpeg', '.gif', '.pdf',
  '.zip', '.tar', '.gz', '.wasm', '.onnx', '.bin', '.db', '.sqlite',
]);

function parseSkillArgs(argv) {
  const raw = Array.isArray(argv) ? argv[2] : undefined;
  if (raw === undefined || raw === null || raw === '') return { ok: true, args: {} };
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, error: 'Skill arguments must be a JSON object.' };
    }
    return { ok: true, args: parsed };
  } catch (error) {
    return { ok: false, error: `Invalid arguments JSON: ${error.message}` };
  }
}

function isInsideRoot(rootPath, targetPath) {
  const relative = path.relative(rootPath, targetPath);
  return relative === '' || (
    relative !== '..'
    && !relative.startsWith(`..${path.sep}`)
    && !path.isAbsolute(relative)
  );
}

function resolveWorkspaceRoot({
  env = process.env,
  fallbackRoot = path.resolve(__dirname, '../../'),
} = {}) {
  const configured = env && typeof env.JARVIS_WORKSPACE_ROOT === 'string'
    ? env.JARVIS_WORKSPACE_ROOT.trim()
    : '';
  const candidate = configured || fallbackRoot;
  const resolved = fs.realpathSync.native(path.resolve(candidate));
  const stat = fs.statSync(resolved);
  if (!stat.isDirectory()) {
    throw new Error('Workspace root is not a directory');
  }
  return resolved;
}

function hasControlOrUnc(targetPath) {
  if (/[\u0000-\u001f\u007f]/.test(targetPath)) return true;
  if (/^[\\/]{2}/.test(targetPath) || /^[\\/]\?[\\/]/.test(targetPath) || /^[\\/]\.([\\/]|$)/.test(targetPath)) {
    return true;
  }
  return false;
}

function checkNoSymlinks(workspaceRoot, absoluteTarget) {
  const rel = path.relative(workspaceRoot, absoluteTarget);
  if (!rel) return { ok: true };
  const segments = rel.split(path.sep).filter(Boolean);
  let cursor = workspaceRoot;
  for (const segment of segments) {
    cursor = path.join(cursor, segment);
    let stat;
    try {
      stat = fs.lstatSync(cursor);
    } catch (error) {
      if (error && error.code === 'ENOENT') return { ok: true, missingAt: cursor };
      return { ok: false, error: 'Path could not be inspected.' };
    }
    if (stat.isSymbolicLink()) {
      return { ok: false, error: 'Access Denied: Symbolic links are not allowed.' };
    }
  }
  return { ok: true };
}

function resolveConfinedPath(workspaceRoot, targetPath, { allowMissing = false } = {}) {
  if (typeof targetPath !== 'string' || !targetPath.trim()) {
    return { ok: false, error: 'Missing required path.' };
  }
  const trimmed = targetPath.trim();
  if (hasControlOrUnc(trimmed)) {
    return { ok: false, error: 'Access Denied: Path contains unsafe syntax.' };
  }

  const absolutePath = path.resolve(workspaceRoot, trimmed);
  if (!isInsideRoot(workspaceRoot, absolutePath)) {
    return { ok: false, error: 'Access Denied: Path is outside the approved workspace root.' };
  }

  const symlinkCheck = checkNoSymlinks(workspaceRoot, absolutePath);
  if (!symlinkCheck.ok) return symlinkCheck;

  let realPath;
  let exists = true;
  try {
    realPath = fs.realpathSync.native(absolutePath);
  } catch (_) {
    exists = false;
    if (!allowMissing) {
      return { ok: false, error: `Path does not exist: ${targetPath}` };
    }
    let cursor = absolutePath;
    const remainder = [];
    while (cursor && !fs.existsSync(cursor)) {
      const parent = path.dirname(cursor);
      if (parent === cursor) break;
      remainder.unshift(path.basename(cursor));
      cursor = parent;
    }
    let realAncestor;
    try {
      realAncestor = fs.realpathSync.native(cursor);
    } catch (_) {
      return { ok: false, error: `Path does not exist: ${targetPath}` };
    }
    if (!isInsideRoot(workspaceRoot, realAncestor)) {
      return { ok: false, error: 'Access Denied: Path is outside the approved workspace root.' };
    }
    realPath = path.join(realAncestor, ...remainder);
  }

  if (!isInsideRoot(workspaceRoot, realPath)) {
    return { ok: false, error: 'Access Denied: Path is outside the approved workspace root.' };
  }

  const relativePath = path.relative(workspaceRoot, realPath).replace(/\\/g, '/');
  if (relativePath && isSecretProjectFile(relativePath)) {
    return { ok: false, error: 'Access Denied: Secret or credential files cannot be accessed.' };
  }

  return { ok: true, realPath, relativePath, exists };
}

function isBinaryFile(realPath) {
  const ext = path.extname(realPath).toLowerCase();
  if (BINARY_EXTENSIONS.has(ext)) return 'Access Denied: Cannot inspect binary files.';
  try {
    const fd = fs.openSync(realPath, 'r');
    try {
      const buffer = Buffer.alloc(1024);
      const bytesRead = fs.readSync(fd, buffer, 0, 1024, 0);
      for (let i = 0; i < bytesRead; i += 1) {
        if (buffer[i] === 0) return 'Access Denied: File contains binary null bytes.';
      }
    } finally {
      fs.closeSync(fd);
    }
  } catch (_) {
    // Let caller's read handle unreadable errors cleanly.
  }
  return null;
}

module.exports = {
  BINARY_EXTENSIONS,
  isBinaryFile,
  isInsideRoot,
  parseSkillArgs,
  resolveConfinedPath,
  resolveWorkspaceRoot,
};
