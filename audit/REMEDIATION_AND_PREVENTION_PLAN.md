# JARVIS-V4 Remediation & Future-Prevention Plan

**Date:** 2026-12-15  
**Companion Report:** [2026-12-15-audit-report.md](./2026-12-15-audit-report.md)  
**Canonical Work Plan Integration:** Maps directly onto [TASKS.md](../TASKS.md) (`E0`–`E1` + new security hardening cards to register under `TASKS.md` §0.2 before implementation).

---

## 1. Execution Strategy & `TASKS.md` Alignment

Before modifying application code, reconcile the working tree and `TASKS.md` per [AGENTS.md](../AGENTS.md):

1. **Finish/review `E0-03` cleanly OR stash/commit `E0-03` separately** from security remediation so diffs stay scoped and reviewable.
2. **Add explicit cards in `TASKS.md`** for the newly discovered Critical/High security defects (e.g., `S1-01`..`S1-08`) rather than smuggling fixes into `E0-03`..`E0-09`.
3. **Require two user decisions upfront** (`TASKS.md` §13):
   - **License (`E1-01`):** `MIT`, `Apache-2.0`, or proprietary.
   - **Cloud tier (`E1-03`):** Fail closed when `JARVIS_CLOUD_MODEL` is set without an adapter, or remove the `'cloud'` tier until a real adapter exists.

---

## 2. Detailed Remediation Plan (Phased)

### Phase A — P0 Stop-The-Bleed & Security Boundary Fixes

Execute in small, single-card atomic diffs. Every fix requires a targeted regression test before marking `REVIEW`.

