/**
 * JARVIS Workspace Navigator Skill
 * Standalone Node.js script — NO Electron dependency.
 * Allows JARVIS to navigate and explore the local file system.
 *
 * Usage: node workspace_navigator.js <command> <json-args>
 *   Commands: list-dir, read-file, search-workspace
 */

'use strict';

const fs = require('fs');
const path = require('path');
const {
  isBinaryFile,
  parseSkillArgs,
  resolveConfinedPath,
  resolveWorkspaceRoot,
} = require('../core/skills/path-confinement');
const { isSecretProjectFile } = require('../backend/security/secret-files');

function currentWorkspaceRoot() {
  return resolveWorkspaceRoot({ fallbackRoot: path.resolve(__dirname, '../../') });
}

// ─── Commands ────────────────────────────────────────────────────────────────

function listDir(args) {
  try {
    const workspaceRoot = currentWorkspaceRoot();
    const target = typeof args.path === 'string' && args.path.trim() ? args.path.trim() : '.';
    const resolved = resolveConfinedPath(workspaceRoot, target);
    if (!resolved.ok) {
      return { success: false, error: resolved.error };
    }

    const files = fs.readdirSync(resolved.realPath, { withFileTypes: true });
    const result = files
      .filter(dirent => {
        const rel = resolved.relativePath ? `${resolved.relativePath}/${dirent.name}` : dirent.name;
        return !isSecretProjectFile(rel);
      })
      .map(dirent => `${dirent.isDirectory() ? '[DIR]' : '[FILE]'} ${dirent.name}`);

    return { success: true, path: resolved.realPath, contents: result, count: result.length };
  } catch (err) {
    return { success: false, error: err.message };
  }
}

function readFile(args) {
  try {
    if (typeof args.path !== 'string' || !args.path.trim()) {
      return { success: false, error: 'Path argument required.' };
    }
    const workspaceRoot = currentWorkspaceRoot();
    const resolved = resolveConfinedPath(workspaceRoot, args.path.trim());
    if (!resolved.ok) {
      return { success: false, error: resolved.error };
    }

    const stat = fs.statSync(resolved.realPath);
    if (stat.isDirectory()) {
      return { success: false, error: 'Target path is a directory, not a file.' };
    }

    const binaryError = isBinaryFile(resolved.realPath);
    if (binaryError) {
      return { success: false, error: binaryError };
    }

    const content = fs.readFileSync(resolved.realPath, 'utf8');
    const maxLines = Number.isInteger(args.maxLines) && args.maxLines > 0 ? Math.min(args.maxLines, 2000) : 1000;
    const lines = content.split('\n');

    let finalContent = content;
    if (lines.length > maxLines) {
      finalContent = lines.slice(0, maxLines).join('\n') + `\n\n... [TRUNCATED ${lines.length - maxLines} lines]`;
    }

    return { success: true, path: resolved.realPath, content: finalContent };
  } catch (err) {
    return { success: false, error: err.message };
  }
}

function searchWorkspace(args) {
  try {
    if (typeof args.query !== 'string' || !args.query) {
      return { success: false, error: 'Query argument required.' };
    }
    const workspaceRoot = currentWorkspaceRoot();
    const target = typeof args.path === 'string' && args.path.trim() ? args.path.trim() : '.';
    const resolved = resolveConfinedPath(workspaceRoot, target);
    if (!resolved.ok) {
      return { success: false, error: resolved.error };
    }

    const baseDir = resolved.realPath;
    const query = args.query.toLowerCase();
    const results = [];

    function searchDir(dir) {
      if (results.length >= 50) return;
      let files;
      try { files = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }

      for (const file of files) {
        if (results.length >= 50) break;
        if (file.isSymbolicLink()) continue;
        const fullPath = path.join(dir, file.name);
        const rel = path.relative(workspaceRoot, fullPath).replace(/\\/g, '/');
        if (isSecretProjectFile(rel)) continue;

        if (file.isDirectory()) {
          if (['node_modules', '.git', '.gemini', 'dist', 'build'].includes(file.name)) continue;
          searchDir(fullPath);
        } else if (file.isFile()) {
          const ext = path.extname(file.name).toLowerCase();
          const textExts = ['.js', '.json', '.html', '.css', '.txt', '.md', '.py', '.log', '.csv'];
          if (!textExts.includes(ext) && ext !== '') continue;

          try {
            const stat = fs.lstatSync(fullPath);
            if (stat.isSymbolicLink() || stat.size > 1024 * 1024) continue;
            if (isBinaryFile(fullPath)) continue;

            const content = fs.readFileSync(fullPath, 'utf8');
            if (content.toLowerCase().includes(query)) {
              const lines = content.split('\n');
              const matches = [];
              for (let i = 0; i < lines.length; i += 1) {
                if (lines[i].toLowerCase().includes(query)) {
                  matches.push({ line: i + 1, text: lines[i].trim() });
                  if (matches.length > 3) break;
                }
              }
              results.push({ file: fullPath, matches });
            }
          } catch (_) { /* skip unreadable files */ }
        }
      }
    }

    searchDir(baseDir);
    return { success: true, query, basePath: baseDir, results, totalFound: results.length };
  } catch (err) {
    return { success: false, error: err.message };
  }
}

if (require.main === module) {
  const parsed = parseSkillArgs(process.argv);
  if (!parsed.ok) {
    process.stdout.write(JSON.stringify({ success: false, error: parsed.error }));
    process.exit(1);
  }
  const args = parsed.args;
  const command = args.command || 'list-dir';

  const commands = { 'list-dir': listDir, 'read-file': readFile, 'search-workspace': searchWorkspace };
  const handler = Object.prototype.hasOwnProperty.call(commands, command) ? commands[command] : null;

  if (!handler) {
    process.stdout.write(JSON.stringify({ success: false, error: `Unknown command: ${command}. Valid: ${Object.keys(commands).join(', ')}` }));
    process.exit(1);
  }

  const result = handler(args);
  process.stdout.write(JSON.stringify(result));
  process.exit(result.success ? 0 : 1);
} else {
  module.exports = { listDir, readFile, searchWorkspace };
}
