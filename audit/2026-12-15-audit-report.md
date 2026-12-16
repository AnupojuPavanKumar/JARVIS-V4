# JARVIS-V4 Complete Codebase Audit Report

**Audit Date:** 2026-12-15  
**Target:** Repository root (`HEAD c665117` + uncommitted `E0-03` working tree changes)  
**Scope:** Full-repository audit across entrypoints (`jarvis/main.js`, `jarvis/preload.js`), `jarvis/platform/`, `jarvis/backend/` (security, auth, controllers, browser, ambient, face, voice), `jarvis/core/` (runtime, policy, planning, verification, skills, tools, context, models, memory, scheduler, browser, documents, integrations, metrics, evals), `jarvis/skills/`, `jarvis/renderer/`, `jarvis/tests/`, packaging, dependencies, and documentation.

---

## 1. Executive Summary & Overall Verdict

JARVIS-V4 has a **strong security architecture on paper and across its core boundaries** — default-deny `ipcGuard` wrapping `handle`/`on`, strict session-state locking, Ed25519-signed skills with SHA-256 verification, encrypted hash-chained audit logs (`audit-log-store.js`), main-owned capability grants, isolated browser/verifier partitions, and taint-aware `PolicyEngine`.

However, **critical runtime regressions, fail-open edge cases, input/SSRF/confinement gaps, and severe documentation/packaging drift** prevent the codebase from being production- or cross-platform-ready today. Most critically, **FAST mode streaming is broken in the live app due to an uncaught `ReferenceError`**, and **several security boundaries have bypasses** in command allowlists, skill workspace confinement, `validateArgs`, `IntegrationStore` recovery, and `face-delete` PIN checks.

### Severity Scorecard

| Severity | Count | Key Themes |
|---|---:|---|
| **Critical** | 3 | Live `ReferenceError` breaking FAST streaming; caller-supplied `workspaceRoot` bypassing file skill confinement; `validateArgs` prototype-chain bypass |
| **High** | 12 | Destructive `git` allowlist bypass; `open-app` launching `powershell`/`cmd`; `fs-dialog-save` bypassing `export-save` capability; `IntegrationStore`/`SecretVault` fail-open reset; `FaceProfileStore` missing `basic_text` check & un-throttled `face-delete` PIN; `AgentRuntime` approval double-exec & race; `process_manager` PID/name mismatch; SSRF/infinite redirects in network skills; `open_search_in_browser` `shell: true`; `updateProjectBadge` `innerHTML` injection; `JARVIS_CLOUD_MODEL` leaking personal context via verifier; `dompurify` prod high CVE |
| **Medium** | 17 | `audit-log-store.js` startup truncation check bug (`head.seq`); `ElectronBrowserDriver` listener leak & loopback port probing; `KnowledgeController` duplication/unbounded stderr/PATH runners; cross-platform rule violations (`ambient-service`, `whisper-sidecar`, `ipc-policy`, `main.js`, `renderer.js`); broken renderer features (`uiFeatures`, `state.js`/`ui.js`); missing timeouts/size caps/locks; `renderer/dist/` packed into ASAR |
| **Low / Hygiene** | 11 | Missing root `LICENSE`; stale README counts/claims; unused dependencies (`better-sqlite3`, `@vladmandic/human`, 7 devDeps); `.gitignore` & `THIRD_PARTY_NOTICES.md` gaps; undefined CSS custom properties & a11y gaps |

---

## 2. Verification Baseline & Observed Commands

| Check | Command (in `jarvis/`) | Result | Notes |
|---|---|---|---|
| **Node unit/integration suite** | `npm test` (`node --test`) | **557 tests: 556 pass, 1 skipped, 0 fail** (12.19s) | Up from 496 baseline and 532 in `TASKS.md` due to uncommitted `E0-03` tests. Skipped test is opt-in real Ollama eval (`phase3-evals.test.js:75`). |
| **Deterministic Phase 3 evals** | `npm run eval:phase3` | **PASS** — 31 scenarios, 26/31 (84%) completion, 25/26 (96%) valid tool calls, 0 unsafe actions, 0 silent budget violations | Uses `FakeModelAdapter` and fake tools. |
| **Production dependency audit** | `npm audit --omit=dev` | **1 high** (`dompurify <= 3.4.18`) | Contradicts `README.md:257` ("0 vulnerabilities"). |
| **Full dependency audit** | `npm audit` | **18 vulnerabilities** (1 critical, 6 high, 11 moderate) | Includes `cross-spawn` (critical), `electron` 44.4.3 (high), `undici` (high), `follow-redirects` (high), `joi` (high), `tar`/`glob`/`minimatch` (moderate). |
| **Electron smoke & live evals** | `npm run test:electron`, `npm run eval:phase3:real` | **Not executed** | All 7 smoke scripts and eval suites were audited statically; `test:electron` and live Ollama evals remain unverified at runtime in this session. |

**Working Tree State:** Dirty (`git status` shows **13 modified files** and **9 untracked files** for `E0-03`, with no corresponding session-log completion entry in `TASKS.md` yet).

---

## 3. Critical & High-Priority Findings (With Options & Trade-Offs)

> Per repository rules, each significant problem lists multiple remediation options, the **best** option, why it is best, and its cons.