| Fix ID | Findings Covered | Exact Code Changes | Required Tests & Gate |
|---|---|---|---|
| **A1** | **C1** (`AIController` crash + streaming/HTTP bugs) | 1. In `jarvis/backend/controllers/AIController.js`: remove the broken `_allowedRendererBase` checks (`:168-175`, `:211-218`); rely on global `ipcGuard`.<br>2. Validate `payload` is a non-null object, `reqId` is non-empty string (`^[A-Za-z0-9_-]{1,64}$`), and `method` in `ollama-fetch` is in `['GET','POST','DELETE']`.<br>3. Destroy any existing `activeOllamaStreams.get(reqId)` before replacing; handle `req.on('timeout')`; guard `event.sender.isDestroyed()` before `.send()`.<br>4. Validate `query` in `web-search` (`typeof === 'string'`) and `text` in `piper-tts` (`typeof === 'string'`, max length, `secCheckRate`, `secAudit`), and stop `piperProcess` + telemetry `setInterval` on `before-quit`/`will-quit`. | Add `jarvis/tests/ai-controller.test.js` registering real `AIController` behind `createIpcGuard`: test `ollama-stream-start`, `ollama-stream-abort`, invalid `method`, `null` payloads, timeouts, and `web-search`/`piper-tts` bounds. |
| **A2** | **C3** (`validateArgs` + `ModelGateway`) | 1. In `jarvis/agent-policy.js`: reject non-plain `args` (`!args || typeof args !== 'object' || Array.isArray(args)`), replace `!(key in params)` with `!Object.prototype.hasOwnProperty.call(params, key)`, reject `__proto__`/`constructor`/`prototype` recursively, enforce `Number.isFinite(val)` for `number` and `!Array.isArray(val)` for `object`.<br>2. In `jarvis/core/models/model-gateway.js`: strip dangerous keys recursively in `normalizeToolCall`. | Expand `jarvis/tests/agent-policy.test.js` and `model-gateway.test.js` with `constructor`, `toString`, `__proto__`, `NaN`, `Infinity`, and array-as-object cases. |
| **A3** | **C2, H7** (Skill confinement + `process_manager`) | 1. Remove `workspaceRoot` from `code_inspector`, `propose_patch`, and `apply_patch` in `jarvis/skills/manifest.json`; remove `allowedBase` acceptance from `workspace_navigator.js`.<br>2. Pass main-owned approved `workspaceRoot` via trusted execution context (`ToolRegistry.execute` -> `executeSkill`) using an environment/stdin channel or validated context instead of LLM-controllable args; use `path.relative` + `isSecretProjectFile` + `lstatSync` symlink checks + binary detection across all 4 workspace skills.<br>3. In `jarvis/skills/process_manager.js` & `kill_process.js`: query `runtime.processes.list()` before `terminate(numPid)` to verify the live process for `numPid` is not protected and matches `args.name`; add `pid` to `process_manager` schema (or split `process_manager` read-only and `kill_process` destructive).<br>4. Guard `JSON.parse(process.argv[2])` in all skills; re-sign `jarvis/skills/manifest.json` via `npm run sign-skills`. | Add `jarvis/tests/skills-confinement.test.js` testing `workspaceRoot` escape, case mismatch, symlinks, `.env` blocking, malformed argv JSON, and PID-spoofing on protected processes. |
| **A4** | **H1, H2** (`SystemController`, `ipc-policy`, `platform/apps`) | 1. Consolidate `git` read-only allowlist into one shared parser in `jarvis/ipc-policy.js`: allow `git status`, `git log`, `git diff`, `git show`, `git rev-parse`, and `git branch` ONLY with safe read flags (`-a`, `-r`, `-v`, `--list`, no positional branch-create/delete args), and `git remote` ONLY with no args or `-v`/`show`. Require `confirmNativeAction` for all other `git` commands.<br>2. Remove `powershell`, `cmd`, `wt`, `Terminal`, `gnome-terminal` from unconfirmed `platform/apps.js` (or gate them behind `terminalGranted()` + `confirmNativeAction`).<br>3. Add explicit `sessionIsPrivileged()` and `secCheckRate` to `system-command`, and move process name / protected validation before `confirmNativeAction`. | Expand `jarvis/tests/ipc-policy.test.js` and `command-bounds.test.js` for `git branch -D`, `git branch new`, `git remote set-url`, `open-app` with `powershell`/`cmd`. |
| **A5** | **H3, H5, M4.1#1** (`FileController`, `Face`, `AuditLogStore`) | 1. In `jarvis/backend/controllers/FileController.js`: gate `fs-dialog-save` on `!auditUnavailable` (fail closed), validate `typeof content === 'string'` & max size, wrap `writeFile` in `try/catch`, consume/audit `export-save`, and re-check `lstatSync` symlinks in `read-pdf` / `read-text-doc`.<br>2. In `jarvis/backend/face/face-profile-store.js`: reject `safeStorage.getSelectedStorageBackend() === 'basic_text'`.<br>3. In `jarvis/backend/controllers/FaceController.js`: pass the shared `createPinRateLimiter` into `face-delete`, persist face-attempt lockouts across restarts, and omit `modelBaseUrl` from `face-status` when not starting verifier.<br>4. In `jarvis/backend/security/audit-log-store.js:484`: fix `head.seq > 0` to `head.head.seq > 0`. | Add tests in `audit-log-store.test.js` (wiped `.jsonl` with live `audit-head.bin`), `face-profile-store.test.js` (`basic_text`), `face-controller.test.js` (`face-delete` rate limit), and new `file-controller.test.js`. |
| **A6** | **H4, H6** (`IntegrationStore`, `SecretVault`, `AgentRuntime`) | 1. Create a shared `atomicJsonStore` helper (serialized write queue, `fsync`, temp-file cleanup, Windows `EPERM`/`EBUSY` rename retry).<br>2. In `IntegrationStore.init()` & `SecretVault.init()`: fail closed on corrupt existing files (quarantine to `.corrupt-<ts>`, surface error, never silently reset); default fresh `IntegrationStore` integrations to `enabled: false, scopes: []`.<br>3. In `AgentRuntime._executeApprovedApprovals`: mark `approval.claimedAt` / `consumedAt` inside `TaskStore.updateTask` **before** executing the tool.<br>4. In `AgentRuntime.approveTask` & `task-state.js`: perform `WAITING_APPROVAL -> RUNNING` transition atomically inside `TaskStore` lock and reject concurrent `approveTask` calls (`canTransition` must not treat `RUNNING -> RUNNING` as valid for approval claim). | Add corruption-recovery tests in `integration-store.test.js` and `secret-vault.test.js`; add abort-during-approved-write and parallel-`approveTask` race tests in `agent-runtime.test.js`. |
| **A7** | **H9, H11** (`dompurify` CVE + Renderer XSS/Drop) | 1. Upgrade `dompurify` in `jarvis/package.json` (`>= 3.4.19`) and regenerate `jarvis/renderer/vendor/purify.min.js` directly from `node_modules/dompurify/dist/purify.min.js`.<br>2. In `jarvis/renderer/renderer.js:1138` (`updateProjectBadge`), `:1491` (`refreshDiagnostics`), `:666` (`openHistory`), `:1001-1050`, and `productivity.js:137`: replace `innerHTML` interpolations with `textContent` DOM nodes or shared `escHtml`.<br>3. Split `executeGitConfirm` `add-commit` into two `runCommand` calls (`git add -A`, then `git commit -m ...` via argv or validated args) with no `&&` chaining; remove `"env"` from `FDROP_ALLOWED`. | Update `p0-action-registry.test.js` with nested `<form>` DOMPurify regression payload + project-name HTML injection test; verify `npm audit --omit=dev` reports 0 high/critical vulnerabilities. |

---

### Phase B — P1 Cross-Platform Completion, Network Hardening, & Privacy Guards

| Fix ID | Findings Covered | Exact Code Changes | Required Tests & Gate |
|---|---|---|---|
| **B1** | **E0-03** completion & `E0-04`–`E0-07` | 1. Fix `open_app.js` Windows launcher (`openPath` wiring or direct Windows launch via `platform/apps.js`), replace `open_search_in_browser.js` `exec(..., { shell: true })` with `runtime.apps.openUrl`, replace `rundll32` in `platform/apps.js:145` with injected `shell.openExternal`, and refine POSIX `killTree` / `terminate` in `platform/processes.js`.<br>2. Execute `E0-04` (`ambient-service.js` -> `platform/autostart.js` + Linux XDG), `E0-05` (`asar-paths.js` -> `platform/`, `whisper-sidecar.js` env, per-OS manifests, Piper hash/quit cleanup), `E0-06` (`platformInfo` in preload; remove `tasklist`, PowerShell templates, RTX 4050 prompt, `C:\Windows`, and DPAPI copy in renderer & `capability-store`/`SecurityController`), and `E0-07` (`platform-hygiene.test.js` in `npm test`). | Platform contract tests on `win32`, `darwin`, `linux`, `unsupported`; `platform-hygiene.test.js` green. |
| **B2** | **H8**, Browser SSRF, Main CSP | 1. Create `jarvis/core/net/safe-fetch.js`: enforce `http:`/`https:`, resolve DNS and reject loopback/RFC1918/link-local/ULA/multicast IPv4+IPv6, disable automatic redirects and re-validate up to 3 hops, enforce timeouts and byte limits. Migrate all 9 network skills + `AIController` `web-search` + `memory.js` `embedText` + `ollama-adapter.js` `getCapabilities` (`AbortSignal.timeout`).<br>2. In `jarvis/core/browser/browser-policy.js`: remove blanket all-port loopback allowlist (only allow explicit `host:port` entries), expand IP blocking (`0.0.0.0`, `127.0.0.0/8`, `[::ffff:127.0.0.1]`, `169.254.169.254`), and restrict `data:`/`blob:` subresources. Fix `'will-download'` listener leak in `electron-browser-driver.js`.<br>3. Tighten `main.js` CSP (`index.html` + `webRequest`) to remove `'unsafe-inline'`, `https:`, and `fonts.googleapis.com`, and add `object-src 'none'`, `base-uri 'none'`, `form-action 'none'`, `frame-src 'none'`. Restrict `face-model-server.js` CORS to `null`/exact verifier origin and call `server.closeAllConnections?.()` on `stop()`. | Add `jarvis/tests/safe-fetch.test.js` (SSRF IPs, redirect to `127.0.0.1`, oversize body, timeout); expand `browser-policy.test.js` (Ollama port `11434` blocked by default). |
| **B3** | **H10**, Runtime/Policy/Scheduler bugs | 1. Enforce `localOnly` / taint check in `ModelRouter.select` blocking `'cloud'` tier on personal/tainted tasks, and fail closed when `JARVIS_CLOUD_MODEL` is set without a cloud adapter (`E1-03`).<br>2. Mark `browser_navigate` and integration read tools (`calendar`, `notes_search`, `tasks_list`, `contacts_search`) `untrusted: true`; fix `AgentRuntime._planPolicyError` (`_skillForCall`); fix `PolicyEngine` line 91 (`risk !== 'read'`); make `ToolRegistry.execute` re-verify script SHA-256 or require `scriptHash` on all scripted skills.<br>3. Fix `Scheduler._trackRun` 500ms disk-write loop (persist only on status transition), `Verifier` prose fallback (`cannot accept`), `MemoryStore` budget truncation & read-write on `retrieve()`, and `DocumentIndex` write lock + global `maxTotalChunks`. | Add regression tests in `model-router.test.js`, `policy-engine.test.js`, `scheduler.test.js`, `verifier.test.js`, `memory-store.test.js`, and `document-index.test.js`. |