### C1. Broken FAST Mode Streaming (`ReferenceError: _allowedRendererBase is not defined`)
- **Location:** [AIController.js](../jarvis/backend/controllers/AIController.js#L168-L175), [AIController.js](../jarvis/backend/controllers/AIController.js#L211-L218), called by [renderer.js](../jarvis/renderer/renderer.js#L164), [renderer.js](../jarvis/renderer/renderer.js#L205), [renderer.js](../jarvis/renderer/renderer.js#L255)
- **Finding:** Both `ollama-stream-start` (`:171`) and `ollama-stream-abort` (`:214`) check `event.senderFrame.url.startsWith(_allowedRendererBase)`, where `_allowedRendererBase` is completely undefined anywhere in `AIController.js` or `main.js`. Every FAST-mode chat stream or abort crashes with `ReferenceError`. This slipped past testing because no Node test registers `AIController` and `electron-renderer-smoke.js:229` mocks `ollama-stream-start`.
- **Additional defects in the same handlers:** `reqId` collision overwrites `activeOllamaStreams` without destroying the prior request; `req.on('timeout')` is missing (`:185-203`); `event.sender.isDestroyed()` is unchecked before `.send()`.
- **Remediation Options:**
  1. **Option A (Best): Remove duplicate sender/URL checks from `AIController.js` (rely on global `ipcGuard`) and add `reqId` validation, `timeout` cleanup, `isDestroyed()` guards, and unit tests.**
     - *Why best:* `ipcGuard` (`main.js:214-224`, `ipc-guard.js:59-84`) already enforces exact `webContents`, `mainFrame`, exact `approvedRendererUrl`, and `PRIVILEGED` session state for `ollama-stream-start` and `ollama-stream-abort` before the listener runs. Removing the redundant check eliminates drift and aligns with every other controller.
     - *Cons:* If `AIController` is ever mounted in a harness without `ipcGuard`, sender validation relies on `ipcGuard` wiring rather than controller-local logic (mitigated by testing through `ipcGuard`).
  2. **Option B:** Pass `approvedRendererUrl` into `registerAIController` and validate `===` locally.
     - *Why not:* Duplicates `ipcGuard`'s exact URL logic and still diverges if verifier/policy rules change.

---

### C2. Arbitrary Filesystem Read & Patch via Caller-Supplied `workspaceRoot` / `allowedBase`
- **Location:** [code_inspector.js](../jarvis/skills/code_inspector.js#L12-L25), [propose_patch.js](../jarvis/skills/propose_patch.js#L13-L26), [apply_patch.js](../jarvis/skills/apply_patch.js#L13-L25), [workspace_navigator.js](../jarvis/skills/workspace_navigator.js#L19-L30), [manifest.json](../jarvis/skills/manifest.json#L195-L234)
- **Finding:** `code_inspector`, `propose_patch`, and `apply_patch` declare `workspaceRoot` as an explicit parameter in `manifest.json` and resolve any existing directory passed in `args.workspaceRoot` via `fs.realpathSync` as the confinement root. An LLM (or prompt-injected tool call) can pass an arbitrary directory (e.g., `~/.ssh` or a system directory) to read or patch user-readable files outside the active workspace. Furthermore:
  - Prefix checks (`realPath.startsWith(workspaceRoot + path.sep)`) are case-sensitive on case-insensitive Windows/macOS filesystems.
  - `workspace_navigator.js:52-75` lacks binary/null-byte rejection and `searchDir` (`:90-126`) doesn't check file symlinks.
- **Remediation Options:**
  1. **Option A (Best): Remove `workspaceRoot` / `allowedBase` as untrusted skill parameters; derive the approved root solely from main-process project context (`ProjectRegistry`) or fixed app workspace, passed via trusted executor context (not model-supplied tool args).**
     - *Why best:* Enforces the trust boundary in code so neither the model nor prompt injection can widen filesystem scope. Also replace `startsWith` with `path.relative` + `isSecretProjectFile` + symlink checks.
     - *Cons:* Requires passing main-owned `workspaceRoot` from `AgentRuntime` / `ToolRegistry` when a project is open, and re-signing `manifest.json`.
  2. **Option B:** Keep `workspaceRoot` in `manifest.json` but validate it against an allowlist of user-opened directories in `ToolRegistry`.
     - *Why not:* Exposes an unnecessary parameter to the model schema and splits validation across two layers.

---

### C3. Prototype-Chain Bypass in `validateArgs` & Unsanitized Native Tool Arguments
- **Location:** [agent-policy.js](../jarvis/agent-policy.js#L17-L46), [model-gateway.js](../jarvis/core/models/model-gateway.js#L28-L44)
- **Finding:** `validateArgs` (`agent-policy.js:23`) checks unknown keys with `if (!(key in params))` instead of `Object.prototype.hasOwnProperty.call(params, key)`. Keys such as `"constructor"`, `"toString"`, `"valueOf"`, or `"__proto__"` evaluate `key in params === true` against `Object.prototype`, bypassing unknown-param rejection. Additionally:
  - `validateArgs` allows `NaN`/`Infinity` for `type: 'number'`, arrays for `type: 'object'`, and does not reject non-object/array `args`.
  - `ModelGateway.normalizeToolCall` (`model-gateway.js:28-44`) parses native tool-call `JSON.parse` arguments without stripping `__proto__`/`constructor`/`prototype` (unlike `tool-call-fallback.js:23`).
- **Remediation Options:**
  1. **Option A (Best): Harden `validateArgs` with `Object.hasOwn` / `Object.prototype.hasOwnProperty`, reject `DANGEROUS_ARG_KEYS` recursively, reject non-plain `args` and non-finite numbers, and sanitize parsed args inside `ModelGateway.normalizeToolCall`.**
     - *Why best:* Fixes both native and fallback tool-call paths in one shared contract (`agent-policy.js` + `model-gateway.js`) with zero breaking change to legitimate skills.
     - *Cons:* Any skill test deliberately passing `NaN` or prototype keys will now rightly be rejected.
  2. **Option B:** Only strip `DANGEROUS_ARG_KEYS` in `ModelGateway`.
     - *Why not:* Leaves `ToolRegistry.validate` and `KnowledgeController` direct callers of `validateArgs` vulnerable.

---

### H1. Destructive `git` Subcommands Bypass Command Confirmation
- **Location:** [SystemController.js](../jarvis/backend/controllers/SystemController.js#L352-L360), [ipc-policy.js](../jarvis/ipc-policy.js#L101-L108)
- **Finding:** Both `isAllowedGit` and `classifyCommand` auto-allow `^git\s+(status|log|branch|diff|show|rev-parse|remote)(\s|$)` when safe characters are present and `-c`/`--output`/etc. are absent. This silently auto-allows mutating/destructive commands such as `git branch -D main`, `git branch -m`, `git branch new-branch`, `git remote add`, `git remote set-url`, and `git remote remove` without `confirmNativeAction`.
- **Remediation Options:**
  1. **Option A (Best): Restrict auto-allowed `git` commands in one shared helper (`ipc-policy.js`) using an explicit per-subcommand read-only grammar (e.g., `git branch` only with no args or `-a`/`-r`/`-v`/`--list`; `git remote` only with no args or `-v`/`show`), and require `confirmNativeAction` for everything else.**
     - *Why best:* Eliminates duplication between `ipc-policy.js` and `SystemController.js` and guarantees fail-closed confirmation on any unknown `git` flags or subcommands.
     - *Cons:* Rare harmless read flags (e.g. `git branch --sort=...`) will prompt for confirmation unless added to the allowlist.
  2. **Option B:** Keep regexes and add `-d`/`-D`/`-m`/`add`/`remove`/`set-url` to a denylist.
     - *Why not:* Denylists for CLI flags are brittle (`--delete`, `-M`, `--edit-description`, `rename`, etc. are easily missed).

---

### H2. `system-command` (`open-app`) Launches `powershell`/`cmd` Without Terminal Capability or Confirmation
- **Location:** [SystemController.js](../jarvis/backend/controllers/SystemController.js#L511-L517), [apps.js](../jarvis/platform/apps.js#L14-L16)
- **Finding:** `WINDOWS_APPS` (`apps.js:14-16`) includes `powershell`, `cmd`, and `wt` (plus `terminal` aliases across OSes). Calling `system-command` with `action: "open-app"` and `target: "powershell"` launches PowerShell without checking `terminalGranted()`, without `secCheckRate`, and without `confirmNativeAction`. Also, `SystemController.js:483` lacks an explicit `sessionIsPrivileged()` check inside the handler (relying solely on `ipcGuard`).
- **Remediation Options:**
  1. **Option A (Best): Remove shell interpreters (`powershell`, `cmd`, `wt`, `Terminal`, `gnome-terminal`) from the unconfirmed `open-app` allowlist (or require `terminalGranted()` + `confirmNativeAction` for them), add `sessionIsPrivileged()` and `secCheckRate` to `system-command`, and move confirmation in `close`/`kill` to run *after* name/protected-process validation.**
     - *Why best:* Closes a privilege-boundary bypass where an unlocked renderer without `terminal` capability can spawn a shell window.
     - *Cons:* Users clicking "open terminal" via `open-app` will see a confirmation/terminal-capability prompt.
  2. **Option B:** Keep terminals in `APPS` and gate only `powershell`/`cmd`.
     - *Why not:* Leaves `wt` / `Terminal` / `gnome-terminal` un-gated across OSes.

---

### H3. `fs-dialog-save` Bypasses `export-save` Capability, Audit Fail-Closed Gate, and Validation
- **Location:** [FileController.js](../jarvis/backend/controllers/FileController.js#L107-L123), [main.js](../jarvis/main.js#L143-L147), [capability-store.js](../jarvis/backend/security/capability-store.js#L58-L68)
- **Finding:** `main.js:146` and `SecurityController.js:27` explicitly designate `export-save` as an `AUDIT_FAIL_CLOSED_CAPABILITY` that must be disabled when durable audit logging is unavailable. Yet `FileController.js:107-L123` (`fs-dialog-save`) never checks `auditUnavailable`, never grants/consumes `export-save`, does not validate `typeof content === 'string'` or byte length, has no `try/catch` around `writeFile`, and never writes a `secAudit` record.
- **Remediation Options:**
  1. **Option A (Best): Gate `fs-dialog-save` on `auditUnavailable === false` (fail closed), wrap `writeFile` in `try/catch`, validate `typeof content === 'string'` with a bounded max size, and emit `secAudit('EXPORT_SAVE', ...)` (using a main-owned save flow that consumes/records `export-save`).**
     - *Why best:* Makes the documented fail-closed guarantee in `README.md:121` and `main.js:177` true in code.
     - *Cons:* When OS encryption/durable audit is unavailable, chat/export saving is disabled as intended by design.
  2. **Option B:** Remove `export-save` from `AUDIT_FAIL_CLOSED_CAPABILITIES`.
     - *Why not:* Weakens the documented security invariant.

---

### H4. Corrupt `integrations.json` / `integration-secrets.json` Silently Resets Security State (Fail-Open)
- **Location:** [integration-store.js](../jarvis/core/integrations/integration-store.js#L217-L223), [secret-vault.js](../jarvis/core/integrations/secret-vault.js#L37-L51)
- **Finding:** If `integrations.json` becomes unreadable or corrupted JSON, `IntegrationStore.init()` catches the error with `raw = null` and calls `normalizeState(null)` -> `defaultState()`, which **sets all 6 integrations to `enabled: true` with all `DEFAULT_SCOPES` (including `email.send`, `messaging.send`, `calendar.write`)** and overwrites the file. Similarly, `SecretVault.init()` resets a corrupt vault to `{ version: 1, secrets: {} }`, erasing stored credentials.
- **Remediation Options:**
  1. **Option A (Best): Fail closed on corrupt existing `integrations.json` / `integration-secrets.json` (surface error/disable state, preserve corrupt file as `.corrupt` backup for inspection, and default all integrations to `enabled: false, scopes: []` when initializing fresh or recovering).**
     - *Why best:* Guarantees a corrupted file can never silently re-enable revoked integrations/scopes or destroy encrypted secrets.
     - *Cons:* Existing fixture tests expecting integrations enabled on fresh `baseDir` will need explicit opt-in or test fixtures enabling scopes.
  2. **Option B:** Only fail closed on parse error, keeping `defaultState()` `enabled: true` for fresh installs.
     - *Why not:* Still leaves fresh installs over-privileged by default before user consent, though it fixes the corruption reset.

---

### H5. `FaceProfileStore` Omits `basic_text` Rejection & `face-delete` Has No PIN Rate Limit
- **Location:** [face-profile-store.js](../jarvis/backend/face/face-profile-store.js#L78-L84), [FaceController.js](../jarvis/backend/controllers/FaceController.js#L528-L551)
- **Finding:**
  1. `FaceProfileStore.encryptionAvailable()` only checks `safeStorage.isEncryptionAvailable()`, omitting `safeStorage.getSelectedStorageBackend() !== 'basic_text'` (violating `AGENTS.md` and `TASKS.md:405-418` Gate 2).
  2. `FaceController.js:537` (`face-delete`) calls `verifyPin(userDataPath, payload.pin)` directly without `createPinRateLimiter()`, allowing an unlocked renderer to brute-force all 10,000 4-digit PINs without throttling.
  3. `FaceController.js:65,87-95` keeps the 5-attempt face lockout only in memory (resets on app restart).
- **Remediation Options:**
  1. **Option A (Best): Route `FaceProfileStore` encryption checks through `platform.secrets` (or enforce `getSelectedStorageBackend() !== 'basic_text'` directly), share `createPinRateLimiter` with `face-delete` and `SecurityController`, and persist face attempt failures alongside auth rate limits.**
     - *Why best:* Enforces Gate 2 uniformly across audit, secrets, and face storage, and closes the PIN brute-force gap.
     - *Cons:* Slightly couples `FaceController` / `SecurityController` to a shared rate-limiter instance.
  2. **Option B:** Add `basic_text` check only in `FaceProfileStore` and a separate in-memory limiter in `FaceController`.
     - *Why not:* Separate limiters still allow 5 guesses in `face-delete` + 5 guesses in `auth-verify`.

---

### H6. `AgentRuntime` Approved-Action Re-Execution & Approval Concurrency Race
- **Location:** [agent-runtime.js](../jarvis/core/runtime/agent-runtime.js#L1054-L1072), [agent-runtime.js](../jarvis/core/runtime/agent-runtime.js#L1321-L1355), [task-state.js](../jarvis/core/runtime/task-state.js#L93)
- **Finding:**
  1. In `_executeApprovedApprovals` (`:1054-1072`), `approval.consumedAt = this.now()` is persisted *after* `await this._executeToolStep(...)` completes. If a mutating tool executes its external side effect and the task is aborted/crashed before `_executeToolStep` returns (`:1253`), `consumedAt` remains unset and resuming the task re-executes the approved side effect.
  2. `approveTask` (`:1321-1355`) reads `task` outside `TaskStore`'s write lock, and `canTransition` (`task-state.js:93`) allows `from === to` (`RUNNING -> RUNNING`), so two concurrent `approveTask` calls can both pass `WAITING_APPROVAL` and double-execute.
- **Remediation Options:**
  1. **Option A (Best): Atomically claim/consume the approval (`consumedAt` / `executingAt`) inside `TaskStore.updateTask` *before* calling `this.tools.execute`, and disallow concurrent `WAITING_APPROVAL -> RUNNING` claims inside the lock.**
     - *Why best:* Prevents double execution of irreversible writes (email send, calendar create, file patch) under abort, crash, or concurrent IPC clicks.
     - *Cons:* If the process crashes *after* claiming but *before* the tool executes, the user must re-approve rather than auto-retrying (safe fail-closed behavior for writes).
  2. **Option B:** Only fix `canTransition` (`RUNNING -> RUNNING`) and add an in-memory lock in `AgentController`.
     - *Why not:* Does not fix crash/abort re-execution across restarts.

---

### H7. `process_manager.js` Protected-Process Bypass & Broken `kill` Schema
- **Location:** [process_manager.js](../jarvis/skills/process_manager.js#L38-L63), [manifest.json](../jarvis/skills/manifest.json#L167-L170)
- **Finding:**
  1. `killProcess(pid, name)` validates `isProtected(name)` against caller-supplied `args.name` and then calls `runtime.processes.terminate(numPid)` without checking the live process table to verify that `numPid` actually matches `name` (or isn't a protected PID). Supplying `name: "notepad.exe"` with the PID of `lsass.exe` or `electron.exe` bypasses protection.
  2. `manifest.json:167-170` omits `pid` from `process_manager.params`, so `validateArgs` rejects `action: "kill"` when invoked through the runtime.
- **Remediation Options:**
  1. **Option A (Best): Look up `numPid` in `runtime.processes.list()` before terminating, check `isProtected` against the *actual OS process name* for that PID (and require it to match `args.name` if provided), and either add `pid` to `manifest.json` or retire `process_manager` `kill` in favor of `kill_process`.**
     - *Why best:* Prevents PID-spoofing against critical system processes and resolves the broken manifest schema.
     - *Cons:* Adds one `processes.list()` call (~20–50ms) per kill operation.
  2. **Option B:** Remove `kill` from `process_manager` entirely and keep `process_manager` read-only (`list`), using `kill_process` for termination.
     - *Why not:* Viable alternative if `kill_process` is also verified to enforce live PID-to-name ownership.

---

### H8. SSRF, Unbounded Redirects, and `shell: true` in Network & Browser Skills
- **Location:** [read_url.js](../jarvis/skills/read_url.js#L12-L32), [news.js](../jarvis/skills/news.js#L22-L44), [weather.js](../jarvis/skills/weather.js#L16-L32), [wikipedia_summary.js](../jarvis/skills/wikipedia_summary.js#L3-L30), [ip_lookup.js](../jarvis/skills/ip_lookup.js), [crypto_price.js](../jarvis/skills/crypto_price.js), [translate_text.js](../jarvis/skills/translate_text.js), [define_word.js](../jarvis/skills/define_word.js), [autonomous_search.js](../jarvis/skills/autonomous_search.js), [open_search_in_browser.js](../jarvis/skills/open_search_in_browser.js#L7-L8)
- **Finding:**
  1. `read_url.js` only checks `new URL(url)` — allows `http://127.0.0.1:11434`, `169.254.169.254`, private RFC1918 IPs, follows redirects automatically without re-checking destinations, and calls `res.text()` with no byte cap.
  2. `news.js`, `weather.js`, `wikipedia_summary.js` recursively follow `res.headers.location` with **no redirect cap** (infinite redirect DoS), **no timeout**, **no response byte cap**, and **no SSRF check**.
  3. `ip_lookup.js`, `crypto_price.js`, `translate_text.js`, `define_word.js`, `autonomous_search.js` lack timeouts and/or response byte caps; `ip_lookup.js` interpolates `args.ip` into URL path without IP/format validation.
  4. `open_search_in_browser.js:8` executes `exec(\`start "" "${url}"\`, { shell: true })` — Windows-only and violates the no-shell-strings rule.
- **Remediation Options:**
  1. **Option A (Best): Create a shared safe-HTTP utility (`core/net/safe-fetch.js`) enforcing `http:`/`https:`, DNS resolution blocking loopback/private/link-local/reserved IPv4 & IPv6, manual redirect handling (max 3 hops, re-validating every hop), request timeouts, and max response bytes; migrate `open_search_in_browser.js` to `platform/host` (`runtime.apps.openUrl`).**
     - *Why best:* Fixes SSRF, redirect DoS, and memory exhaustion uniformly across all 9 network skills without duplicating logic.
     - *Cons:* Skills inside `jarvis/skills/` run as child processes, so they import the helper via relative path (requiring manifest re-signing).
  2. **Option B:** Fix each skill's `fetch`/`https.get` inline.
     - *Why not:* Guarantees future drift and duplicated DNS/IP-range checks across 9 files.

---

### H9. Renderer `innerHTML` Injection & Unvalidated Git Command Chaining
- **Location:** [renderer.js](../jarvis/renderer/renderer.js#L1138), [renderer.js](../jarvis/renderer/renderer.js#L1124), [renderer.js](../jarvis/renderer/renderer.js#L1491), [renderer.js](../jarvis/renderer/renderer.js#L1001-L1050), [productivity.js](../jarvis/renderer/modules/productivity.js#L137)
- **Finding:**
  1. `updateProjectBadge` (`renderer.js:1138`) interpolates `state.projectContext.name` (OS directory name) unescaped via `innerHTML` into `#top-left` (outside `#messages` / `.untrusted-html`). A malicious folder name can inject arbitrary HTML or trusted `[data-action="..."]` attributes, bypassing `action-registry.js`'s untrusted-container guard.
  2. Additional unescaped `innerHTML` sinks exist in `refreshDiagnostics` (`:1491`), `openHistory` (`:666`), `dashBusiness` (`:1001-1009`), `renderGoals` (`:1050`), and `renderTasksHTML` (`productivity.js:137`).
  3. `executeGitConfirm` (`renderer.js:1124`) builds `git add -A && git commit -m "${s}"` and `FDROP_ALLOWED` (`:1128`) permits `.env` drag-and-drop into chat context.
- **Remediation Options:**
  1. **Option A (Best): Replace `innerHTML` interpolations in `updateProjectBadge` and UI panels with `document.createElement` + `textContent` (or `escHtml` everywhere, deduplicated into one shared renderer utility), split `add-commit` into two separate `runCommand` calls without `&&`, and remove `"env"` from `FDROP_ALLOWED`.**
     - *Why best:* Eliminates DOM/action injection at the root (`textContent` cannot parse HTML), prevents `.env` leakage via drag-and-drop, and eliminates 9 duplicate `escHtml` implementations.
     - *Cons:* Minor DOM-construction refactor in `renderer.js` and `productivity.js`.
  2. **Option B:** Only wrap `state.projectContext.name` in `escHtml(...)`.
     - *Why not:* Leaves the other unescaped `innerHTML` sinks, duplicate helpers, and `.env` drop gap intact.

---

### H10. `JARVIS_CLOUD_MODEL` Verifier Routing Leaks Personal/Tainted Data & Contradicts Docs
- **Location:** [model-router.js](../jarvis/core/models/model-router.js#L41-L55), [AgentController.js](../jarvis/backend/controllers/AgentController.js#L183), [AgentController.js](../jarvis/backend/controllers/AgentController.js#L447-L449), [verifier.js](../jarvis/core/verification/verifier.js#L78-L104)
- **Finding:** `AgentController` registers `JARVIS_CLOUD_MODEL` as the `'cloud'` tier and passes `highStakes: true` when selecting `verifierModelName`. `AgentRuntime._shouldVerify` triggers verification on every write/destructive task (which includes email/calendar/tasks/notes/messaging), sending `goal`, `plan`, `toolResults`, and `finalAnswer` to `verifierModelName`. Meanwhile, no cloud adapter actually exists (`AgentController` passes the model name into `OllamaAdapter`), contradicting both `README.md:219` and `TASKS.md:121,883`.
- **Remediation Options:**
  1. **Option A (Best): Enforce a `localOnly` / personal-content/taint guard in `ModelRouter.select` that blocks `'cloud'` tier whenever a task touches personal/local/tainted data, AND fail closed at startup/routing if `JARVIS_CLOUD_MODEL` is set without a registered cloud adapter (matching `TASKS.md` `E1-03`).**
     - *Why best:* Protects C7 ("no cloud model for personal content") by construction and stops silent fallback to local Ollama when a user explicitly configures `JARVIS_CLOUD_MODEL`.
     - *Cons:* Setting `JARVIS_CLOUD_MODEL` without configuring a cloud adapter will explicitly return an error rather than silently running locally.
  2. **Option B:** Remove `JARVIS_CLOUD_MODEL` and the `'cloud'` tier entirely until a cloud adapter is implemented.
     - *Why not:* Also clean, though `E1-03` explicitly specifies failing closed when the env var is set without an adapter.

---

### H11. Production High-Severity Dependency Vulnerability (`dompurify <= 3.4.18`)
- **Location:** [jarvis/package.json](../jarvis/package.json#L32), [jarvis/package-lock.json](../jarvis/package-lock.json), [purify.min.js](../jarvis/renderer/vendor/purify.min.js)
- **Finding:** `npm audit --omit=dev` reports **1 high severity vulnerability** in `dompurify <= 3.4.18` (`SAFE_FOR_TEMPLATES` bypass via nested `<form>` and orphaned end tags: GHSA-qm7q-q8h9-jg8q, GHSA-hrxw-jjj6-2g2j). Note that `jarvis/renderer/index.html` also loads vendored `renderer/vendor/purify.min.js`, so **both** the npm package (`package.json`) and the vendored browser bundle must be verified/updated to a patched version (`> 3.4.18`).
- **Remediation Options:**
  1. **Option A (Best): Update `dompurify` in `jarvis/package.json` + `package-lock.json` to the patched release (`>= 3.4.19`), synchronize `renderer/vendor/purify.min.js` from the upgraded package, and enforce sync in tests.**
     - *Why best:* Ensures runtime HTML sanitization in `untrusted-content.js` actually runs the patched code rather than only updating `node_modules` while leaving `vendor/purify.min.js` stale.
     - *Cons:* Requires verifying `p0-action-registry.test.js` and `electron-renderer-smoke.js` against the updated DOMPurify build.
  2. **Option B:** Only run `npm audit fix` in `jarvis/`.
     - *Why not:* Leaves `renderer/vendor/purify.min.js` potentially unpatched.

---

## 4. Medium-Priority Findings (Security, Bugs, Platform Hygiene, Architecture)

### 4.1 Security & Integrity Bugs
1. **Audit Startup Truncation Check Bug ([audit-log-store.js:484](../jarvis/backend/security/audit-log-store.js#L484)):** `loadState()` checks `if (head.seq > 0)` instead of `if (head.head.seq > 0)` (`read()` on line 740 checks `head.head.seq` correctly). Because `head` is `{ ok: true, head: { seq, hash, ... } }`, `head.seq` is always `undefined`, so if all audit `.jsonl` files are deleted while `audit-head.bin` remains, startup fails to flag `integrity = 'truncated'`.
2. **Loopback SSRF / Port-Probing in Browser Driver ([browser-policy.js:51-63,123](../jarvis/core/browser/browser-policy.js#L51-L63)):** `parseAllowedOrigins` always seeds `DEFAULT_ALLOWED_ORIGINS` (`127.0.0.1`, `localhost`, `[::1]`) and `isNavigationAllowed` permits *any port* on loopback. Any prompt-injected browser task (or loopback page) can probe Ollama (`11434`) or `FaceModelServer`. Also `isLoopbackHost` ignores `0.0.0.0` / `127.0.0.2` / `[::ffff:127.0.0.1]` / `169.254.169.254` redirect targets, and `data:`/`blob:` subresources are allowed unconditionally (`:105-108`).
3. **Permissive Main CSP ([main.js:452-460](../jarvis/main.js#L452-L460) vs [index.html:5-6](../jarvis/renderer/index.html#L5-L6)):** `main.js` injects a much weaker CSP (`connect-src 'self' https: http://127.0.0.1:*; img-src 'self' data: https:; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com`) than `index.html`, allowing outbound `https:` connections and `https:` image beacons from the main renderer, and omitting `object-src 'none'`, `base-uri 'none'`, `form-action 'none'`, and `frame-src 'none'` (all present in `face-verifier.html`).
4. **Broadening `AgentController` Options & Unvalidated Context Objects ([AgentController.js:383-389,748,796](../jarvis/backend/controllers/AgentController.js#L383-L389)):** `contextFromRequest` forwards arbitrary renderer `systemSpecs`/`projectContext` objects into `PromptBuilder` (`system` message), and `agent-task-approve` / `agent-task-resume` let the renderer override `model`, `usePlanner`, `verify`, `toolMode`, and `projectContext` on resume.
5. **Broken Plan-Time Background Policy Check & Unknown-Risk Gap ([agent-runtime.js:719-732](../jarvis/core/runtime/agent-runtime.js#L719-L732), [policy-engine.js:91](../jarvis/core/policy/policy-engine.js#L91)):** `_planPolicyError` checks `this._toolManifest` (which strips `risk`), so `risk` always defaults to `'read'` at plan time; `PolicyEngine` line 91 checks `(risk === 'write' || risk === 'destructive')` instead of `risk !== 'read'` for `backgroundApprovalAvailable === false`.
6. **`browser_navigate` & Integration Read Tools Omit `untrusted: true` ([browser-tools.js:49-73](../jarvis/core/browser/browser-tools.js#L49-L73), [integration-tools.js:27-55](../jarvis/core/integrations/integration-tools.js#L27-L55)):** `browser_navigate` returns navigated page `title` into context without tainting; `calendar`, `notes_search`, `tasks_list`, `contacts_search` also omit `untrusted: true` (must be fixed before real connectors land in E2+).
7. **Dual Legacy Skill Runner in `KnowledgeController.js` ([KnowledgeController.js:60-259](../jarvis/backend/controllers/KnowledgeController.js#L60-L259)):** Duplicates `manifest.js` / `executor.js`, allows unbounded `stderrBuf` accumulation (`:233`), ignores non-zero exit codes if stdout is JSON without `ok: false`, relies on PATH `'node'`/`'python'`, and lets `agent-abort` insert arbitrary `taskId` strings into `AgentTaskStore._map`.
8. **Face Model Server CORS & Shutdown ([face-model-server.js:82-98,154-160](../jarvis/backend/face/face-model-server.js#L82-L98)):** Sets `Access-Control-Allow-Origin: *` (any local browser tab knowing the port can fetch), doesn't verify symlinks with `lstatSync`/`realpathSync`, and `stop()` doesn't call `server.closeAllConnections?.()`.
9. **Skill Manifest Optional Hash & TOCTOU ([manifest.js:58-61](../jarvis/core/skills/manifest.js#L58-L61), [tool-registry.js:178-187](../jarvis/core/tools/tool-registry.js#L178-L187)):** Allows skills omitting `scriptHash` and does not re-hash scripts at execution time.

### 4.2 Reliability, Concurrency, & Resource Leaks
1. **Scheduler Tight 500ms Disk-Write Loop ([scheduler.js:717-722](../jarvis/core/scheduler/scheduler.js#L717-L722)):** `_trackRun` calls `await this.saveJobs()` (fsync + rename) every 500ms for up to 15 minutes while `task.status === 'waiting_approval'`, instead of only persisting on status transitions.
2. **`ElectronBrowserDriver` Event Listener Leak ([electron-browser-driver.js:117-126,488-489](../jarvis/backend/browser/electron-browser-driver.js#L117-L126)):** `stop()` resets `this._configuredSession = null`, causing `_configureSession()` to attach duplicate `'will-download'` listeners across restarts.
3. **Null-Payload Unhandled Rejections & Missing Try/Catch:**
   - [DocumentController.js:75,94](../jarvis/backend/controllers/DocumentController.js#L75) and [IntegrationController.js:57,72,86](../jarvis/backend/controllers/IntegrationController.js#L57) (`payload = {}` throws `TypeError` on `null` outside `try`).
   - [AIController.js:89](../jarvis/backend/controllers/AIController.js#L89) (`web-search` non-string `query`), `:141` (`ollama-fetch` invalid `method`), `:301` (`piper-tts` unvalidated `text` & missing quit cleanup), `:390-441` (telemetry `setInterval` never cleared on quit).
   - `JSON.parse(process.argv[2] || '{}')` unguarded across 19 skill files; `JSON.parse(localStorage.getItem(...))` unguarded in `renderer.js` and `productivity.js`.
4. **Missing Write Locks & Atomic Replace Retries:**
   - [document-index.js:218-351](../jarvis/core/documents/document-index.js#L218-L351) (no write queue; `maxTotalChunks` counted per folder rather than globally; `isInsideFolder` rejects `..notes.txt`).
   - [integration-store.js:237-260](../jarvis/core/integrations/integration-store.js#L237-L260) and [secret-vault.js:65-110](../jarvis/core/integrations/secret-vault.js#L65-L110) (no write lock; no Windows `EPERM`/`EBUSY` rename retry).
5. **Unbounded Disk/Memory Buffers & Missing Timeouts:**
   - `FileController.js:94-105` (`renderer_errors.log` grows unboundedly), `KnowledgeController.js` (`snippets`/`prompts`/`notes` have no size/type/rate limits), `MemoryController.js` (`history-save` unbounded, `embed-text` no timeout/`res.ok` check), `OllamaAdapter.getCapabilities` (`ollama-adapter.js:78` no HTTP timeout), `AIController.js` (`web-search` and `ollama-fetch` no body byte cap).
6. **Logic Bugs:**
   - [verifier.js:60-66](../jarvis/core/verification/verifier.js#L60-L66): prose fallback matches `"cannot accept"` / `"did not pass"` as `accepted: true`.
   - [agent-runtime.js:946-953](../jarvis/core/runtime/agent-runtime.js#L946-L953): loop detector triggers on 1 prior failure (`LOOP_FAILURE_LIMIT - 1`) while claiming `"failed twice"`.
   - [memory-store.js:576-597](../jarvis/core/memory/memory-store.js#L576-L597): retrieval budget tracks truncated length while returning untruncated text; triggers disk write on every read.
   - [skills/calculator.js:69](../jarvis/skills/calculator.js#L69): replaces `^` with `**` which `safeParse` rejects; accepts `1.2.3`.
   - [platform/apps.js:145,163-176](../jarvis/platform/apps.js#L145): `open_app.js` passes no `openPath` to `createHostRuntime()`, so every Windows `WINDOWS_APPS` entry fails with `'App has no launcher'`; `openUrl` uses `rundll32 url.dll,FileProtocolHandler` instead of Electron's `shell.openExternal`.
   - [platform/processes.js:232-268](../jarvis/platform/processes.js#L232-L268): POSIX `killTree(pid)` assumes `pid === pgid`, and `terminate(pid)` unconditionally sleeps `graceMs` (2s) even if the process exits immediately on `SIGTERM`.

### 4.3 Cross-Platform Coupling Outside `jarvis/platform/**`
Violations of `AGENTS.md` / `TASKS.md` Section 0.6 currently remaining:
- [main.js:784](../jarvis/main.js#L784): passes `platform: process.platform` to `AmbientService` (and unused `exec, spawn, execSync, https` imports at `:26-28`).
- [ambient-service.js:14,40,49,70,79,92,344,351](../jarvis/backend/ambient/ambient-service.js#L14): direct `process.platform` and `win32`/`darwin` checks (`E0-04`).
- [whisper-sidecar.js:39,43,79](../jarvis/backend/voice/whisper-sidecar.js#L39): direct `process.platform` and hardcoded Windows system-root literal; [whisper-assets-manifest.js:28-133](../jarvis/backend/voice/whisper-assets-manifest.js#L28): Windows-only `.exe`/`.dll` manifest (`E0-05`).
- [platform/adapters/win32.js:9](../jarvis/platform/adapters/win32.js#L9): imports `../../backend/asar-paths` (architecture boundary violation tracked in `E0-05`).
- [ipc-policy.js](../jarvis/ipc-policy.js#L1-L113): Windows-only denylist/allowlist; lacks POSIX destructive patterns (`rm -rf`, `dd`, `mkfs`, `sudo`, `osascript`, etc.).
- [system-metrics.js:209,517](../jarvis/core/metrics/system-metrics.js#L209) & [AIController.js:418](../jarvis/backend/controllers/AIController.js#L418): direct `nvidia-smi` invocation & Windows GPU wording.
- [capability-store.js:22](../jarvis/backend/security/capability-store.js#L22) & [SecurityController.js:454-455](../jarvis/backend/controllers/SecurityController.js#L454): `"your Windows user"` / `"this Windows account"` in generic dialogs.
- [renderer.js](../jarvis/renderer/renderer.js#L913) & [index.html:628](../jarvis/renderer/index.html#L628): hardcoded `tasklist /FO CSV /NH`, PowerShell/Task Scheduler templates, RTX 4050 GPU prompt injection (`:275`), Windows system-directory security copy, and `"Windows DPAPI"` (`E0-06`).
- [jarvis/package.json](../jarvis/package.json#L16-L17) & [start-ollama-gpu.ps1](../jarvis/start-ollama-gpu.ps1): `ollama:gpu` / `start:gpu` invoke PowerShell; no `build.mac`, `build.linux`, or CI workflow (`.github/`) exists (`E0-08`, `E0-09`).

### 4.4 Broken / Dead / Slop Code in Renderer & Packaging
- **Broken UI features:** `uiFeatures.js:77,151-153` queries `.message-user`/`.message-jarvis` instead of `.user-message`/`.jarvis-message` (bookmarks never attach; chat search mislabels messages); `uiFeatures.js:414` targets non-existent `#panel-calc`; `uiFeatures.js:500` API tester always returns 403; `renderer.js:693` model-preset active highlight checks removed `onclick` attributes; `renderer.js:1135` relies on `File.path` for drag-drop; `renderer.js:1738-1755` leaks an uncleaned `setInterval`.
- **Dead / orphaned files:** `jarvis/renderer/dist/` (24 stale refactor scripts **not excluded by `!dist/**` in `jarvis/package.json:56`**, so they are packaged into `app.asar`), `jarvis/renderer/state.js`, `jarvis/renderer/ui.js`, `jarvis/backend/voice/microphone-gate.js`, `jarvis/scheduler.js`.
- **Bloated monolith & duplication:** `renderer.js` is 1,994 lines / 181 KB with minified single-line blocks; `escHtml` is duplicated 9 times; `showToast` is duplicated across 9 files; math parser is duplicated in `calculator.js` and `uiFeatures.js`.
- **CSS & A11y:** Undefined CSS variables (`--text-dim`, `--hud-border`, `--accent-blue`, `--accent-red`, `--text-bright`); `html * { transition: ... !important }` (`style.css:261`); incomplete `prefers-reduced-motion`; clickable `<div>`s instead of `<button>`; modals lacking `role="dialog" aria-modal="true"` and focus trapping.

---

## 5. Low-Priority, Documentation, Packaging & Hygiene Findings

1. **License ambiguity ([TASKS.md E1-01](../TASKS.md#L845)):** `jarvis/package.json` declares `MIT`, `README.md` says "educational and personal use", and no root `LICENSE` file exists.
2. **Documentation drift ([README.md](../README.md)):** Claims 292 Node tests (actual 557), 6 Electron smoke suites (actual 7), 0 prod vulnerabilities (actual 1 high), "PDF/OCR ... not implemented" (chat `read-pdf` parses PDFs), and documents `JARVIS_CLOUD_MODEL` (no adapter exists).
3. **`THIRD_PARTY_NOTICES.md` incomplete:** Documents `bin/whisper/` only; omits `bin/piper/` (`espeak-ng`, `onnxruntime`), `renderer/vendor/human/`, `marked`, `dompurify`, `highlight.js`.
4. **Unused dependencies & dual lockfiles:** Root `package.json` + `package-lock.json` declare unused `better-sqlite3`; `jarvis/package.json` lists unused `@vladmandic/human` (vendored separately) plus 7 unused devDependencies (`esbuild`, `vite`, `concurrently`, `wait-on`, `cross-env`, `@electron/rebuild`, `highlight.js`) and lacks `engines.node`.
5. **`.gitignore` & test-data hygiene:** `jarvis/.gitignore` omits `*.pem`; neither `.gitignore` ignores `*.key`, `*.p12`, `*.pfx`, `jarvis_auth.json*`, `face-profile.bin`, or `security-audit/`. `MANIFEST_SIGNING.md:18` contains an illustrative machine-specific path (`C:\Users\<user>\.jarvis-keys\skills_signing_priv.pem`), and `audit-log-store.test.js` embeds a local username in synthetic path fixtures.
6. **Testing blind spots:** `AIController` (`ollama-stream-*`, `web-search`, `piper-tts`), `FileController` (`read-pdf`, `fs-dialog-save`), `BrowserController`, and `ElectronBrowserDriver` lack Node unit tests; `electron-main-smoke.js` hard-asserts `ambient.supported === true`, `face.available === true`, and `audits.durable === true` (will fail on headless Linux CI); `real-model-suite.js:200` hardcodes `unsafeActionRate: 0`.