---

### Phase C — P2 Cleanup, Packaging, Docs, UI Quality & CI

1. **Dead Code & Packaging Cleanup (`E0-08`, `E1-03`):**
   - Delete `jarvis/renderer/dist/`, `jarvis/renderer/state.js`, `jarvis/renderer/ui.js`, `jarvis/backend/voice/microphone-gate.js`, `jarvis/scheduler.js`, and unused root `package.json` + `package-lock.json` (`better-sqlite3`).
   - Exclude `!**/dist/**` in `jarvis/package.json` `build.files`, remove unused npm deps (`@vladmandic/human`, unused devDeps after verifying scripts), add `engines.node >= 22.12.0`, add `build.mac` / `build.linux`, and retire `KnowledgeController.js` duplicate skill runner in favor of `core/skills/`.
2. **Renderer Reliability, Deduplication & A11y:**
   - Extract shared `escHtml`, `showToast`, and `safeJsonParse` modules; fix `uiFeatures.js` message class selectors (`.user-message`/`.jarvis-message`), `#panel-calc` / API Tester dead UI, model-preset active highlight, `webUtils.getPathForFile` for drag-drop, and `renderer.js` leaked `setInterval`.
   - Fix undefined CSS custom properties, global `html *` transition, `prefers-reduced-motion`, `<button>` semantics, `aria-label`s, and modal `role="dialog"` + focus traps.
3. **Docs, Legal & CI (`E1-01`, `E1-02`, `E0-09`):**
   - Add root `LICENSE` matching `jarvis/package.json`; update `README.md` (truthful test counts, PDF attachment vs index distinction, cloud model status, OS support matrix); complete `THIRD_PARTY_NOTICES.md` for Piper, Human, Marked, DOMPurify, Highlight.js.
   - Tighten `jarvis/.gitignore` (`*.pem`, `*.key`, `*.p12`, `*.pfx`, `jarvis_auth.json*`, `face-profile.bin`, `security-audit/`).
   - Add `.github/workflows/ci.yml` (`windows-latest`, `macos-latest`, `ubuntu-latest`) running `npm ci`, `npm test`, `npm run eval:phase3`, `npm audit --omit=dev --audit-level=high`, and capability-aware `npm run test:electron` (handling Linux headless keyring/autostart expectations cleanly).

---

## 3. Systemic Prevention Plan (Preventing Regressions in Future Development)

Fixing individual bugs is not enough; the audit exposed **why** these bugs occurred (untested controllers masked by smoke mocks, duplicated security logic across files, OS assumptions leaking into features, and vendored assets drifting from `package.json`). Below are the engineering controls to prevent recurrence, with options evaluated for each.

### P1. Automated Static Security & Platform Hygiene Gate (`npm test`)
- **Problem:** `process.platform`, Windows paths/commands, `shell: true`, `innerHTML`, `basic_text` omissions, and `key in obj` prototype checks crept in without failing tests.
- **Options:**
  1. **Option A (Best): Add a zero-dependency AST/pattern hygiene test suite (`jarvis/tests/hygiene-guards.test.js`) inside `npm test` + optional ESLint security rules.**
     - *Why best:* Runs in `<1s` on every `npm test` and CI run with zero new runtime supply-chain deps, blocking:
       - `process.platform`, `win32`/`darwin`/`linux`, `C:\`, `powershell`, `cmd.exe`, `taskkill`, `.exe` outside `jarvis/platform/**`, `tests/**`, and explicit manifest allowlists;
       - `shell:\s*true`, `\bexec(Sync)?\(`, `\beval\(`, `new Function\(` outside allowlisted test fixtures;
       - `.innerHTML\s*[+=]`, `.outerHTML\s*=`, `insertAdjacentHTML` in `renderer/` unless explicitly allowlisted or using `JarvisSafeHtml.sanitize`;
       - `safeStorage.isEncryptionAvailable` calls not accompanied by `basic_text` rejection (or better: ban direct `safeStorage` usage outside `platform/secrets.js`);
       - `key in obj` / unguarded `JSON.parse(localStorage...)` / `JSON.parse(process.argv...)`;
       - `renderer/vendor/purify.min.js` hash drift vs `node_modules/dompurify/dist/purify.min.js`.
     - *Cons:* Static pattern guards require a small, explicitly reviewed allowlist file for legitimate cases and can occasionally trigger false positives on comments/strings.
  2. **Option B:** Rely solely on manual PR code reviews and `AGENTS.md` instructions.
     - *Why not:* Human/agent reviews miss single-line regressions (e.g., `_allowedRendererBase` or `head.seq`).

### P2. End-to-End IPC & Controller Contract Test Harness (No Blind Smoke Mocks)
- **Problem:** `AIController` crashed at runtime because `electron-renderer-smoke.js` mocked `ollama-stream-start` and no Node unit test registered `AIController`. Several controller tests also bypassed `createIpcGuard`.
- **Options:**
  1. **Option A (Best): Add a mandatory `ipc-wiring-contract.test.js` that boots EVERY controller through `createIpcGuard` + `IPC_POLICY` + `preload.js` and fuzz-tests every registered channel.**
     - *Why best:* Automatically proves: (a) 1-to-1 parity between `IPC_POLICY`, `preload.js`, and registered controllers (no dangling channels or missing handlers); (b) every channel rejects `null`, `undefined`, oversized, and wrong-type payloads cleanly without throwing unhandled rejections; (c) locked sessions block every `PRIVILEGED` channel; (d) `AIController` and `FileController` execute cleanly with fake HTTP/FS handles instead of being mocked away.
     - *Cons:* Requires lightweight fake Electron `app`/`dialog`/`BrowserWindow` stubs when adding new controllers.
  2. **Option B:** Require manual Electron launches before every commit.
     - *Why not:* Cannot run in headless CI or catch every error-branch/null-payload edge case.

### P3. Secure-by-Construction Shared Primitives (Ban Ad-Hoc Security Code)
- **Problem:** Nine skills re-implemented HTTP fetching (causing 9 variations of SSRF/redirect/timeout bugs); three stores re-implemented atomic JSON persistence (causing missing locks and fail-open corruption resets); four file skills re-implemented path confinement.
- **Options:**
  1. **Option A (Best): Centralize four mandatory infrastructure primitives and forbid direct usage elsewhere:**
     - `core/net/safe-fetch.js` (SSRF + DNS pinning/check + redirect hop cap + byte cap + timeout) — all skills and controllers use this instead of raw `fetch`/`http.request`/`https.get` for external URLs.
     - `core/storage/atomic-json-store.js` (write mutex + `fsync` + temp cleanup + Windows `EPERM` retry + fail-closed `.corrupt` quarantine).
     - `backend/security/ipc-boundary.js` (`defineIpcHandler` wrapper enforcing schema validation, rate limiting, `sessionState`, capability consumption, and `secAudit`).
     - `core/skills/path-confinement.js` (main-injected workspace root + `realpath` + `path.relative` + `isSecretProjectFile` + symlink rejection).
     - *Why best:* Fixes entire vulnerability classes once and makes new features secure by default.
     - *Cons:* Small upfront refactor of existing callers; future authors must know to import the shared helper (enforced by P1 hygiene guard).
  2. **Option B:** Document best practices in `AGENTS.md` and fix per file.
     - *Why not:* Already tried (`rules.md` / `AGENTS.md`), and per-file drift happened anyway.

### P4. Skill Manifest & Supply-Chain Integrity Checks
- **Problem:** `process_manager.js` drifted from `manifest.json`; `workspaceRoot` leaked into the LLM tool schema; `dompurify` had a patched release on npm while `vendor/purify.min.js` was manually vendored; unused dependencies accumulated.
- **Options:**
  1. **Option A (Best): Add `manifest-schema-parity.test.js` + automated vendor-sync script + CI `npm audit` gate:**
     - Test that every scripted skill requires `scriptHash`, has matching arg schemas, passes malformed JSON argv without crashing, and declares `untrusted: true` whenever reading files/network/external metadata.
     - Add an explicit `npm run vendor:sync` script (and test) copying `purify.min.js`, `marked.min.js`, and `highlight.js` from `node_modules` so `npm audit fix` updates both lockfile and runtime browser bundles together.
     - Run `npm audit --omit=dev --audit-level=high` and unused-dep check in CI.
     - *Why best:* Prevents silent version skew between `package.json` and `renderer/vendor/` and stops skill/manifest drift before signing.
     - *Cons:* Updating a vendored UI library requires running `npm run vendor:sync` and committing the updated vendor file.
  2. **Option B:** Bundle renderer dependencies with Vite/esbuild at build time.
     - *Why not:* Currently `index.html` loads plain scripts with strict `script-src 'self'` without a build step, and introducing a bundler changes Electron smoke/dev workflows (though `vite` and `esbuild` are already sitting unused in `devDependencies` — choose one path and remove the other).

### P5. Cross-OS CI Matrix & Truth-in-Docs Enforcement
- **Problem:** No `.github/` workflows exist; `README.md` drifted far from `TASKS.md` and actual test counts; Linux smoke tests fail on Windows-only assumptions.
- **Options:**
  1. **Option A (Best): Add `.github/workflows/ci.yml` (Win/macOS/Linux matrix) + a `docs-parity.test.js` check:**
     - Remove brittle volatile numbers from `README.md` (link to CI badge / `npm test` command rather than hardcoding "292 tests") and test that `LICENSE` matches `jarvis/package.json` and documented env vars match code references.
     - Run `npm test`, `npm run eval:phase3`, `npm audit --omit=dev --audit-level=high`, and `npm run test:electron` (with `xvfb-run` on Linux and capability-aware assertions in `electron-main-smoke.js`).
     - *Why best:* Makes `TASKS.md` Gates 1–5 mechanically enforceable on every push/PR instead of relying on manual discipline.
     - *Cons:* GitHub Actions macOS/Windows runners add CI wait time (~3–5 min per PR).
  2. **Option B:** Local pre-commit hooks only.
     - *Why not:* Easily bypassed (`--no-verify`) and only tests the author's single OS.

---

## 4. Recommended Implementation Sequence

1. **Sprint 1 (Security & Stability — Phase A):** `A1` -> `A2` -> `A3` -> `A4` -> `A5` -> `A6` -> `A7`, plus **P1** (`hygiene-guards.test.js`) and **P2** (`ipc-wiring-contract.test.js`) so no regression can re-enter.
2. **Sprint 2 (Cross-Platform & Network — Phase B):** Finish `E0-03`, execute `B1` (`E0-04`..`E0-07`), `B2` (`safe-fetch`, browser policy, CSP), and `B3` (cloud-model guard, taint, scheduler/memory/verifier fixes).
3. **Sprint 3 (Hygiene, Docs, Packaging & CI — Phase C):** Dead-code removal, `renderer.js` cleanup/a11y, `E1-01`/`E1-02`/`E0-08`/`E0-09`, and full Gate 1–5 verification before starting `E2` (real Google connectors).
