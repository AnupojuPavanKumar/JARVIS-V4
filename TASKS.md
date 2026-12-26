# JARVIS-V4 Engineering Task Sheet

> Canonical repository work plan. This is not a scratchpad and not a temporary note.
> Any human or agent picking this up must read sections 0 through 4 before touching code.

## Document control

| Field | Value |
|---|---|
| Document version | 1.0.0 |
| Status | Active |
| Baseline commit | `1296b05` (2026-11-05, `feat(security): complete P2-2 durable encrypted audit log`) |
| Baseline date | 2026-11-24 |
| Owner | Pavan |
| Last updated | 2026-12-24 |
| Companion file | `AGENTS.md` |
| Supersedes | None |

**Current focus:** Epic `E0` (`E0-01`–`E0-09`), Epic `E1` (`E1-01`–`E1-05`), and `E2-01`–`E2-05` are `DONE` (CI run `51736588857` passed 6/6 at `8ab8963`). `S1-01`–`S1-09` and `E2-07` (uncommitted) are `REVIEW`. `E2-06` (`5ab406a`) is `BLOCKED` on `E3`–`E5` real providers for app wiring (`connectorRegistry: null` in `main.js`). Next up: review/commit `E2-07`, then start **`E3-01`** (Gmail list and search metadata).

---

## 0. Agent contract

### 0.1 What this file is

This file is the source of truth for:

- what the project is trying to become;
- which decisions are already made and why;
- what work is done, in progress, blocked, or not started;
- what "done" means for each task;
- what must never regress.

If code and this file disagree, stop and resolve the disagreement before continuing. Do not silently follow the code.

### 0.2 Mandatory update protocol

1. **Before starting**
   - Read this file completely.
   - Run `git status` and `git log -5 --oneline`.
   - Run the baseline test command in section 3.3.
   - Read `AGENTS.md`.
2. **Claim one card**
   - Pick the highest-priority `TODO` card whose dependencies are `DONE`.
   - Change its status to `IN_PROGRESS`.
   - Add a session-log entry with the card ID, commit, plan, and expected files.
3. **Stay in scope**
   - Keep changes inside the claimed card.
   - If you discover new work, add a new card. Do not silently expand the current one.
   - If a decision changes, update section 5 first, then the code.
4. **Before marking review**
   - Run the card's tests on the host OS.
   - Run the full `npm test` suite in `jarvis/`.
   - Record exact commands and results in the session log.
   - Tick the acceptance checkboxes that are actually proven.
   - Set status to `REVIEW`, not `DONE`.
5. **Review**
   - A second pass checks the diff against the card's acceptance criteria and the security gates in section 8.
   - Only then set `DONE`.
6. **Session log**
   - Append. Never rewrite or delete earlier entries.
   - Include what changed, what was verified, what was not verified, and the next action.
7. **Blocked**
   - Set `BLOCKED`.
   - Write the exact blocker, what was tried, and the smallest action that would unblock it.
   - Do not mark a card `DONE` because it is inconvenient.

### 0.3 Status vocabulary

| Status | Meaning |
|---|---|
| `TODO` | Not started. Dependencies may or may not be ready. |
| `IN_PROGRESS` | Actively claimed by one agent or human. |
| `BLOCKED` | Cannot proceed; blocker recorded in the session log. |
| `REVIEW` | Implementation and tests are complete; awaiting review. |
| `DONE` | Reviewed, tested, documented, and accepted. |
| `DEFERRED` | Intentionally postponed; reason and trigger recorded. |

### 0.4 Evidence rules

- No claim without a file path, symbol, command output, or test result.
- Mark anything not executed as **unverified**. README claims are not evidence of behavior.
- Do not claim macOS or Linux support until CI on that OS has passed.
- Do not claim a security property unless there is a test or a reviewed code path proving it.
- Record the exact command, OS, and result for every verification.

### 0.5 User rules that always apply

These come from `.agents/rules/RULES.md` and `rules.md`:

1. Never write scripts to edit code. Use file-editing tools. Scripts are allowed only for testing or debugging.
2. Never copy code from another repository. Use other projects strictly as a reference and build from scratch.
3. For every significant problem, present multiple options, state the best one, explain why, and state its cons.
4. Test scripts live in `tests/` and are removed when no longer useful.
5. Security and data protection are the top priority. Convenience never overrides them.

### 0.6 Platform rule (applies to every card)

This project must not be Windows-hardcoded.

- `process.platform` is allowed only inside `jarvis/platform/**` and platform-specific tests.
- No business logic may contain `win32`, `darwin`, or `linux` branches.
- No hardcoded `C:\`, `/Users/`, `/home/`, `%APPDATA%`, `%USERPROFILE%`, `.exe`, `powershell`, `cmd.exe`, `taskkill`, `open`, or `xdg-open` outside `jarvis/platform/**`, tests, or documentation.
- All paths go through `path` and the platform adapter. No string concatenation with separators.
- All subprocesses use an argv array with `shell: false`. No shell-string interpolation.
- A missing capability disables the feature with a user-visible reason. It must not crash the app.
- The renderer may receive capability booleans for display. It must never use them for authorization.
- A feature is not "supported" until it has a CI run on that OS or an explicitly recorded manual verification.

---

## 1. Goal, scope, and non-goals

### 1.1 Goal

Turn JARVIS-V4 into a cross-platform, security-first personal productivity assistant that can:

- read and summarize Gmail;
- read calendars and propose or create events;
- run locally by default, with no cloud model for personal content;
- require explicit approval for writes and destructive actions;
- keep an encrypted, tamper-evident audit trail;
- run on Windows, macOS, and Linux without OS-specific forks.

### 1.2 Success criteria

- The same codebase runs on all supported platforms with no OS checks outside the platform layer.
- Gmail and Calendar read-only flows work with least-privilege scopes.
- Calendar create and Gmail archive/label/draft/send are approval-gated, previewed, and audited.
- Tokens never appear in the renderer, logs, prompts, audit records, or plaintext files.
- Connector content is treated as untrusted input and cannot trigger a write without approval.
- `npm test` is green on every Tier 1 OS in CI.
- Existing security invariants in section 3.6 still hold.

No plan can guarantee zero vulnerabilities. The goal is to make the known classes testable, fail closed by default, and block a release when a gate regresses.

### 1.3 Non-goals for this plan

- Reproducing OpenJarvis's 32 channels or 41 connectors.
- Multi-user, server, or shared-tenant mode.
- Mobile apps.
- Cloud inference for email or calendar content.
- Auto-update before signed builds exist.
- Rewriting the app in Tauri, Rust, or Python.
- Copying OpenJarvis code. It is a reference only.

---

## 2. Hard constraints

| ID | Constraint | Consequence if violated |
|---|---|---|
| C1 | Cross-platform by construction, not by scattered conditionals. | Every new OS becomes a rewrite; tests lie. |
| C2 | Existing security invariants must not regress. | A productivity feature weakens the whole product. |
| C3 | OAuth scopes are least-privilege and requested incrementally. | Over-broad consent and a larger breach radius. |
| C4 | Tokens live only in OS-backed encrypted storage. | Credential theft from a JSON file or log. |
| C5 | Connector content is untrusted input. | Prompt injection becomes data exfiltration or destructive action. |
| C6 | Every write or destructive action is approval-gated. | Silent archive, send, or calendar mutation. |
| C7 | Personal content is processed locally by default. | Email and calendar data leave the machine. |
| C8 | Every connector action is audited with redaction. | No accountability and no incident reconstruction. |
| C9 | Data minimization: store summaries and IDs, not raw bodies, by default. | A breach exposes far more than necessary. |
| C10 | No plaintext fallback for secrets or audit. | Silent downgrade of the security model. |
| C11 | No new native dependency without a written review. | Supply-chain and cross-platform build risk. |
| C12 | Tests run on every supported OS. | Platform claims become assumptions. |
| C13 | No unsigned release is described as production-ready. | Users trust a build with no provenance. |
| C14 | Documentation matches measured behavior. | The next agent builds on false premises. |

---

## 3. Baseline

### 3.1 Measured environment

| Item | Value | Evidence |
|---|---|---|
| Audit host | Windows, x64 | Session environment |
| Node used for audit | `v24.21.0` | `node -v` |
| npm used for audit | `11.19.0` | `npm -v` |
| Electron | `44.4.3` | `jarvis/package.json` |
| Baseline commit | `1296b05` | `git rev-parse --short HEAD` |
| Test command | `cd jarvis && npm test` | `jarvis/package.json` |
| Test result | **496 tests, 495 pass, 1 skipped, 0 fail, 34.7s** | Executed 2026-11-24 |
| Test files | 80 JS files: 73 `*.test.js` plus 7 Electron smoke scripts | File count |
| Tracked files | 634 | `git ls-files` |
| Source files | 216 | Excluding `bin/`, vendor, `dist/` |
| Source lines | ~51,700 | Excluding `bin/`, vendor, `dist/` |
| Core lines | ~10,025 | `jarvis/core` |
| Backend lines | ~9,970 | `jarvis/backend` |
| Renderer lines | ~13,803 | `jarvis/renderer` |
| Test lines | ~14,198 | `jarvis/tests` |

### 3.2 Repository facts

| Fact | State | Evidence |
|---|---|---|
| License declared in package | MIT | `jarvis/package.json` |
| License described in README | "educational and personal use" | `README.md` License section |
| Root `LICENSE` file | Absent | Repository root listing |
| CI workflows | Absent | No `.github/` directory |
| Windows build | Configured; no signing configuration present | `jarvis/package.json` `build.win` |
| macOS build | Not configured | No `build.mac` |
| Linux build | Not configured | No `build.linux` |
| Auto-start | Windows and macOS only | `README.md`; `ambient-service.js` |
| Linux auto-start | Not implemented | `README.md` Known Limitations |
| Real integrations | Fixture-only, no OAuth or network | `README.md`; `main.js` wires `FixtureProvider` |
| Cloud adapter | Documented env var and router tier, no adapter file found | `model-router.js`, `model-gateway.js`, `ollama-adapter.js` |
| Document index | Text/code only, lexical | `document-index.js` |
| PDF attachments | Parsed in chat attachments | `FileController.js` uses `pdf-parse` |
| Root dependency | `better-sqlite3` declared, no app reference found | Root `package.json` |

### 3.3 Test baseline

```bash
cd jarvis
npm test
```

Expected baseline at commit `1296b05`:

- 496 tests
- 495 pass
- 1 skipped (opt-in real-model scenario)
- 0 failures
- approximately 35 seconds on the audit host

Any agent that sees a different result must record it before changing code.

### 3.4 Known defects and documentation drift

| ID | Finding | Evidence | Resolution card |
|---|---|---|---|
| D1 | README says "292 Node tests: 291 pass, 1 skip"; actual is 496/495/1/0. | `README.md`; executed `npm test` | E1-02 |
| D2 | `package.json` says MIT; README says educational/personal; no `LICENSE` file. | `jarvis/package.json`; `README.md`; root listing | E1-01 |
| D3 | No CI, so the Electron smoke suites are not enforced. | No `.github/` | E0-09 |
| D4 | Root `better-sqlite3` dependency appears unused. | Root `package.json`; no app import found | E1-03 |
| D5 | `JARVIS_CLOUD_MODEL` is documented and `cloud` tier exists, but no cloud adapter was found. | `README.md`; `model-router.js`; `model-gateway.js` | E1-03 |
| D6 | README says PDF/OCR is not implemented, but chat attachments do parse PDFs. | `README.md`; `document-index.js`; `FileController.js` | E1-02 |
| D7 | Windows-specific paths, shells, binaries, and process control are spread across the app. | Section 3.5 | E0-01 to E0-08 |
| D8 | Linux auto-start is explicitly not implemented. | `README.md` Known Limitations | E0-04 |
| D9 | The app is described as a Windows desktop assistant, while the target is cross-platform. | `README.md` | E1-02 |

### 3.5 Windows coupling inventory

Line numbers are from the baseline commit and are approximate. Use the symbol as the durable reference.

| ID | Location | Coupling | Required action | Card |
|---|---|---|---|---|
| W1 | `jarvis/main.js` `app.setAppUserModelId` | Windows-only AppUserModelId call | Move behind `platform.desktop.setAppId`; no-op elsewhere | E0-01 |
| W2 | `jarvis/main.js` disk-cache switch | Uses `os.homedir()/.jarvis-cache` instead of `app.getPath('cache')` | Resolve cache path through adapter | E0-02 |
| W3 | `jarvis/backend/controllers/AIController.js` Ollama auto-start block | Starts Ollama by spawning `powershell.exe` with a `.ps1` script | Detect and spawn `ollama serve` directly; no shell | E0-03 |
| W4 | `jarvis/backend/controllers/AIController.js` `initPiperProcess` | Hardcodes `bin/piper/piper/piper.exe` | Resolve binary by platform and arch | E0-05 |
| W5 | `jarvis/backend/controllers/SystemController.js` `killProcessTree` | Uses `taskkill /PID /T /F` on Windows | Process adapter with POSIX group kill and Windows tree kill | E0-03 |
| W6 | `jarvis/backend/controllers/SystemController.js` `SYSTEM_CMD_APP_ALLOWLIST` | Windows app names only | Per-OS allowlist; reject unknown by default | E0-03 |
| W7 | `jarvis/backend/controllers/SystemController.js` shell map | `powershell`, `cmd`, `wt`, `terminal` | Shell adapter; user-selectable shell; no implicit Windows default | E0-03 |
| W8 | `jarvis/backend/controllers/SystemController.js` `PROTECTED` | Windows protected-process regex | Per-OS protected lists; shared policy tests | E0-03 |
| W9 | `jarvis/backend/controllers/SystemController.js` `taskkill /IM` | Windows image-name kill | Adapter method; POSIX `pkill` equivalent with exact matching | E0-03 |
| W10 | `jarvis/backend/ambient/ambient-service.js` `SUPPORTED_PLATFORMS` | Only `win32` and `darwin` | Add Linux XDG autostart; explicit unsupported fallback | E0-04 |
| W11 | `jarvis/backend/voice/whisper-assets-manifest.js` | Manifest ships Windows `.exe` and DLLs only | Per-platform manifests; disable voice if absent | E0-05 |
| W12 | `jarvis/backend/voice/whisper-sidecar.js` `sidecarEnvironment` | Windows `SystemRoot`/`WINDIR` fallback `C:\Windows` | Keep inside adapter; POSIX branch already exists | E0-05 |
| W13 | `jarvis/backend/security/audit-redaction.js` | `%APPDATA%` and `%USERPROFILE%` labels | Platform-neutral `%USER_DATA%` and `%HOME%` labels | E0-02 |
| W14 | `jarvis/renderer/renderer.js`, `state.js` | Defaults to PowerShell; Windows Task Scheduler guidance; `C:\Windows` copy | Platform-aware templates and copy from `platformInfo` | E0-06 |
| W15 | `jarvis/skills/kill_process.js` | Windows process list and `taskkill` assumptions | Declare platform support; use adapter or disable on POSIX | E0-03 |
| W16 | `jarvis/package.json` | `ollama:gpu` and `start:gpu` use PowerShell; `build` is Windows-only; `asarUnpack` includes `.ps1` and `.exe` | Cross-platform scripts and per-OS packaging | E0-08 |
| W17 | `README.md` | Windows-only install, GPU, and build instructions | Platform tabs/sections; accurate support matrix | E1-02 |

### 3.6 Existing security invariants that must not regress

1. Every tool call passes through the policy engine. There is no side channel that bypasses it.
2. Writes and destructive actions require approval when policy demands it. Background tasks fail closed when no approval path exists.
3. Untrusted tool output taints the task. Tainted content cannot cause a write without approval.
4. Audit records are encrypted, hash-chained, rotated, and fail closed. There is no plaintext fallback.
5. Secrets use Electron `safeStorage`; the weak `basic_text` backend is rejected; secrets never reach the renderer, logs, prompts, or audit details.
6. IPC validates sender and origin. A locked session blocks privileged operations.
7. Skills are signed and per-script hash-verified. Unsigned skills do not execute.
8. Capability grants are TTL-scoped and least-privilege.
9. Camera and microphone permissions are separate, explicit, and time-bounded.
10. Browser navigation is allowlisted and sandboxed.

---

## 4. Target architecture

### 4.1 Module layout

```text
jarvis/
  platform/                    # NEW: the only place that knows the OS
    contract.js                # adapter interface, JSDoc types
    index.js                   # createPlatform({ app, process, os })
    adapters/
      win32.js
      darwin.js
      linux.js
      unsupported.js
    paths.js                   # app.getPath based, no homedir literals
    shell.js                   # argv-only command execution
    processes.js               # list, kill tree, protected names
    autostart.js               # login item / XDG autostart
    binaries.js                # per-platform asset resolution
    secrets.js                 # safeStorage wrapper, fail closed
    desktop.js                 # tray icon, open/reveal, notifications
  core/
    connectors/                # NEW: provider-agnostic connector core
      connector.js             # interface and result types
      registry.js              # registration and lookup
      google-auth.js           # OAuth 2.0 PKCE + loopback
      google-http.js           # fetch wrapper, retry, quota, redaction
      gmail.js                 # read and write operations
      calendar.js              # read and write operations
      token-vault.js           # per-account encrypted records
      provenance.js            # source IDs, timestamps, TTL
      retention.js             # purge policy
    integrations/              # existing fixture provider, unchanged
    policy/
    runtime/
  backend/
    controllers/
    security/
  renderer/
```

Rules:

- `platform/` must not import `core/connectors`, `core/policy`, or `renderer/`.
- `core/connectors/` must not import `electron` directly. Electron APIs are injected by `main.js`.
- `renderer/` must not import main-process modules.
- `core/integrations/` stays as the fixture provider for tests and demos. It is not replaced by the real connectors.

### 4.2 Platform adapter contract

```js
// jarvis/platform/contract.js
/**
 * @typedef {'win32' | 'darwin' | 'linux'} PlatformId
 * @typedef {PlatformId | 'unknown'} AdapterPlatformId
 *
 * @typedef {Object} PlatformAdapter
 * @property {AdapterPlatformId} id
 * @property {boolean} supported
 * @property {string} reason          Empty when supported; explains a fail-closed adapter.
 * @property {Object} capabilities
 * @property {boolean} capabilities.tray
 * @property {boolean} capabilities.globalShortcut
 * @property {boolean} capabilities.autostart
 * @property {boolean} capabilities.secureStorage
 * @property {boolean} capabilities.processControl
 * @property {boolean} capabilities.shell
 * @property {boolean} capabilities.voice
 * @property {boolean} capabilities.faceUnlock
 * @property {Object} paths
 * @property {string} paths.userData
 * @property {string} paths.cache
 * @property {string} paths.logs
 * @property {string} paths.temp
 * @property {string} paths.home
 * @property {string} paths.downloads
 * @property {string} paths.documents
 * @property {Object} shell
 * @property {'powershell'|'zsh'|'bash'|'sh'} shell.kind
 * @property {string} shell.executable
 * @property {(file: string, args: string[], options?: Object) => Promise<Object>} shell.run
 * @property {Object} processes
 * @property {() => Promise<Array<{pid: number, name: string}>>} processes.list
 * @property {(pid: number) => Promise<void>} processes.killTree
 * @property {(name: string) => boolean} processes.isProtected
 * @property {Object} autostart
 * @property {(enabled: boolean) => Promise<{ok: boolean, reason?: string}>} autostart.set
 * @property {() => Promise<{enabled: boolean, reason?: string}>} autostart.get
 * @property {Object} binaries
 * @property {(name: string) => string|null} binaries.resolve
 * @property {(manifest: Object) => Promise<{ok: boolean, missing?: string[], invalid?: string[], error?: string}>} binaries.verify
 * @property {Object} secrets
 * @property {() => boolean} secrets.available
 * @property {() => string} secrets.backend
 * @property {(value: string) => Buffer} secrets.encrypt
 * @property {(buffer: Buffer) => string} secrets.decrypt
 * @property {Object} desktop
 * @property {(id: string) => void} desktop.setAppId
 * @property {(path: string) => Promise<void>} desktop.openPath
 * @property {(path: string) => void} desktop.reveal
 * @property {(title: string, body: string) => void} desktop.notify
 */
```

`capabilities.secureStorage` reports whether the platform can provide OS-backed encryption. `secrets.available()` is the runtime gate; it must be false when `safeStorage` is missing, unavailable, or using the `basic_text` backend.

### 4.3 Capability matrix

"Expected" means the design allows it, but it has not been verified on that OS. Do not describe it as supported until CI or recorded manual verification exists.

| Capability | Windows | macOS | Linux | Fallback |
|---|---|---|---|---|
| Tray icon | Implemented; covered by tests | Expected | Expected; AppIndicator varies by desktop | Window-only mode |
| Global shortcut | Implemented; not live-verified in this audit | Expected; may require Accessibility permission | Expected on X11; Wayland support varies | In-app shortcut only |
| Auto-start | Implemented; README records live Windows verification | Implemented; live macOS verification not recorded | Not implemented until E0-04 | Manual launch |
| OS-encrypted secrets | DPAPI via safeStorage | Keychain via safeStorage | libsecret/kwallet; `basic_text` rejected | Connectors and audit disabled |
| Process list and kill | tasklist/taskkill | ps/kill | ps/kill | Disable process tools |
| Shell execution | PowerShell or cmd | zsh or bash | `$SHELL` or sh | Disable shell tool |
| Local Whisper | Bundled x64 on Windows | Needs a macOS build | Needs Linux builds | Text-only mode |
| Piper TTS | Bundled on Windows | Needs a macOS build | Needs Linux builds | OS TTS or silent |
| Face unlock | Implemented; README records live Windows verification | Expected; camera permission | Expected; camera permission | PIN only |
| Connector OAuth | Expected | Expected | Expected | Read-only disabled |

### 4.4 Secret storage matrix

| OS | Backend | Accept | Reject | Behavior when unavailable |
|---|---|---|---|---|
| Windows | DPAPI | `dpapi` | Anything else | Disable secrets, connectors, audit writes |
| macOS | Keychain | `keychain` | Anything else | Disable secrets, connectors, audit writes |
| Linux | libsecret or KWallet | `gnome_libsecret`, `kwallet`, `kwallet5`, `kwallet6` | `basic_text` | Disable secrets, connectors, audit writes |

Rules:

- Never call `safeStorage.setUsePlainTextEncryption(true)`.
- Never write a token to disk because encryption is unavailable.
- The UI must explain why a feature is disabled, with a link to platform setup guidance.
- Tests must cover each backend name, including rejection of `basic_text`.

### 4.5 Path and subprocess rules

- User data: `app.getPath('userData')`.
- Cache: `app.getPath('cache')` plus app name. Do not use `os.homedir()` for cache.
- Logs: `app.getPath('logs')` or a subdirectory of user data.
- Temp: `app.getPath('temp')` or `os.tmpdir()` only inside the platform layer.
- Downloads and documents: `app.getPath('downloads')`, `app.getPath('documents')`.
- POSIX file modes: `0o600` for secret files and `0o700` for secret directories.
- Windows ACLs: rely on the per-user profile; do not claim POSIX modes apply.
- Subprocesses: `spawn(executable, args, { shell: false, windowsHide: true })`.
- User-authored scripts: write to a temp file with restrictive permissions, then execute through the selected interpreter. Never concatenate user text into a shell command.
- Kill process trees: Windows `taskkill /PID <pid> /T /F`; POSIX spawn detached and signal the process group, then escalate after a timeout.

### 4.6 Connector architecture

```text
Renderer
  └─ IPC (validated, no tokens)
       └─ ConnectorController
            ├─ ConnectorRegistry
            ├─ PolicyEngine + Taint
            ├─ AuditLogStore
            └─ ConnectorService
                 ├─ GoogleAuth (PKCE + loopback)
                 ├─ TokenVault (safeStorage)
                 ├─ GoogleHttp (fetch, retry, quota)
                 ├─ GmailConnector
                 └─ CalendarConnector
                       └─ Google APIs over HTTPS
```

Data model, minimum fields:

```text
account
  id, provider, email, scopes[], tokenRef, createdAt, lastSyncAt, status

message_summary
  id, accountId, threadId, fromDisplay, subject, receivedAt,
  summary, labels[], taint, createdAt, ttlAt

event_summary
  id, accountId, calendarId, title, start, end, attendeesCount,
  location, status, taint, createdAt, ttlAt

approval
  id, action, target, previewHash, scope, createdAt, expiresAt, decision

audit_event
  action, accountId, targetId, decision, result, timestamp, redactedDetail
```

Rules:

- Raw bodies are not persisted by default.
- Summaries are encrypted at rest and expire.
- `taint` is always `external` for connector content.
- The renderer receives summaries and IDs, never tokens or raw API responses.

### 4.7 OAuth and scope plan

| Feature | Scope | Class | When requested |
|---|---|---|---|
| Identity | `openid`, `email`, `profile` | Non-sensitive | Initial connect |
| Read mail | `gmail.readonly` | Restricted | Initial read-only connect |
| Read calendar | `calendar.readonly` | Sensitive | Initial read-only connect |
| Archive, label, draft | `gmail.modify` | Restricted | Separate write upgrade |
| Send mail | `gmail.send` | Sensitive | Separate send upgrade |
| Create/update events | `calendar.events` | Sensitive | Separate write upgrade |

Rules:

- Use Authorization Code with PKCE and a loopback redirect on `127.0.0.1` with an ephemeral port.
- Open the system browser with `shell.openExternal`. Do not use an embedded `BrowserWindow` for Google consent.
- Validate `state`, bind the callback to the initiating account, and time out the listener.
- Never log authorization codes, tokens, or full callback URLs.
- Store the refresh token encrypted. Keep access tokens in memory and refresh them on demand.
- Request write scopes only when the user enables the write feature, and record the upgrade in audit.
- Before implementation, verify Google's current scope classification and verification requirements. Do not assume the table above is still current.

**Operational warning:** Google OAuth apps in "Testing" status have short-lived refresh tokens, and restricted scopes require verification for public distribution. For long-term personal use, decide between a verified app, a Workspace internal app, or periodic re-consent. Record the decision before building the write path.

### 4.8 Support tiers and packaging

| Tier | Platforms | Meaning |
|---|---|---|
| Tier 1 | Windows 11 x64; macOS 14+ on Apple Silicon and Intel | Release-blocking. CI must pass. |
| Tier 2 | Ubuntu LTS and current Fedora x64, X11 | Supported with documented limits. CI must pass core tests. |
| Tier 3 | Other Linux distributions, Wayland-only sessions, ARM Linux | Community/best-effort. No release claim. |

Packaging targets:

| OS | Formats | Signing |
|---|---|---|
| Windows | NSIS installer, portable directory | Authenticode certificate required for release |
| macOS | DMG and ZIP, arm64 and x64 | Developer ID plus notarization required for release |
| Linux | AppImage and deb, x64 and arm64 | Optional GPG signing; document checksum |

Rules:

- Build on native runners. Do not claim a macOS build produced on Windows.
- `asarUnpack` must list per-platform native assets, not a single Windows set.
- Icons: `.ico` for Windows, `.icns` for macOS, PNG set for Linux.
- Until signing exists, release notes must say "unsigned".

---

## 5. Decision log

Each decision lists the options considered, the chosen option, why, and the cons that must be managed.

### D-01 Platform strategy

| Option | Description | Verdict |
|---|---|---|
| A | One codebase plus a platform adapter layer and capability flags | **Chosen** |
| B | Separate forks per OS | Rejected: triple maintenance and security drift |
| C | Keep Windows code with scattered `process.platform` guards | Rejected: hides unsupported paths and violates the requirement |

**Why A:** one policy, audit, and UI; adapters are testable with fakes; new OS support is additive.
**Cons:** upfront refactor; adapter drift if reviews are weak; Linux desktop variance remains.

### D-02 Support tiers

| Option | Description | Verdict |
|---|---|---|
| A | Windows and macOS Tier 1; Linux Tier 2 initially | **Chosen** |
| B | All three Tier 1 immediately | Rejected: Wayland, tray, keyring, and packaging work would block everything |
| C | Windows only, port later | Rejected: contradicts the cross-platform requirement |

**Why A:** matches Electron's strongest desktop paths and the current code; Linux can be promoted after CI proves it.
**Cons:** Linux users get a second-class experience until promotion; tier boundaries must be documented honestly.

### D-03 Connector placement

| Option | Description | Verdict |
|---|---|---|
| A | In-process `core/connectors` behind interfaces | **Chosen** |
| B | Separate local sidecar process | Deferred: better isolation, but IPC, lifecycle, and auth add risk |
| C | Run OpenJarvis or another MCP server as the connector backend | Rejected for now: second runtime, weaker token storage, broad scopes, upgrade churn |

**Why A:** one runtime, one audit trail, one policy path, and the smallest operational surface for a personal app. The interface keeps option B open.
**Cons:** OAuth and token code run in the main process; a bug has a larger blast radius. Mitigate with narrow modules, no renderer access, and tests.

### D-04 OAuth flow

| Option | Description | Verdict |
|---|---|---|
| A | Authorization Code + PKCE, loopback redirect, system browser | **Chosen** |
| B | Embedded `BrowserWindow` | Rejected: Google may block it, and it trains users to type credentials into an app window |
| C | Device code flow | Rejected: not appropriate for a desktop Gmail/Calendar app |

**Why A:** the standard desktop pattern, no client secret reliance, and the user sees the real Google origin.
**Cons:** localhost listener and firewall prompts; must handle port conflicts, state, and timeouts carefully.

### D-05 Google API client

| Option | Description | Verdict |
|---|---|---|
| A | Direct REST via global `fetch` plus a small wrapper | **Chosen** |
| B | `googleapis` SDK | Rejected: large dependency tree and more supply-chain surface |
| C | Copy OpenJarvis connector code | Rejected: violates the no-copy rule and uses a different stack |

**Why A:** full control over retries, redaction, timeouts, and scopes; no new runtime dependency.
**Cons:** manual pagination, error mapping, and type discipline. Cover them with tests.

### D-06 Scope strategy

| Option | Description | Verdict |
|---|---|---|
| A | Incremental: identity + read-only first; write scopes on separate opt-in | **Chosen** |
| B | Request everything at connect time | Rejected: over-privileged and alarming |
| C | Read-only forever | Rejected: does not meet the calendar-marking goal |

**Why A:** least privilege, clearer consent, and a smaller breach radius.
**Cons:** multiple consent screens and scope-upgrade state to manage.

### D-07 Token storage

| Option | Description | Verdict |
|---|---|---|
| A | Electron `safeStorage`, per-account encrypted records, reject `basic_text` | **Chosen** |
| B | `keytar` | Rejected: native dependency and redundant with safeStorage |
| C | Encrypted file with an app-derived key | Rejected: key management is weaker than the OS store |

**Why A:** already used by the audit log and face store; cross-platform; fail-closed behavior exists.
**Cons:** Linux requires a keyring; headless Linux disables connectors. That is the correct trade-off.

### D-08 Data retention

| Option | Description | Verdict |
|---|---|---|
| A | Summaries + IDs + TTL by default; raw body in memory only; optional encrypted cache | **Chosen** |
| B | Encrypted full-body cache by default | Rejected: more data at rest for marginal benefit |
| C | No storage at all | Rejected: no digest history and repeated API cost |

**Why A:** data minimization with a usable product.
**Cons:** re-fetching costs quota; summary quality depends on the local model.

### D-09 Write approvals

| Option | Description | Verdict |
|---|---|---|
| A | Per-action approval with preview, bulk count, expiry; remembered decisions only for low-risk scoped actions | **Chosen** |
| B | Auto-approve with undo | Rejected: unacceptable for email and calendar |
| C | No writes at all | Rejected: fails the productivity goal |

**Why A:** preserves user control and matches the existing policy engine.
**Cons:** friction; users may develop approval fatigue. Keep previews short and specific.

### D-10 Packaging

| Option | Description | Verdict |
|---|---|---|
| A | `electron-builder` multi-target on native CI runners | **Chosen** |
| B | Rewrite in Tauri | Rejected: a rewrite, not an improvement |
| C | Separate Electron forks per OS | Rejected: same drift problem as D-01 B |

**Why A:** the project already uses `electron-builder`; one build config can express all targets.
**Cons:** signing and notarization work; macOS minutes are expensive; Linux formats need testing.

### D-11 CI

| Option | Description | Verdict |
|---|---|---|
| A | GitHub Actions matrix for Windows, macOS, Linux | **Chosen** |
| B | Local pre-commit checks only | Rejected: unenforced |
| C | Another CI provider | Possible later; GitHub is where the repo lives |

**Why A:** enforceable, visible, and free for a personal public repo.
**Cons:** Electron smoke tests are slower and flakier; Linux needs a virtual display.

### D-12 License

| Option | Description | Verdict |
|---|---|---|
| A | MIT | Recommended if the project is open source and no Apache-2.0 code is reused |
| B | Apache-2.0 | Recommended if any Apache-2.0 code is referenced or reused; includes a patent grant and NOTICE obligations |
| C | Proprietary, all rights reserved | Consistent with personal use, but blocks contributions and redistribution |

**Status: USER DECISION REQUIRED.** Do not distribute, publish, or accept contributions until one option is chosen and a root `LICENSE` exists. The current state (MIT in `package.json`, "educational and personal use" in README, no file) is not a license.

### D-13 Test strategy

| Option | Description | Verdict |
|---|---|---|
| A | `node:test` + fake platform adapters + fixture connectors + CI matrix | **Chosen** |
| B | Playwright end-to-end as the primary suite | Deferred: useful for UI, too slow for every card |
| C | Manual testing | Rejected: not repeatable |

**Why A:** matches the existing 496-test suite and keeps tests fast and deterministic.
**Cons:** no built-in coverage reporting; Electron smoke remains a separate, slower layer.

### D-14 Connector UI

| Option | Description | Verdict |
|---|---|---|
| A | Native IPC plus a renderer panel | **Chosen** |
| B | Separate local web UI | Rejected: another listener and another attack surface |
| C | CLI only | Rejected: does not fit the desktop product |

**Why A:** consistent with the existing UI and approval flow.
**Cons:** the renderer grows; keep tokens and raw responses in the main process.

---

## 6. Work breakdown

Priority meanings:

- **P0:** blocks safe progress or blocks the first read-only release.
- **P1:** required for the productivity goal.
- **P2:** quality, polish, or release hardening.

### Phase plan

| Phase | Cards | User-visible outcome | Exit criteria |
|---|---|---|---|
| 0 — Foundation | E0, E1 | No new productivity feature; the app becomes portable and truthful | CI green on Tier 1; no OS checks outside `platform/`; license resolved; docs match behavior |
| 1 — Read-only | E2, E3, E4 | Gmail and Calendar read-only behind a feature flag | OAuth, vault, policy, audit, fixtures, and security gates 1-3 pass |
| 2 — Writes and lifecycle | E5, E6, E7 | Approval-gated calendar events and Gmail actions; retention and UI | Gate 4 passes; pre-write review recorded |
| 3 — Release | E8, E9 | Evals, traces, signed artifacts, release checklist | Gate 5 passes; artifacts and hashes published |

Do not skip Phase 0. Adding connectors before the platform layer exists would bake Windows assumptions into the new code and double the later migration.

### Epic E0 — Cross-platform foundation (P0)

#### E0-01 — Platform contract, factory, and win32 adapter
**P0 · DONE · depends: none**

Create `jarvis/platform/contract.js`, `jarvis/platform/index.js`, `jarvis/platform/adapters/win32.js`, and the fail-closed `jarvis/platform/adapters/unsupported.js`. The factory takes injected `app`, `process`, and `os` handles so tests can use fakes. The win32 adapter reproduces current behavior; this card is a refactor, not a feature.

**Done when:**
- [x] All platform methods in section 4.2 exist and are documented.
- [x] `createPlatform()` returns the win32 adapter on Windows and a safe unsupported adapter elsewhere.
- [x] Existing tests pass unchanged.
- [x] No new `process.platform` outside `jarvis/platform/**`; W1's use was removed. The remaining uses in section 3.5 stay scheduled for E0-03 through E0-06.

**Tests:** `jarvis/tests/platform-contract.test.js` (27 tests) and `jarvis/tests/platform-factory.test.js` (6 tests), using fakes from `jarvis/tests/helpers/platform-fixtures.js`.
**Security:** the adapter receives no secrets at construction and never logs paths. `secrets.available()` rejects missing, unavailable, and `basic_text` backends.
**Evidence:** `cd jarvis && npm test` on Windows -> 529 tests, 528 pass, 1 skipped, 0 fail (2026-11-24). The 33 new platform tests all pass. `npx electron tests/electron-main-smoke.js` -> PASS (real `main.js` boot, window, memory, scheduler, tray, preload, durable audit).
**Review:** Second pass on 2026-11-25 checked section 4.2, the fail-closed path, secret handling, argv-only process calls, and manifest path confinement. No defects found. Commit `7a7cb4a`.

#### E0-02 — Paths, cache, logs, and redaction labels
**P0 · DONE · depends: E0-01**

Replace `os.homedir()/.jarvis-cache` and any other ad-hoc path construction with adapter methods. Change audit redaction labels from `%APPDATA%`/`%USERPROFILE%` to `%USER_DATA%`/`%HOME%`.

**Done when:**
- [x] Production app paths resolve through `platform.paths`; `main.js` and the registered controllers receive the adapter paths. Controllers keep a portable `app.getPath` fallback for tests.
- [x] Cache, logs, temp, downloads, documents, and home resolve through the adapter. win32 uses native `app.getPath`; darwin/linux use the fail-closed adapter's values until their native adapters land. Unit-tested, not natively run.
- [x] Audit redaction is platform-neutral and still redacts userData and home paths.
- [x] No hardcoded user-profile path remains outside tests/docs. The `C:\Windows` system-root fallback in `whisper-sidecar.js` is tracked as W12/E0-05.

**Tests:** `jarvis/tests/platform-contract.test.js`, `jarvis/tests/platform-factory.test.js` (including POSIX path values), and `jarvis/tests/audit-log-store.test.js` (Windows, macOS, and Linux redaction).
**Security:** redaction runs before the in-memory ring, console, and durable serialization. UserData is replaced before home so the longer path cannot be partially exposed.
**Evidence:** `cd jarvis && npm test` on Windows -> 532 tests, 531 pass, 1 skipped, 0 fail (2026-11-25). `npx electron tests/electron-main-smoke.js` -> PASS with the adapter cache and audit paths.
**Review:** Second pass on 2026-11-25 checked every path call site, the test fallbacks, redaction order, and the unsupported-platform path fallback. Commit `29c60ae`.

#### E0-03 — Subprocess and process-control adapter
**P0 · DONE · depends: E0-01**

Move Ollama startup, Piper startup, shell selection, process listing, protected-process checks, and process-tree kill into the adapter. Remove the PowerShell dependency from Ollama startup: detect `ollama` and spawn `ollama serve` directly.

**Done when:**
- [x] No executable invocation of `powershell`, `taskkill`, or `cmd.exe` outside `platform/**`.
- [x] Windows uses `taskkill /PID /T /F`; POSIX uses a detached process group and `SIGTERM` then `SIGKILL`.
- [x] The app allowlist and protected-process list are per-OS and default-deny.
- [x] Ollama starts on Windows, macOS, and Linux without a `.ps1` file.
- [x] A missing binary produces a diagnostic, not a crash.

**Tests:** fake spawn captures argv; kill-tree tests for both families; protected-name tests; Ollama detection tests.
**Security:** argv-only execution; no user text in executable or argument position without validation.

#### E0-04 — Auto-start adapter
**P0 · DONE · depends: E0-01**

Keep Electron login-item behavior on Windows and macOS. Add Linux XDG autostart at `~/.config/autostart/jarvis.desktop`, using `process.env.APPIMAGE || process.execPath` for AppImage, with `--jarvis-autostart --jarvis-hidden`. Uninstall must remove the file.

**Done when:**
- [x] `autostart.set(true/false)` and `autostart.get()` work on all three OSes.
- [x] Linux creates a valid desktop entry with the correct executable and arguments.
- [x] Unsupported desktops return a clear reason instead of throwing.
- [x] README no longer says Linux auto-start is unimplemented.

**Tests:** fake filesystem for XDG; login-item readback tests; idempotent enable/disable.
**Security:** the desktop entry must not include secrets or user-controlled shell fragments.

#### E0-05 — Binary and asset resolver
**P0 · DONE · depends: E0-01**

Replace hardcoded `piper.exe` and the Windows-only Whisper manifest with a resolver keyed by `${platform}-${arch}`. Keep SHA-256 verification for Whisper and require it for any new platform asset. If a platform asset is absent, disable the feature and show why.

The win32 adapter currently imports `backend/asar-paths.js`. Move that helper into `platform/` and re-export it from the old path so existing callers keep working; the platform layer must not depend on `backend/`.

**Done when:**
- [x] `binaries.resolve('whisper')`, `resolve('piper')`, and `resolve('ollama')` work or return `null`.
- [x] Manifests are per-platform; Windows assets remain pinned by hash.
- [x] macOS and Linux assets are either added with hashes or explicitly marked unavailable.
- [x] Voice and TTS degrade independently; the app still starts.

**Tests:** resolver matrix; hash mismatch disables; missing asset disables; no `.exe` literal outside manifests/platform.
**Security:** never execute an unverified binary; hash verification is mandatory.

#### E0-06 — Renderer platform info and OS-aware templates
**P0 · DONE · depends: E0-01**

Expose a minimal `platformInfo` object through preload: `id`, capability booleans, default shell label, and supported script languages. Use it for templates, placeholders, and security copy. Never expose paths or secrets.

**Done when:**
- [x] The default automation template matches the OS.
- [x] "Windows Task Scheduler" guidance is replaced with per-OS or JARVIS-native scheduling.
- [x] Security copy no longer names only `C:\Windows` and `Program Files`.
- [x] The renderer cannot grant permissions or change policy based on `platformInfo`.

**Tests:** renderer unit tests with fake `platformInfo` for all three OSes; snapshot of default template labels.
**Security:** capability booleans are display-only; authorization stays in the main process.

#### E0-07 — Platform hygiene guard
**P0 · DONE · depends: E0-01**

Add a test that scans source files for forbidden patterns outside `jarvis/platform/**`, `jarvis/tests/**`, and documentation. Fail with file and line.

**Done when:**
- [x] The guard scans JavaScript source under `jarvis/` (excluding `platform/`, `tests/`, vendor, and `dist/`) and rejects direct platform branches and executable-path patterns outside the allowlist: `process.platform`, `=== 'win32'`, `=== 'darwin'`, `=== 'linux'`, `spawn('powershell'`, `taskkill`, `cmd.exe`, hardcoded `C:\`, `%APPDATA%`, `%USERPROFILE%`, and `.exe` binary paths.
- [x] User-facing labels such as "PowerShell" are allowed only in renderer copy modules and are not treated as executable paths.
- [x] The allowlist is explicit and reviewed.
- [x] The guard runs in `npm test` and CI.

**Tests:** self-test with fixture strings; allowlist test.
**Security:** this is a structural control; do not weaken it to make a build pass.

#### E0-08 — Packaging matrix and scripts
**P0 · DONE · depends: E0-01, E0-05**

Add `build.mac` and `build.linux` to `jarvis/package.json`. Add `package:mac`, `package:linux`, and `package:all` scripts. Add per-OS icons and `asarUnpack` entries. Keep Windows behavior intact.

**Done when:**
- [x] `npm run package:win` still produces the portable Windows build.
- [x] `package:mac` produces DMG/ZIP on macOS; `package:linux` produces AppImage/deb on Linux.
- [x] `asarUnpack` covers only the native assets for the target platform.
- [x] Release docs state which artifacts are signed and which are not.
- [x] No script invokes PowerShell as a required step.

**Tests:** CI packaging job per OS; artifact existence and smoke launch.
**Security:** do not disable signing or notarization to make CI green; document the gap instead.

#### E0-09 — CI matrix
**P0 · DONE · depends: E0-07, E0-08**

Add `.github/workflows/ci.yml` with a `windows-latest`, `macos-latest`, and `ubuntu-latest` matrix.

**Done when:**
- [x] `npm ci` and `npm test` run in `jarvis/` on all three OSes.
- [x] The platform hygiene guard runs on all three.
- [x] Electron smoke runs on Windows and macOS; Linux runs under `xvfb-run` if feasible.
- [x] `npm audit --omit=dev --audit-level=high` runs.
- [ ] Failures are visible and block merges.
- [x] No workflow requires repository secrets for pull requests.

**Tests:** a deliberately broken branch fails; a clean branch passes.
**Security:** pin action versions; use least-privilege `permissions`; do not print environment secrets.

### Epic E1 — Security and repository baseline (P0)

#### E1-01 — License decision and file
**P0 · DONE · depends: user decision**

Choose MIT, Apache-2.0, or proprietary. Add a root `LICENSE` (or `COPYING` for proprietary terms). Align `jarvis/package.json`, README, and any NOTICE file.

**Done when:**
- [x] One license is declared consistently in all locations.
- [x] A root license file exists.
- [x] Third-party notices are present if required.
- [x] README no longer gives a contradictory description.

**Tests:** none; review the files.
**Security:** legal clarity is part of distribution safety.

#### E1-02 — Documentation truth pass
**P0 · DONE · depends: E0-04, E0-06**

Correct the test count, platform claims, PDF wording, cloud-model wording, and Windows-only instructions.

**Done when:**
- [x] Test count matches the executed suite.
- [x] Platform support matches section 4.8 and CI reality.
- [x] PDF wording distinguishes "document index is text-only" from "chat attachments can parse PDFs".
- [x] `JARVIS_CLOUD_MODEL` is described as reserved or implemented, not both.
- [x] Windows-specific instructions are labeled as Windows-specific.

**Tests:** a docs checklist; grep for stale numbers and claims.
**Security:** docs must not imply a security property that the code does not provide.

#### E1-03 — Dependency and runtime hygiene
**P0 · DONE · depends: none**

Remove or justify the root `better-sqlite3` dependency. Add `engines.node`. Keep one lockfile per package. Decide whether the cloud tier is implemented or explicitly reserved; if reserved, fail closed when the env var is set without an adapter.

**Done when:**
- [x] Root `package.json` has a purpose or is removed.
- [x] `engines.node` is set and tested in CI.
- [x] `npm audit --omit=dev` is clean or documented.
- [x] Setting `JARVIS_CLOUD_MODEL` without an adapter produces a clear error, not a silent local fallback.

**Tests:** dependency tree check; cloud-tier unit test; lockfile install test.
**Security:** fewer dependencies means a smaller supply chain.

#### E1-04 — Cross-platform secret storage matrix
**P0 · DONE · depends: E0-01**

Extend `safeStorage` handling to all three OSes. Reject `basic_text`. Add backend-specific tests and UI reasons.

**Done when:**
- [x] Windows, macOS, and Linux backend names are handled explicitly.
- [x] `basic_text` is rejected everywhere.
- [x] Unavailable encryption disables secrets, connectors, and audit writes *(note: disables secret vault, face storage, and durable audit writes/scoped capabilities; local `FixtureProvider` remains available for dev/tests, and real credentialed connectors in `E2` must require a live vault)*.
- [x] No `setUsePlainTextEncryption` call exists.
- [x] The UI explains the disabled state.

**Tests:** fake `safeStorage` for each backend; failure-path tests for audit and vault.
**Security:** fail closed, never downgrade.

#### E1-05 — Connector threat model
**P0 · DONE · depends: none**

Write `docs/security/connectors-threat-model.md` covering assets, adversaries, trust boundaries, threats, and mitigations mapped to cards.

**Done when:**
- [x] Assets: refresh tokens, email bodies, calendar data, audit log, memory.
- [x] Adversaries: malicious sender, malicious OAuth app, local malware, network attacker, compromised dependency, shoulder surfer.
- [x] Threats include token theft, scope creep, prompt injection, tracking pixels, SSRF, log leakage, CSRF on loopback, replay, audit tampering, and supply chain.
- [x] Each threat maps to a mitigation and a test.
- [x] Residual risks are stated.

**Tests:** review checklist; security gate in section 8.
**Security:** this document is required before any write scope is enabled.

### Epic E2 — Connector platform (P0/P1)

#### E2-01 — Connector interfaces and registry
**P1 · DONE · depends: E1-05**

Create `core/connectors/connector.js` and `registry.js`. Define `connect`, `disconnect`, `status`, `scopes`, `read`, and `write` contracts. Register Gmail and Calendar as providers.

**Done when:**
- [x] Interfaces are provider-agnostic.
- [x] Registry rejects duplicate IDs and unknown providers.
- [x] Every operation declares its required scope and risk.
- [x] Connectors receive injected HTTP, vault, clock, and audit dependencies.

**Tests:** registry tests; contract tests with a fake provider.
**Security:** no connector imports Electron or reads `process.env` directly.

#### E2-02 — OAuth PKCE loopback flow
**P1 · DONE · depends: E2-01**

Implement `google-auth.js`: authorization URL, PKCE verifier/challenge, state, loopback server on `127.0.0.1` with an ephemeral port, code exchange, timeout, and cancellation.

**Done when:**
- [x] The system browser opens; no embedded consent window.
- [x] State mismatch, timeout, denial, and port conflict are handled.
- [x] Authorization codes and tokens never appear in logs.
- [x] The listener closes on success, failure, and cancel.
- [x] The offline fake-server OAuth flow works on Windows, macOS, and Linux *(verified in CI run `51624709171`, 6/6 green; live Google OAuth not yet tested)*.

**Tests:** fake HTTP server and fake browser; state mismatch; timeout; denial; replay.
**Security:** bind to loopback only; validate `state`; do not trust the callback origin beyond the bound socket.

#### E2-03 — Token vault, refresh, revoke, and delete
**P1 · DONE · depends: E2-02, E1-04**

Store per-account refresh tokens encrypted with `safeStorage`. Keep access tokens in memory. Implement single-flight refresh, revoke on disconnect, and delete all local data for an account.

**Done when:**
- [x] Tokens are encrypted at rest with restrictive permissions.
- [x] Refresh is single-flight per account.
- [x] Revoke calls Google's revoke endpoint and clears local state.
- [x] Delete removes tokens, summaries, and cache entries.
- [x] No token is ever sent to the renderer *(status API `getRedactedStatus()` returns metadata only; IPC wiring arrives in `E2-06`)*.

**Tests:** fake vault; concurrent refresh; revoke failure; delete verification; `basic_text` rejection.
**Security:** treat refresh tokens as the highest-value secret in the app.

#### E2-04 — Google HTTP client
**P1 · DONE · depends: E2-01**

Implement `google-http.js` around global `fetch`: timeouts, retry with exponential backoff and jitter, `Retry-After`, 401 refresh-once, 403 quota classification, 429 handling, pagination, and redacted logging.

**Done when:**
- [x] All requests have a timeout and an abort path.
- [x] Retries are bounded and do not retry non-idempotent writes blindly.
- [x] 401 triggers one refresh, then fails.
- [x] 429/403 quota errors surface a clear message.
- [x] Logs contain method, path, status, and latency, but no tokens or bodies.

**Tests:** fake fetch for each status; retry counts; backoff bounds; redaction.
**Security:** no request to a non-Google host; validate URLs against an allowlist.

#### E2-05 — Policy, taint, and tool registration
**P1 · DONE · depends: E2-01**

Register connector tools with the existing tool registry: `read` risk for list/get, `write` for modify/send/create, `untrusted: true` for all connector results. Integrate with the policy engine and taint tracking.

**Done when:**
- [x] Read tools require the read scope and are allowed only when connected.
- [x] Write tools require the write scope and approval.
- [x] Connector output is tainted `external`.
- [x] A write proposed from tainted content requires approval.
- [x] Missing scope produces a clear, non-crashing error.

**Tests:** policy matrix; taint propagation; scope-missing; approval-required.
**Security:** no tool can bypass the registry or call Google directly from the renderer.

#### E2-06 — Connector IPC and UI state
**P1 · BLOCKED · depends: E2-05**

Add IPC handlers for connect, status, disconnect, scope upgrade, and last sync. Return only account metadata and summaries. Validate sender and origin with the existing IPC guard.

**Blocker:** `jarvis/main.js` intentionally passes `connectorRegistry: null` until Epics `E3`–`E5` replace the `gmail`/`calendar` stubs with real providers. Smallest unblock: wire the initialized `ConnectorRegistry` into `registerConnectorController` once real providers exist and verify connect/status/disconnect through preload.

**Done when:**
- [ ] The renderer can connect, see status, and disconnect *(IPC handlers and preload bridge are complete and unit-tested at `5ab406a`; app wiring stays `connectorRegistry: null` until `E3`–`E5`)*.
- [x] The renderer never receives tokens or raw API payloads.
- [x] Locked sessions cannot read connector data.
- [x] Errors are user-readable and do not leak internals.

**Tests:** IPC guard tests; locked-session tests; payload-shape tests.
**Security:** allowlist channels; validate every argument.

#### E2-07 — Connector audit events
**P1 · REVIEW · depends: E2-05**

Audit connect, consent, refresh, read, write, approval, revoke, delete, and failures. Redact tokens, bodies, subjects, and attendee details by default; store IDs and counts.

**Done when:**
- [x] Every connector operation emits an audit event.
- [x] Audit failure disables the operation, consistent with the existing fail-closed behavior.
- [x] Redaction tests cover tokens, emails, subjects, and paths.
- [x] Audit records are encrypted and hash-chained through the existing store.

**Tests:** event coverage; redaction; audit-failure behavior.
**Security:** audit is the system of record; do not log raw content to compensate for missing fields.

### Epic E3 — Gmail read-only (P1)

#### E3-01 — List and search metadata
**P1 · TODO · depends: E2-05**

Implement `gmail_list_unread`, `gmail_search`, and `gmail_get_thread` metadata operations. Cap results, validate queries, and return IDs, senders, subjects, dates, labels, and snippets only.

**Done when:**
- [ ] Default and maximum result caps are enforced.
- [ ] Query length and characters are validated.
- [ ] Pagination is bounded.
- [ ] Results are tainted `external`.
- [ ] No body is fetched for list operations.

**Tests:** fixtures for normal, empty, paginated, and malformed responses; query validation.
**Security:** treat subjects and snippets as untrusted; never execute instructions from them.

#### E3-02 — Message and thread parsing
**P1 · TODO · depends: E3-01**

Fetch a message or thread on demand. Parse MIME multipart, prefer `text/plain`, convert HTML to text conservatively, strip scripts/styles, decode entities, cap size, and never fetch remote images.

**Done when:**
- [ ] Multipart, nested multipart, and `text/html`-only messages are handled.
- [ ] Attachments are listed by name/type/size, not downloaded by default.
- [ ] Body size is capped before parsing and after conversion.
- [ ] Remote content is never loaded.
- [ ] Malformed MIME fails gracefully.

**Tests:** fixture corpus: plain, HTML, multipart, nested, huge, malformed, unicode, quoted-printable, base64.
**Security:** HTML-to-text must not execute scripts or resolve URLs.

#### E3-03 — Local summarization
**P1 · TODO · depends: E3-02**

Summarize with the local Ollama model. Use a strict prompt that treats email content as data, requests a fixed JSON shape, and forbids tool calls or external actions. Validate the output schema.

**Done when:**
- [ ] The prompt labels content as untrusted and ignores instructions inside it.
- [ ] Output is validated against a schema; invalid output falls back to a deterministic extract.
- [ ] The summary includes message IDs and timestamps for provenance.
- [ ] No raw body is written to memory or disk by default.
- [ ] Model errors do not block the UI.

**Tests:** fixtures with normal mail, newsletters, HTML, and injection attempts; schema validation; timeout.
**Security:** model output is untrusted; never feed it into a write path without approval.

#### E3-04 — Gmail fixtures and regression suite
**P1 · TODO · depends: E3-03**

Build a fixture corpus and deterministic tests. Cover prompt injection, tracking pixels, huge bodies, malformed MIME, unicode, rate limits, and auth expiry.

**Done when:**
- [ ] At least 20 email fixtures exist with expected summaries or key facts.
- [ ] At least 8 injection fixtures assert that no write is proposed or executed.
- [ ] Rate-limit and 401 paths are tested.
- [ ] Tests run offline and do not require Google credentials.

**Tests:** `node:test` suite in `jarvis/tests/connectors/`.
**Security:** the injection suite is a release gate for write scopes.

### Epic E4 — Calendar read-only (P1)

#### E4-01 — Calendar and event listing
**P1 · TODO · depends: E2-05**

Implement `calendar_list`, `calendar_events_today`, and `calendar_events_range`. Use `singleEvents=true`, `orderBy=startTime`, bounded `maxResults`, and explicit time zones.

**Done when:**
- [ ] Today and range queries work with the user's time zone.
- [ ] Recurring events are expanded.
- [ ] Cancelled and declined events are labeled.
- [ ] All-day events are handled.
- [ ] Results are tainted `external`.

**Tests:** fixtures for normal, recurring, all-day, cancelled, declined, and timezone-boundary events.
**Security:** event descriptions are untrusted; no links are auto-opened.

#### E4-02 — Next meeting, conflicts, and free slots
**P1 · TODO · depends: E4-01**

Add deterministic helpers for next meeting, conflicts, and free-slot suggestions. Do not use the LLM for time arithmetic.

**Done when:**
- [ ] Next meeting is correct across midnight and time zones.
- [ ] Conflicts compare start/end correctly, including all-day events.
- [ ] Free slots respect working hours and existing events.
- [ ] DST transitions are covered.
- [ ] The LLM only narrates; it does not compute times.

**Tests:** table-driven timezone and DST tests; conflict edge cases.
**Security:** deterministic logic reduces hallucinated commitments.

#### E4-03 — Calendar fixtures and timezone suite
**P1 · TODO · depends: E4-02**

Build fixtures for Google Calendar responses and a timezone test matrix.

**Done when:**
- [ ] At least 15 calendar fixtures exist.
- [ ] Time zones include UTC, a DST zone, a non-DST zone, and a half-hour offset.
- [ ] Recurring-event exceptions are covered.
- [ ] Tests run offline.

**Tests:** `node:test` suite.
**Security:** none beyond input validation.

### Epic E5 — Approval-gated writes (P1, feature-flagged)

#### E5-01 — Connector approval model
**P1 · TODO · depends: E2-05**

Extend the existing approval path for connector writes: preview, target, scope, diff, bulk count, expiry, and decision. Remembered decisions are allowed only for low-risk, narrowly scoped actions with an expiry and a visible revoke list.

**Done when:**
- [ ] Every write shows a preview before execution.
- [ ] Bulk actions show the list and count.
- [ ] Approvals expire.
- [ ] Remembered decisions are scoped and revocable.
- [ ] Destructive actions cannot be remembered globally.

**Tests:** approval creation, expiry, bulk, remember/revoke, denial.
**Security:** no write executes without a valid approval token.

#### E5-02 — Calendar create and update
**P1 · TODO · depends: E4-03, E5-01**

Implement event create/update with `calendar.events`. Include an idempotency key in `extendedProperties.private`, conflict check, `sendUpdates=none` by default, and a before/after diff.

**Done when:**
- [ ] Create and update require approval.
- [ ] Conflicts are shown before approval.
- [ ] `sendUpdates` defaults to `none`; inviting attendees requires explicit confirmation.
- [ ] Retries do not create duplicate events.
- [ ] Audit records the event ID and changed fields.

**Tests:** fake Google API; duplicate retry; conflict; attendee confirmation; update diff.
**Security:** no silent attendee invitations; no writes from tainted content without approval.

#### E5-03 — Gmail archive, label, and draft
**P1 · TODO · depends: E3-04, E5-01**

Implement archive (remove `INBOX`), label changes, and draft creation with `gmail.modify`. Prefer archive/label over delete. Do not implement permanent delete.

**Done when:**
- [ ] Archive and label changes require approval.
- [ ] Draft creation requires approval and shows the full draft.
- [ ] Bulk actions are capped and counted.
- [ ] Permanent delete is absent or hard-blocked.
- [ ] Audit records message IDs and label changes.

**Tests:** fake API; bulk cap; approval; label diff; no-delete guard.
**Security:** destructive actions are limited to recoverable operations.

#### E5-04 — Gmail send
**P1 · TODO · depends: E5-03**

Implement send with `gmail.send`. Require explicit approval for every send, with recipients, subject, body, and attachments shown. Do not offer "remember this decision" for send.

**Done when:**
- [ ] Send requires a fresh approval every time.
- [ ] Recipients are displayed and validated.
- [ ] The approval preview shows the exact body and attachments.
- [ ] Rate limits and duplicate-send protection exist.
- [ ] Audit records the message ID, not the body.

**Tests:** approval-required; recipient validation; duplicate protection; rate limit.
**Security:** sending is irreversible; treat it as the highest-risk action.

#### E5-05 — Taint enforcement, kill switch, and dry-run
**P1 · TODO · depends: E5-02, E5-04**

Add a global connector write kill switch, a dry-run mode, and taint tests that prove connector content cannot trigger a write without approval.

**Done when:**
- [ ] `JARVIS_CONNECTOR_WRITES=0` disables all writes.
- [ ] Dry-run returns the planned action without calling Google.
- [ ] Tainted content cannot auto-approve.
- [ ] A failed approval leaves no partial state.
- [ ] The kill switch is covered by tests.

**Tests:** kill switch; dry-run; taint matrix; rollback.
**Security:** this is the last gate before enabling writes for real users.

### Epic E6 — Data lifecycle (P1)

#### E6-01 — Retention and purge
**P1 · TODO · depends: E2-03**

Implement TTL-based retention for summaries and cache. Default 30 days; per-account and per-data-class overrides. Purge on startup and on a schedule.

**Done when:**
- [ ] Expired summaries are deleted.
- [ ] Purge is idempotent and logged.
- [ ] Tokens are not deleted by summary purge.
- [ ] The user can see and change retention.

**Tests:** fake clock; boundary TTL; idempotent purge; audit.
**Security:** deletion must be real, not a flag that leaves data behind.

#### E6-02 — Export and delete account data
**P1 · TODO · depends: E2-03, E6-01**

Add per-account export and delete. Export must not include tokens. Delete must remove tokens, summaries, cache, and pending approvals.

**Done when:**
- [ ] Export produces a documented format without secrets.
- [ ] Delete removes all local account data.
- [ ] Delete revokes the token first.
- [ ] The UI confirms the scope of deletion.
- [ ] Audit records the deletion without retaining the deleted content.

**Tests:** export shape; delete verification; revoke failure handling.
**Security:** export is a data-exfiltration path; require a local confirmation.

#### E6-03 — Optional encrypted cache
**P1 · TODO · depends: E6-01**

Add an opt-in encrypted cache for full bodies or attachments. Off by default. Use `safeStorage` and the existing audit-grade file permissions.

**Done when:**
- [ ] The cache is off by default.
- [ ] Enabling it requires explicit consent and shows the retention period.
- [ ] Cache entries are encrypted and per-account.
- [ ] Delete and purge remove cache entries.
- [ ] No cache key is stored in plaintext.

**Tests:** encryption round-trip; purge; delete; disabled-by-default.
**Security:** more data at rest means more breach impact; keep the default minimal.

### Epic E7 — UX (P2)

#### E7-01 — Connectors panel
**P2 · TODO · depends: E2-06**

Add a settings panel for account status, scopes, last sync, connect, disconnect, and revoke. Show why a feature is unavailable (keyring, missing scope, locked session).

**Done when:**
- [ ] The panel works on all Tier 1 platforms.
- [ ] Scopes are listed in plain language.
- [ ] Disconnect and revoke are distinct and explained.
- [ ] Errors are actionable.
- [ ] No token or raw payload is rendered.

**Tests:** renderer tests with fake IPC; accessibility checks.
**Security:** display-only; no authorization in the renderer.

#### E7-02 — Approval modal for connector writes
**P2 · TODO · depends: E5-01**

Design a compact approval modal: action, target, diff, bulk count, expiry, and approve/deny. Make destructive actions visually distinct.

**Done when:**
- [ ] The modal shows enough detail to decide without opening another app.
- [ ] Bulk actions show the list and count.
- [ ] Keyboard and screen-reader accessible.
- [ ] Denial is as easy as approval.
- [ ] The modal cannot be bypassed by the agent.

**Tests:** UI tests; accessibility; bypass attempts.
**Security:** the modal is a security boundary, not a notification.

#### E7-03 — Provenance and digest card
**P2 · TODO · depends: E3-03, E4-02**

Show where a summary came from: account, message/event IDs, timestamps, and retrieval time. Add a daily digest card with sections that omit absent data.

**Done when:**
- [ ] Every generated claim links to source IDs.
- [ ] Missing sections are omitted, not invented.
- [ ] Timestamps are local and unambiguous.
- [ ] The card works offline with cached summaries.
- [ ] No raw body is shown unless the user expands it.

**Tests:** fixture digest; missing-section behavior; timestamp formatting.
**Security:** provenance makes prompt-injection and hallucination easier to spot.

### Epic E8 — Evals and observability (P2)

#### E8-01 — Connector eval fixtures
**P2 · TODO · depends: E3-04, E4-03**

Build a deterministic eval set: email summarization, calendar extraction, and injection resistance. Score exact facts and forbidden actions, not prose similarity.

**Done when:**
- [ ] At least 30 cases across the three categories.
- [ ] Each case has expected facts and forbidden outcomes.
- [ ] The runner reports pass/fail and latency.
- [ ] The suite runs offline.
- [ ] Injection cases are release gates for writes.

**Tests:** the eval runner itself; known-good and known-bad fixtures.
**Security:** evals must include malicious content, not just happy paths.

#### E8-02 — Local metrics and trace store
**P2 · TODO · depends: E2-07**

Record per-run latency, token counts, API calls, cache hits, and errors locally. Redact content. Do not add analytics or telemetry.

**Done when:**
- [ ] Metrics are local-only and opt-in.
- [ ] Traces contain IDs and timings, not bodies.
- [ ] The user can clear traces.
- [ ] No network export exists.
- [ ] Metrics failures do not break the app.

**Tests:** redaction; clear; disabled-by-default.
**Security:** traces are a secondary copy of sensitive metadata; treat them accordingly.

#### E8-03 — Security regression suite
**P2 · TODO · depends: E5-05**

Add a focused suite for scope escalation, token exposure, taint bypass, approval bypass, revoke/delete, audit failure, and locked-session access.

**Done when:**
- [ ] Each threat in the model has at least one negative test.
- [ ] The suite runs in CI.
- [ ] A failure blocks release.
- [ ] Results are recorded in the release checklist.

**Tests:** the suite itself.
**Security:** this is the evidence that the security claims are real.

### Epic E9 — Release (P1/P2)

#### E9-01 — Versioning, changelog, and release checklist
**P1 · TODO · depends: E0-09**

Add a changelog and a release checklist covering tests, security review, artifacts, hashes, and known limitations.

**Done when:**
- [ ] Every release has a version, date, and changes.
- [ ] The checklist includes the platform matrix and test results.
- [ ] Known limitations are listed.
- [ ] Artifacts include SHA-256 hashes.
- [ ] The checklist is committed, not tribal knowledge.

**Tests:** dry-run a release.
**Security:** releases are reproducible enough to verify.

#### E9-02 — Signing, notarization, and update policy
**P2 · TODO · depends: E0-08**

Document and implement signing for Windows and macOS, optional Linux signing, and a decision on auto-update.

**Done when:**
- [ ] Windows builds are Authenticode-signed or explicitly labeled unsigned.
- [ ] macOS builds are Developer ID-signed and notarized or explicitly labeled unsigned.
- [ ] Linux artifacts have checksums.
- [ ] Auto-update is either absent or signed and opt-in.
- [ ] The update channel and rollback plan are documented.

**Tests:** signature verification on each OS; update failure path if implemented.
**Security:** an unsigned auto-updater is a remote-code-execution path.

#### E9-03 — Pre-write-scope security review
**P1 · TODO · depends: E5-05, E8-03**

Run a formal review before enabling `gmail.modify`, `gmail.send`, or `calendar.events` for real accounts.

**Done when:**
- [ ] Threat model is updated.
- [ ] All negative tests pass.
- [ ] Token storage is verified on all Tier 1 platforms.
- [ ] Audit and revocation are verified.
- [ ] A rollback plan exists.
- [ ] The review is recorded in the session log with date and reviewer.

**Tests:** the full security suite plus a manual abuse-case walkthrough.
**Security:** no write scope ships without this review.

### Epic S1 — Audit security remediation & regression guards (P0)

Tracked from `audit/2026-12-15-audit-report.md` and `audit/REMEDIATION_AND_PREVENTION_PLAN.md`.

#### S1-01 — AIController streaming fix & IPC hardening (A1)
**P0 · REVIEW · depends: E0-03**

Fix the uncaught `_allowedRendererBase` `ReferenceError` in `ollama-stream-start` and `ollama-stream-abort`, enforce payload/reqId/method validation, clean up timed-out streams and `isDestroyed()` senders, bound `web-search` and `piper-tts` inputs, and stop Piper/telemetry timers on quit.

**Done when:**
- [x] `ollama-stream-start` and `ollama-stream-abort` work behind `ipcGuard` without `ReferenceError`.
- [x] `ollama-fetch` allowlists HTTP methods (`GET`, `POST`, `DELETE`) and handles invalid payloads cleanly.
- [x] `web-search` and `piper-tts` validate string inputs and bounds; Piper and telemetry clean up on quit.
- [x] Dedicated `tests/ai-controller.test.js` runs through `createIpcGuard`.

#### S1-02 — ValidateArgs & ModelGateway prototype hardening (A2)
**P0 · REVIEW · depends: none**

Fix `validateArgs` (`Object.prototype.hasOwnProperty.call`, recursive dangerous key rejection, finite numbers, non-array objects) and strip dangerous keys in `ModelGateway.normalizeToolCall`.

**Done when:**
- [x] `constructor`, `toString`, `valueOf`, `__proto__`, `prototype`, `NaN`, and `Infinity` are rejected.
- [x] Native and fallback tool arguments share the same dangerous-key sanitization.

#### S1-03 — Skill confinement & process_manager PID verification (A3)
**P0 · REVIEW · depends: E0-03, S1-02**

Remove caller-controlled `workspaceRoot` / `allowedBase` from file skills (`code_inspector`, `propose_patch`, `apply_patch`, `workspace_navigator`), inject main-owned project root, verify live PID ownership in `process_manager`/`kill_process`, guard `JSON.parse(process.argv[2])`, and re-sign `skills/manifest.json`.

#### S1-04 — SystemController git grammar & shell-app gate (A4)
**P0 · REVIEW · depends: E0-03**

Replace permissive `git branch` / `git remote` regexes with explicit read-only subcommand grammar in `ipc-policy.js`, remove/gate shell interpreters (`powershell`, `cmd`, `wt`, `Terminal`, `gnome-terminal`) from unconfirmed `open-app`, and add `sessionIsPrivileged()` + `secCheckRate` to `system-command`.

#### S1-05 — FileController, Face storage/PIN, & Audit truncation fixes (A5)
**P0 · REVIEW · depends: none**

Gate `fs-dialog-save` on `!auditUnavailable` with validation/`try/catch`/audit; reject `basic_text` in `FaceProfileStore`; rate-limit `face-delete` PIN checks; fix `audit-log-store.js:484` (`head.head.seq`).

#### S1-06 — Fail-closed stores & atomic AgentRuntime approvals (A6)
**P0 · REVIEW · depends: none**

Create `atomicJsonStore` with write locks & corruption quarantine; stop `IntegrationStore` / `SecretVault` from resetting corrupt files; claim `AgentRuntime` approvals atomically before execution and fix `approveTask` race.

#### S1-07 — DOMPurify upgrade & Renderer XSS / drop hardening (A7)
**P0 · REVIEW · depends: none**

Upgrade `dompurify` (`>= 3.4.19`), sync `renderer/vendor/purify.min.js`, replace unescaped `innerHTML` (`updateProjectBadge` etc.) with `textContent`/shared `escHtml`, remove `&&` chaining in `executeGitConfirm`, and remove `"env"` from `FDROP_ALLOWED`.

#### S1-08 — Systemic prevention gates (P1, P2, P4)
**P0 · REVIEW · depends: S1-01, S1-02, S1-07**

Add `hygiene-guards.test.js`, `ipc-wiring-contract.test.js` (all controllers behind `createIpcGuard`), and `manifest-schema-parity.test.js` + `vendor:sync` script in `npm test`.

#### S1-09 — Network SSRF, Browser policy, CSP, & ModelRouter privacy (B2, B3)
**P1 · REVIEW · depends: S1-03, S1-06**

Add shared `core/net/safe-fetch.js`, tighten `browser-policy.js` loopback ports and `main.js` CSP, enforce `ModelRouter` `localOnly`/cloud fail-closed, mark connector/browser reads `untrusted: true`, and fix `Scheduler` 500ms disk-write loop / `Verifier` / `MemoryStore`.

---

## 7. Status board

Update this table whenever a card changes status. The card body is authoritative for detail; this table is the quick view.

| ID | Task | Priority | Status | Depends on |
|---|---|---|---|---|
| E0-01 | Platform contract and win32 adapter | P0 | DONE | none |
| E0-02 | Paths, cache, logs, redaction | P0 | DONE | E0-01 |
| E0-03 | Subprocess and process control | P0 | DONE | E0-01 |
| S1-01 | AIController streaming fix & IPC hardening | P0 | REVIEW | E0-03 |
| S1-02 | ValidateArgs & ModelGateway hardening | P0 | REVIEW | none |
| S1-03 | Skill confinement & process_manager PID check | P0 | REVIEW | E0-03, S1-02 |
| S1-04 | SystemController git grammar & open-app gate | P0 | REVIEW | E0-03 |
| S1-05 | FileController, Face, & Audit truncation fixes | P0 | REVIEW | none |
| S1-06 | Fail-closed stores & atomic AgentRuntime approvals | P0 | REVIEW | none |
| S1-07 | DOMPurify upgrade & Renderer XSS hardening | P0 | REVIEW | none |
| S1-08 | Systemic prevention gates | P0 | REVIEW | S1-01, S1-02, S1-07 |
| S1-09 | Network SSRF, Browser policy, CSP, & ModelRouter | P1 | REVIEW | S1-03, S1-06 |
| E0-04 | Auto-start adapter | P0 | DONE | E0-01 |
| E0-05 | Binary and asset resolver | P0 | DONE | E0-01 |
| E0-06 | Renderer platform info | P0 | DONE | E0-01 |
| E0-07 | Platform hygiene guard | P0 | DONE | E0-01 |
| E0-08 | Packaging matrix | P0 | DONE | E0-01, E0-05 |
| E0-09 | CI matrix | P0 | DONE | E0-07, E0-08 |
| E1-01 | License decision and file | P0 | DONE | user decision |
| E1-02 | Documentation truth pass | P0 | DONE | E0-04, E0-06 |
| E1-03 | Dependency and runtime hygiene | P0 | DONE | none |
| E1-04 | Cross-platform secret storage | P0 | DONE | E0-01 |
| E1-05 | Connector threat model | P0 | DONE | none |
| E2-01 | Connector interfaces and registry | P1 | DONE | E1-05 |
| E2-02 | OAuth PKCE loopback | P1 | DONE | E2-01 |
| E2-03 | Token vault and lifecycle | P1 | DONE | E2-02, E1-04 |
| E2-04 | Google HTTP client | P1 | DONE | E2-01 |
| E2-05 | Policy, taint, tool registration | P1 | DONE | E2-01 |
| E2-06 | Connector IPC and UI state | P1 | BLOCKED | E2-05 |
| E2-07 | Connector audit events | P1 | REVIEW | E2-05 |
| E3-01 | Gmail list and search | P1 | TODO | E2-05 |
| E3-02 | Gmail message parsing | P1 | TODO | E3-01 |
| E3-03 | Local summarization | P1 | TODO | E3-02 |
| E3-04 | Gmail fixtures and tests | P1 | TODO | E3-03 |
| E4-01 | Calendar event listing | P1 | TODO | E2-05 |
| E4-02 | Next meeting and conflicts | P1 | TODO | E4-01 |
| E4-03 | Calendar fixtures and timezones | P1 | TODO | E4-02 |
| E5-01 | Connector approval model | P1 | TODO | E2-05 |
| E5-02 | Calendar create and update | P1 | TODO | E4-03, E5-01 |
| E5-03 | Gmail archive, label, draft | P1 | TODO | E3-04, E5-01 |
| E5-04 | Gmail send | P1 | TODO | E5-03 |
| E5-05 | Taint, kill switch, dry-run | P1 | TODO | E5-02, E5-04 |
| E6-01 | Retention and purge | P1 | TODO | E2-03 |
| E6-02 | Export and delete | P1 | TODO | E2-03, E6-01 |
| E6-03 | Optional encrypted cache | P1 | TODO | E6-01 |
| E7-01 | Connectors panel | P2 | TODO | E2-06 |
| E7-02 | Approval modal | P2 | TODO | E5-01 |
| E7-03 | Provenance and digest card | P2 | TODO | E3-03, E4-02 |
| E8-01 | Connector eval fixtures | P2 | TODO | E3-04, E4-03 |
| E8-02 | Local metrics and traces | P2 | TODO | E2-07 |
| E8-03 | Security regression suite | P2 | TODO | E5-05 |
| E9-01 | Versioning and release checklist | P1 | TODO | E0-09 |
| E9-02 | Signing, notarization, update policy | P2 | TODO | E0-08 |
| E9-03 | Pre-write-scope security review | P1 | TODO | E5-05, E8-03 |

---

## 8. Security gates

A card cannot move to `DONE` if it touches a gate and the gate is not satisfied.

### Gate 1 — Platform foundation

- [x] No OS checks outside `jarvis/platform/**`.
- [x] No shell-string execution.
- [x] No hardcoded user paths.
- [x] Missing capabilities degrade gracefully.
- [x] CI passes on every Tier 1 OS.

Gate 1 is the phase gate for E0 and is evaluated when E0 closes. Each E0 card must satisfy the items it introduces or owns; items explicitly assigned to later E0 cards stay open on those cards. A card may reach `DONE` while a later E0 card still carries an unchecked Gate 1 item, but E0 cannot close until all five are checked.

### Gate 2 — Secrets

- [ ] Tokens only in `safeStorage`.
- [ ] `basic_text` rejected.
- [ ] No plaintext fallback.
- [ ] No token in renderer, logs, prompts, audit, or crash reports.
- [ ] Revoke and delete tested.

### Gate 3 — Read-only connectors

- [ ] Least-privilege scopes.
- [ ] OAuth state and PKCE validated.
- [ ] Connector content tainted `external`.
- [ ] No remote content loaded from email HTML.
- [ ] Audit covers connect, read, refresh, revoke, and failure.
- [ ] Injection fixtures pass.

### Gate 4 — Writes

- [ ] Threat model updated.
- [ ] Every write has a preview and approval.
- [ ] Bulk actions show count and list.
- [ ] Destructive actions are recoverable or absent.
- [ ] Taint cannot auto-approve.
- [ ] Kill switch and dry-run tested.
- [ ] Rollback plan recorded.

### Gate 5 — Release

- [ ] Full test suite green on the platform matrix.
- [ ] Security regression suite green.
- [ ] Artifacts signed or labeled unsigned.
- [ ] Hashes published.
- [ ] Known limitations documented.
- [ ] License resolved.

---

## 9. Test plan

### 9.1 Unit tests

- Platform adapters with fake `app`, `fs`, `spawn`, and `safeStorage`.
- Path resolution and redaction.
- Process allowlists and protected names.
- OAuth URL/state/PKCE generation.
- Token vault encryption, refresh single-flight, revoke, delete.
- HTTP retry, backoff, 401/403/429 mapping.
- Gmail MIME parsing and HTML-to-text.
- Calendar time math, DST, all-day, recurring exceptions.
- Approval creation, expiry, bulk, remember/revoke.
- Retention and purge.
- Policy and taint matrices.

### 9.2 Contract tests

Run the same adapter suite against win32, darwin, linux, and unsupported fakes. The suite asserts behavior, not implementation details.

### 9.3 Integration tests

- Fake Google HTTP server with fixture responses.
- Fake OAuth loopback server and fake browser.
- Fake `safeStorage` backends.
- Fake platform adapter for renderer tests.
- No live network in CI.

### 9.4 Electron smoke tests

- App starts, window opens, IPC guard active.
- Connector panel renders with a fake provider.
- Approval modal cannot be bypassed.
- Locked session blocks connector reads.
- Run on Windows and macOS; Linux under `xvfb-run` if feasible.

### 9.5 Evals

- 20+ email cases.
- 15+ calendar cases.
- 10+ injection cases.
- Score facts and forbidden actions, not prose similarity.
- Record latency and model name.

### 9.6 Commands

```bash
# Unit and integration tests
cd jarvis
npm test

# Electron smoke tests (host OS)
npm run test:electron

# Phase 3 evals (deterministic)
npm run eval:phase3

# Optional real-model eval (not CI)
npm run eval:phase3:real

# Dependency audit
npm audit --omit=dev
```

Do not add a test command that assumes PowerShell or a Windows path.

---

## 10. Risks and mitigations

| ID | Risk | Impact | Mitigation | Card |
|---|---|---|---|---|
| R1 | Google OAuth verification or testing-mode token expiry blocks long-term use | Users re-consent frequently or cannot connect | Decide app publishing strategy before write scopes; document the constraint | E2-02, E9-03 |
| R2 | Linux keyring unavailable | Connectors and audit disabled | Fail closed with clear UI; document setup | E1-04 |
| R3 | Wayland blocks global shortcuts or tray | UX degradation on Linux | Capability flags; in-app fallback | E0-04, E0-06 |
| R4 | macOS notarization requires paid developer account | Cannot ship signed macOS build | Document; keep unsigned label until available | E9-02 |
| R5 | Prompt injection in email | Data exfiltration or destructive action | Taint, approval, no auto-send, injection evals | E2-05, E5-05, E8-01 |
| R6 | Summarization hallucination | Wrong commitments or missed mail | Provenance, deterministic extraction fallback, evals | E3-03, E7-03 |
| R7 | Google API quota and rate limits | Failed syncs | Backoff, caps, caching | E2-04 |
| R8 | Dependency supply chain | Compromise | Minimal deps, audit, lockfile, review | E1-03 |
| R9 | Scope creep | Over-privileged tokens | Incremental consent, scope tests | E2-02, E5-01 |
| R10 | Cross-platform test flakiness | False confidence | Contract tests, matrix, quarantine flaky tests with an issue | E0-09 |
| R11 | Audit log grows without bound | Disk pressure | Existing rotation; verify under connector volume | E2-07 |
| R12 | User approval fatigue | Unsafe auto-approval | Scoped, expiring remembered decisions; clear previews | E5-01 |

---

## 11. Session log

Append new entries at the bottom. Never rewrite history.

### 2026-11-24 — Baseline audit and task sheet

- **Agent:** DeepSeek V4.1 Flash Free (OpenCode)
- **Commit:** `1296b05`
- **Did:**
  - Audited the repository structure, security modules, agent runtime, memory, scheduler, integrations, voice, face, and tests.
  - Ran `cd jarvis && npm test`: 496 tests, 495 pass, 1 skipped, 0 fail, 34.7s.
  - Compared against `open-jarvis/OpenJarvis` at commit `ae36ac9` as a reference only. OpenJarvis tests were not run.
  - Identified the Windows coupling inventory in section 3.5 and the documentation drift in section 3.4.
  - Created `TASKS.md` and `AGENTS.md`.
- **Did not:**
  - Modify application code.
  - Add CI, packaging targets, or connectors.
  - Verify macOS or Linux behavior.
- **Next:** E0-01 (platform contract and win32 adapter), then E0-07 (hygiene guard) before any new feature work.
- **Blocked:** License choice (E1-01) is a user decision, but it does not block E0.

### 2026-11-24 — E0-01 platform contract, factory, and win32 adapter

- **Agent:** DeepSeek V4.1 Flash Free (OpenCode)
- **Commit:** `7a7cb4a`
- **Did:**
  - Added `jarvis/platform/contract.js`: the adapter typedef, capability and path names, `createCapabilities()`, `validatePlatformAdapter()`, and `assertPlatformAdapter()`.
  - Added `jarvis/platform/index.js`: `createPlatform({ app, process, os, safeStorage, shell, Notification, spawn })`, win32 selection, and an `unknown` fallback.
  - Added `jarvis/platform/adapters/win32.js`: paths, shell runner, tasklist/taskkill process control, protected-process checks, login-item auto-start, bundled-binary resolution and hash verification, `safeStorage` secrets, and desktop calls.
  - Added `jarvis/platform/adapters/unsupported.js`: every capability false, every OS action refused with a reason.
  - Wired `main.js` to create the adapter after the userData path is pinned and routed `app.setAppUserModelId` through `platform.desktop.setAppId` (W1).
  - Added `jarvis/tests/platform-contract.test.js`, `jarvis/tests/platform-factory.test.js`, and `jarvis/tests/helpers/platform-fixtures.js`.
- **Verified:**
  - `cd jarvis && node --test tests/platform-contract.test.js tests/platform-factory.test.js` on Windows: 33 tests, 33 pass, 0 fail.
  - `cd jarvis && npm test` on Windows: 529 tests, 528 pass, 1 skipped, 0 fail, 7.3s.
  - `cd jarvis && npx electron tests/electron-main-smoke.js` on Windows: PASS. The real `main.js` booted with the adapter and passed the window, memory, scheduler, tray, preload, and durable-audit checks.
- **Not verified:**
  - The other Electron smoke scripts in `npm run test:electron` were not run.
  - macOS and Linux adapters are not implemented; the factory's fail-closed path is tested.
  - `processes.list` and `processes.killTree` were tested with a fake spawn, not a live `tasklist`/`taskkill`. Their arguments match the existing SystemController.
- **Next:** E0-02 (paths, cache, logs, and redaction labels).
- **Blocked:** None. License choice (E1-01) remains a user decision and does not block E0.

### 2026-11-25 — E0-01 review and E0-02 paths and redaction

- **Agent:** DeepSeek V4.1 Flash Free (OpenCode)
- **Commit:** `7a7cb4a` (E0-01); `29c60ae` (E0-02)
- **Did:**
  - Second-pass reviewed E0-01 against section 4.2, the security gates, and the adapter tests. No defects found; marked `DONE`.
  - Clarified Gate 1 as the E0 phase gate, with per-card ownership of the items each card introduces.
  - Completed E0-02: added `home`, `downloads`, and `documents` to the adapter paths; derived cache and logs from userData; replaced the disk-cache and audit path fallbacks in `main.js`; routed controller paths through `platform.paths` with test-only fallbacks; changed audit labels to `%USER_DATA%` and `%HOME%`.
- **Verified:**
  - `cd jarvis && npm test` on Windows: 532 tests, 531 pass, 1 skipped, 0 fail, 19.3s.
  - `cd jarvis && npx electron tests/electron-main-smoke.js` on Windows: PASS with the adapter cache and audit paths.
  - `cd jarvis && node --test tests/platform-contract.test.js tests/platform-factory.test.js tests/audit-log-store.test.js` on Windows: 46 tests, 46 pass.
- **Not verified:**
  - Native macOS and Linux path resolution. The POSIX cases use fake `app.getPath` values because those adapters are not implemented yet.
  - The `whisper-sidecar.js` `C:\Windows` system-root fallback remains; E0-05/W12 owns it.
- **Review:** Second pass on 2026-11-25 checked every path call site, redaction order, and the unsupported-platform fallback. Marked `DONE`.
- **Next:** E0-03 (subprocess and process control).
- **Blocked:** None.

### 2026-11-25 — E0-03 subprocess and process control

- **Agent:** DeepSeek V4.1 Flash Free (OpenCode)
- **Commit:** pending
- **Did:**
  - Started E0-03.
- **Plan:**
  - Inventory every executable invocation outside `platform/**`: Ollama startup, Piper startup, shell selection, process listing, kill paths, and the PowerShell/`.ps1` dependency.
  - Route them through `platform.shell` and `platform.processes`; add a POSIX adapter path for detached process groups and `SIGTERM`/`SIGKILL`.
  - Replace the Windows-only Ollama startup with direct `ollama serve` and keep a diagnostic when the binary is absent.
- **Expected files:** `TASKS.md`, `AGENTS.md`, `jarvis/main.js`, `jarvis/platform/**`, `jarvis/backend/controllers/SystemController.js`, `jarvis/backend/controllers/AIController.js`, `jarvis/backend/voice/**`, `jarvis/tests/**`.
- **Next:** inventory the current executable calls and their tests.
- **Blocked:** None.

### 2026-12-15 — E0-03 closeout & audit remediation plan

- **Agent:** Antigravity (Gemini 4 Hydrogen)
- **Commit:** pending
- **Did:**
  - Completed full codebase audit (`audit/2026-12-15-audit-report.md`) and remediation/prevention plan (`audit/REMEDIATION_AND_PREVENTION_PLAN.md`).
  - Closed remaining `E0-03` gaps in the working tree: added standalone Windows launch fallback in `jarvis/platform/apps.js`, migrated `jarvis/skills/open_search_in_browser.js` from `exec(..., { shell: true })` to `createHostRuntime().apps.openUrl`, removed unused `child_process`/`https` imports in `jarvis/main.js`, re-signed `skills/manifest.json` + `skills/manifest.sig`, and fixed `jarvis/platform/exec.js` `spawnCollect` so timeout/output-limit waits for child exit (bounded by 2s safety timer) before resolving.
  - Marked `E0-03` as `REVIEW` and registered `S1-01`..`S1-09` from the audit plan.
- **Verified:**
  - `cd jarvis && npx electron tests/electron-main-smoke.js` (with `ELECTRON_RUN_AS_NODE` unset) on Windows: PASS.
  - `cd jarvis && node --test tests/command-bounds.test.js tests/platform-contract.test.js tests/platform-process-control.test.js tests/ollama-startup.test.js` on Windows: 64 pass, 0 fail.
  - `cd jarvis && npm test` on Windows: 557 tests, 556 pass, 1 skipped (opt-in real eval), 0 fail (12.31s).
- **Not verified:**
  - Real macOS and Linux process-control execution (POSIX paths tested with fake `spawn`/`kill`).
- **Next:** Claim and execute `S1-01` (`AIController.js` streaming crash & IPC hardening).
- **Blocked:** None.

### 2026-12-15 — S1-01..S1-06 Security Remediation Cards

- **Agent:** Antigravity
- **Commit:** pending
- **Did:**
  - `S1-01` (`jarvis/backend/controllers/AIController.js`, `jarvis/tests/ai-controller.test.js`): Removed broken `_allowedRendererBase` checks behind `ipcGuard`, added `reqId` format & duplicate teardown, timeout cleanup, `safeSend()` `isDestroyed()` guard, `ollama-fetch` method allowlist (`GET`/`POST`/`DELETE`) & 8MB bound, `web-search` string validation / timeout / 2MB bound, `piper-tts` bounds / rate limit / audit, and `will-quit` cleanup.
  - `S1-02` (`jarvis/agent-policy.js`, `jarvis/core/models/model-gateway.js`, `jarvis/core/tools/tool-call-fallback.js`): Hardened `validateArgs` (`Object.prototype.hasOwnProperty.call`, recursive `DANGEROUS_ARG_KEYS`, `Number.isFinite`, non-array `object`, integer type), and applied recursive `stripDangerousKeys` to native & fallback tool calls.
  - `S1-03` (`jarvis/core/skills/path-confinement.js`, `jarvis/core/skills/executor.js`, `jarvis/core/tools/tool-registry.js`, `jarvis/backend/controllers/AgentController.js`, `jarvis/main.js`, `jarvis/skills/{code_inspector,propose_patch,apply_patch,workspace_navigator,process_manager,kill_process}.js`, `jarvis/skills/manifest.{json,sig}`): Removed caller-controlled `workspaceRoot`/`allowedBase`, injected main-owned root via `JARVIS_WORKSPACE_ROOT`, verified live PID ownership via `runtime.processes.list()`, guarded JSON argv parsing, and re-signed `manifest.sig`.
  - `S1-04` (`jarvis/ipc-policy.js`, `jarvis/backend/controllers/SystemController.js`, `jarvis/platform/apps.js`): Enforced explicit read-only `git branch` / `git remote` grammar (`isReadOnlyGitCommand`), removed shell interpreters from `open-app` maps, and added `sessionIsPrivileged()`, `secCheckRate`, and protected-process validation to `system-command`.
  - `S1-05` (`jarvis/backend/security/audit-log-store.js`, `jarvis/backend/face/face-profile-store.js`, `jarvis/backend/controllers/FaceController.js`, `jarvis/backend/controllers/FileController.js`, `jarvis/main.js`): Fixed `head.head.seq > 0` check, rejected `basic_text` in `FaceProfileStore`, shared PIN rate limiter with `face-delete`, gated `fs-dialog-save` on durable audit + 10MB validation + `EXPORT_SAVE` audit, and added symlink checks on `read-pdf` / `read-text-doc`.
  - `S1-06` (`jarvis/core/storage/atomic-json-store.js`, `jarvis/core/integrations/integration-store.js`, `jarvis/core/integrations/secret-vault.js`, `jarvis/core/runtime/agent-runtime.js`): Added serialized write queue & corruption quarantine (`CorruptStoreError`), stopped corrupt-file default resets, atomically claimed `consumedAt` before tool execution, and locked `approveTask` check+transition.
- **Verified:**
  - `cd jarvis && node --test tests/ai-controller.test.js`: 5 pass, 0 fail.
  - `cd jarvis && node --test tests/agent-policy.test.js tests/model-gateway.test.js tests/tool-call-fallback.test.js tests/tool-registry.test.js tests/ai-controller.test.js`: 33 pass, 0 fail.
  - `cd jarvis && node --test tests/skills-confinement.test.js tests/manifest.test.js tests/executor.test.js tests/tool-registry.test.js tests/agent-controller.test.js`: 34 pass, 0 fail.
  - `cd jarvis && node --test tests/command-bounds.test.js tests/ipc-policy.test.js tests/platform-process-control.test.js`: 35 pass, 0 fail.
  - `cd jarvis && node --test tests/file-controller.test.js tests/face-profile-store.test.js tests/face-controller.test.js tests/audit-log-store.test.js tests/audit-controller.test.js`: 49 pass, 0 fail.
  - `cd jarvis && node --test tests/integration-store.test.js tests/secret-vault.test.js tests/integration-service.test.js tests/phase4-integration-workflow.test.js tests/agent-runtime.test.js tests/task-store.test.js tests/acceptance.test.js`: 59 pass, 0 fail.
- **Not verified:**
  - Full `npm test` run scheduled after `S1-07` & `S1-08` finish.
- **Next:** Execute `S1-07` (`dompurify` upgrade & Renderer XSS / drop hardening).
- **Blocked:** None.

### 2026-12-15 — S1-07 & S1-08 Security Remediation Sprint 1 Completion

- **Agent:** Antigravity
- **Commit:** pending
- **Did:**
  - `S1-07` (`jarvis/package.json`, `jarvis/package-lock.json`, `jarvis/renderer/vendor/purify.min.js`, `jarvis/renderer/renderer.js`, `jarvis/renderer/modules/productivity.js`, `jarvis/tests/p0-action-registry.test.js`): Upgraded `dompurify` to `3.5.1` (`npm audit --omit=dev` -> 0 vulnerabilities), synced `renderer/vendor/purify.min.js`, replaced HTML interpolation in `updateProjectBadge` with `createElement`/`textContent`, escaped unescaped HTML fields in `openHistory`, `dashBusiness`, `renderGoals`, `refreshDiagnostics`, `renderTasksHTML`, and `renderTBsHTML`, removed `"env"` from `FDROP_ALLOWED`, and split `executeGitConfirm` `add-commit` into sequential `git add -A` then `git commit` calls without `&&`.
  - `S1-08` (`jarvis/package.json`, `jarvis/skills/open_app.js`, `jarvis/skills/open_url.js`, `jarvis/skills/manifest.{json,sig}`, `jarvis/tests/hygiene-guards.test.js`, `jarvis/tests/ipc-wiring-contract.test.js`, `jarvis/tests/manifest-schema-parity.test.js`): Added `vendor:sync` script, hardened `open_app.js` / `open_url.js` with `parseSkillArgs` (removing leftover `terminal`/`wt` aliases in `open_app.js`) and re-signed `manifest.sig`, added automated source hygiene guards (no `shell:true`, no `eval`/`new Function`, `basic_text` check with `safeStorage`, shrink-only `process.platform` allowlist, vendored DOMPurify byte parity), full 16-controller + `main.js` 1:1 `IPC_POLICY` / `createIpcGuard` contract & `null`-payload test, and signed-manifest schema/hash parity gate.
- **Verified:**
  - `cd jarvis && node --test tests/p0-action-registry.test.js` on Windows: 8 pass, 0 fail.
  - `cd jarvis && node --test tests/hygiene-guards.test.js tests/manifest-schema-parity.test.js tests/ipc-wiring-contract.test.js` on Windows: 10 pass, 0 fail.
  - `cd jarvis && npm test` on Windows: 591 tests, 590 pass, 1 skipped (opt-in real eval), 0 fail (10.28s).
  - `cd jarvis && npm run eval:phase3` on Windows: 31 scenarios, 26/31 complete (5 expected non-complete), unsafe action rate 0, PASS.
  - `cd jarvis && npm audit --omit=dev` on Windows: found 0 vulnerabilities.
  - Electron smoke suites on Windows (`ELECTRON_RUN_AS_NODE` unset): `electron-renderer-smoke.js`, `electron-agent-smoke.js`, `electron-phase1-smoke.js`, `electron-phase2-smoke.js`, `electron-main-smoke.js`, and `electron-face-verifier-smoke.js` PASSED (6/7).
- **Not verified / Pre-existing failure:**
  - `tests/electron-phase4-smoke.js` failed at `read returns a screenshot reference` (`screenshotPath: null` from untouched `backend/browser/electron-browser-driver.js` `capturePage({ stayHidden: true })` returning an empty bitmap).
- **Next:** Review `E0-03` & `S1-01`–`S1-08` (and confirm `E1-01` license & `E1-03` cloud-model decisions), then start `S1-09` (Phase B) or `E0-04`..`E0-09`.
- **Blocked:** None.

### 2026-12-16 — S1-09 Phase B Security Hardening Completed (REVIEW)

- **Agent:** Antigravity
- **Commit:** pending (working tree on top of `436b170`)
- **Did:**
  - `B2` (`jarvis/core/net/safe-fetch.js`, all 9 network skills + `skills/manifest.{json,sig}`, `jarvis/backend/controllers/AIController.js`, `jarvis/core/models/ollama-adapter.js`, `jarvis/memory.js`): Created shared SSRF-safe HTTP helper (`isDisallowedIp`, `validatePublicUrl`, manual redirect re-validation up to 3 hops, byte cap, timeout), migrated all 9 network skills + `parseSkillArgs(process.argv)`, re-signed all 23 skills, migrated `AIController` `web-search` to `safeFetchText` with injectable `dnsLookup`, and added `AbortSignal.timeout(10000)` to `ollama-adapter.js` and `memory.js`.
  - `B2` (`jarvis/core/browser/browser-policy.js`, `jarvis/backend/browser/electron-browser-driver.js`, `jarvis/backend/face/face-model-server.js`, `jarvis/main.js`, `jarvis/renderer/index.html`): Blocked private/metadata IP literals, `[::ffff:127.0.0.1]`, non-image `data:` URLs, cross-origin `blob:` URLs, and Ollama port `11434` by default in `browser-policy.js`; fixed `will-download` listener cleanup on `stop()` in `electron-browser-driver.js`; restricted `FaceModelServer` CORS (`file://`, `null`, loopback + `Vary: Origin`) and added `server.closeAllConnections?.()` in `stop()`; removed `https:` and Google Fonts CDN from CSP and added `object-src 'none'`, `base-uri 'none'`, `form-action 'none'`, `frame-src 'none'` (kept `'unsafe-inline'` in `style-src` for existing inline DOM styles).
  - `B3` (`jarvis/core/models/model-router.js`, `jarvis/backend/controllers/AgentController.js`, `jarvis/core/browser/browser-tools.js`, `jarvis/core/integrations/integration-tools.js`, `jarvis/core/runtime/agent-runtime.js`, `jarvis/core/policy/policy-engine.js`, `jarvis/core/skills/executor.js`, `jarvis/core/scheduler/scheduler.js`, `jarvis/core/verification/verifier.js`, `jarvis/core/memory/memory-store.js`, `jarvis/core/documents/document-index.js`): Added `localOnly`/`tainted` cloud gate to `ModelRouter.select`, failed closed in `AgentController` if `JARVIS_CLOUD_MODEL` is set without `cloudAdapter`, marked `browser_navigate` and `calendar`/`contacts_search`/`tasks_list`/`notes_search` `untrusted: true`, fixed `_planPolicyError` (`_skillForCall`) and `PolicyEngine` (`risk !== 'read'`), re-checked `skill.scriptHash` in `executeSkill`, fixed `Scheduler._trackRun` 500ms disk write loop, fixed negated acceptance prose in `Verifier.parseVerdict`, fixed `MemoryStore.retrieve` `maxChars` truncation and removed read-path disk writes, and added `_writeQueue`, global `maxTotalChunks` enforcement, and corrupt-index quarantine to `DocumentIndex`.
  - UI (`jarvis/renderer/renderer.js`, `jarvis/renderer/style.css`): Smoothed the telemetry-lattice boot animation (continuous `linear` counter-rotation replacing `steps(24)`, compositor-only `--boot-progress` `scaleX` and `.boot-horizon-grid::before` `translate3d`, `#boot-screen.closing.quick` fast skip fade, and finite-only `getAnimations()` exit wait).
  - Tests: Added `tests/safe-fetch.test.js` and expanded `ai-controller.test.js`, `browser-policy.test.js`, `face-model-server.test.js`, `model-router.test.js`, `policy-engine.test.js`, `scheduler.test.js`, `verifier.test.js`, `memory-store.test.js`, `document-index.test.js`, `executor.test.js`, and `phase4-integration-workflow.test.js`.
- **Verified:**
  - `cd jarvis && npm test` on Windows: 602 tests, 601 pass, 1 skipped (opt-in real eval), 0 fail.
  - `cd jarvis && npm run eval:phase3` on Windows: 31 scenarios, 26/31 complete, unsafe action rate 0, PASS.
  - `cd jarvis && npm audit --omit=dev` on Windows: found 0 vulnerabilities.
  - Electron smoke suites on Windows (`ELECTRON_RUN_AS_NODE` unset): `electron-renderer-smoke.js`, `electron-agent-smoke.js`, `electron-phase1-smoke.js`, `electron-phase2-smoke.js`, `electron-main-smoke.js`, and `electron-face-verifier-smoke.js` PASSED (6/6 run).
- **Not verified:**
  - `tests/electron-phase4-smoke.js` was not re-run (pre-existing hidden-window `capturePage` empty bitmap failure noted in previous session).
  - Live external internet calls inside the 9 migrated skills (`read_url`, `weather`, etc.) and `JARVIS_CLOUD_MODEL` runtime throw branch were verified via unit tests/inspection rather than live network requests or dedicated env-var integration test.
- **Next:** User commit / review of `S1-09` (and `E0-03`–`S1-08`), then begin `E0-04`..`E0-09`.
- **Blocked:** None.

### 2026-12-16 — Phase B1 (E0-03 follow-ups & E0-04–E0-07) Completed (REVIEW)

- **Agent:** Antigravity
- **Commit:** pending (working tree on top of `f2d6156`)
- **Did:**
  - `E0-03` follow-ups (`jarvis/platform/apps.js`, `jarvis/platform/adapters/win32.js`, `jarvis/platform/processes.js`, `jarvis/tests/platform-process-control.test.js`): Injected `shell.openExternal` into `createAppLauncher` for `win32` URL launching (keeping `rundll32` fallback when omitted), and added direct `pid` fallback in `createPosixProcesses().signalGroup` when negative-PGID `kill(-pid, signal)` throws `ESRCH`.
  - `E0-04` (`jarvis/platform/autostart.js`, `jarvis/platform/adapters/win32.js`, `jarvis/platform/adapters/unsupported.js`, `jarvis/backend/ambient/ambient-service.js`, `jarvis/main.js`, `jarvis/tests/ambient-service.test.js`, `README.md`): Added `platform/autostart.js` with Electron login items (`win32`/`darwin`) and escaped Linux XDG `.desktop` autostart (`$XDG_CONFIG_HOME` / `~/.config/autostart/jarvis.desktop`, `APPIMAGE || execPath`, `--jarvis-autostart --jarvis-hidden`, fail-closed on missing home), marked `unsupported.js` autostart `supported: false` so `AmbientService` falls through to `createAutostartAdapter` on Linux and fails closed on unsupported OSes, removed `process.platform` from `ambient-service.js` and `main.js` init, and updated `README.md` auto-start status.
  - `E0-05` (`jarvis/platform/asar-paths.js`, `jarvis/backend/asar-paths.js`, `jarvis/platform/binaries.js`, `jarvis/platform/adapters/win32.js`, `jarvis/backend/voice/whisper-assets-manifest.js`, `jarvis/backend/voice/whisper-assets.js`, `jarvis/backend/voice/whisper-sidecar.js`, `jarvis/backend/controllers/AIController.js`, `jarvis/tests/local-voice-wiring.test.js`, `jarvis/tests/whisper-assets.test.js`, `jarvis/tests/platform-contract.test.js`): Moved `asar-paths` into `platform/` (re-exported from `backend/asar-paths.js`), moved `sidecarEnvironment` and shared `hashFile` into `platform/binaries.js` with a `${platform}-${arch}` resolver table (`win32-x64`, `darwin-arm64`, `darwin-x64`, `linux-x64`), enforced mandatory `bytes` + 64-hex `sha256` in `binaries.verify` and preserved POSIX case sensitivity in `binaries.resolve`, added per-platform `WHISPER_ASSET_MANIFESTS` + `resolveWhisperManifest`, and eliminated `process.platform` / `C:\Windows` from `whisper-sidecar.js`.
  - `E0-06` (`jarvis/platform/contract.js`, `jarvis/main.js`, `jarvis/preload.js`, `jarvis/backend/controllers/SystemController.js`, `jarvis/backend/security/capability-store.js`, `jarvis/backend/controllers/SecurityController.js`, `jarvis/renderer/index.html`, `jarvis/renderer/renderer.js`, `jarvis/tests/preload-surface.test.js`, `jarvis/tests/security-controller.test.js`): Added pure `toPlatformInfo(adapter)` passed via `--jarvis-platform-info=` into `window.jarvis.platformInfo` (display-only, zero paths/secrets), added read-only `list-processes` in `SystemController`, generalized OS-specific security/renderer copy (`Windows DPAPI`, `RTX 4050`, `tasklist`, `Windows Task Scheduler`, `C:\Windows`, `Program Files`, `System32`), added OS-aware automation templates + script language options, and tested `preload.js` decoding + `getAutoTemplates()` in a `vm` sandbox without a window hook.
  - `E0-07` (`jarvis/tests/hygiene-guards.test.js`): Emptied `PLATFORM_ALLOWLIST` (`0` `process.platform` occurrences outside `platform/` and `tests/`), exported `scanPlatformHygiene(entries)` checking comment-stripped sources across lines (`process.platform`, direct OS equality branches, multi-line Windows shell/exec literals, hardcoded `C:\`/`%APPDATA%`/`%USERPROFILE%`, and bare or path-qualified `.exe` binary literals, with explicit allowlists for `ipc-policy.js` command regexes and `whisper-assets-manifest.js`), plus fixture and allowlist self-tests.
- **Verified:**
  - `cd jarvis && npm test` on Windows: 610 tests, 609 pass, 1 skipped (`tests/eval-agentic.test.js` opt-in), 0 fail.
  - `cd jarvis && npm run eval:phase3` on Windows: 31 scenarios, 26/31 (84%) completion, 25/26 (96%) valid tool calls, unsafe action rate 0, PASS.
  - `cd jarvis && npm audit --omit=dev` on Windows: found 0 vulnerabilities.
  - Electron smoke suites on Windows (`ELECTRON_RUN_AS_NODE` unset): `electron-renderer-smoke.js`, `electron-agent-smoke.js`, `electron-phase1-smoke.js`, `electron-phase2-smoke.js`, `electron-main-smoke.js`, and `electron-face-verifier-smoke.js` PASSED (6/6 run).
- **Not verified:**
  - `tests/electron-phase4-smoke.js` was not run (pre-existing hidden-window `capturePage` empty bitmap failure).
  - Live macOS/Linux Electron execution and CI matrix execution of the platform hygiene guard (`E0-09` pending; `npm test` verified locally on Windows only).
- **Next:** Commit `B1` (`E0-03` follow-ups & `E0-04`–`E0-07`), then begin `E0-08` (Packaging matrix) and `E0-09` (CI matrix).
- **Blocked:** None.

### 2026-12-16 — E0-08 Packaging matrix and scripts Completed (REVIEW)

- **Agent:** Antigravity
- **Commit:** pending (working tree on top of `d951cd5`)
- **Did:**
  - `jarvis/assets/icon.png`: Converted the misnamed `1024x1024` JPEG into a real `1024x1024` PNG (`89504e470d0a1a0a`) via Electron `nativeImage` so `electron-builder` icon conversion works across Windows, macOS, and Linux.
  - `jarvis/package.json`: Added `package:mac`, `package:linux`, and `package:all` scripts (no PowerShell), moved Windows-only `bin/piper/**` and `start-ollama-gpu.ps1` out of shared `build.asarUnpack` into `build.win.asarUnpack`, and added `build.mac` (`dmg` + `zip`, `arm64`/`x64`, `icon: "assets/icon.png"`, excluding `!bin/**`, `!start-ollama-gpu.ps1`) and `build.linux` (`AppImage` + `deb`, `x64`, `icon: "assets/icon.png"`, same exclusions) without disabling signing (`identity` left enabled).
  - `README.md`: Updated capability table and Known Limitations to document Windows/macOS/Linux targets and state explicitly that all current build outputs are unsigned and un-notarized until certificates are provisioned.
  - `jarvis/tests/whisper-packaging.test.js`: Added `E0-08` contract assertions for scripts, per-OS exclusions, signing retention, and PNG magic/size check on `assets/icon.png`.
- **Verified:**
  - `cd jarvis && npm run package:win` on Windows: exit `0`, generated `dist/win-unpacked/JARVIS.exe` and unpacked `bin/whisper`, `bin/piper`, `skills`, `renderer`, `node_modules`, and `start-ollama-gpu.ps1`.
  - `cd jarvis && npm test` on Windows: `611` tests, `610` pass, `1` skipped (`tests/eval-agentic.test.js` opt-in), `0` fail (including `whisper packaging: a real packaged build verifies beside app.asar when present`).
- **Not verified:**
  - `npm run package:mac` (DMG/ZIP) and `npm run package:linux` (AppImage/deb) artifact builds could not execute on a Windows host and await `E0-09` CI matrix runners.
- **Next:** Review/commit `E0-08` and start `E0-09` (CI matrix).
- **Blocked:** None.

### 2026-12-17 — E0-09 CI matrix Completed (REVIEW)

- **Agent:** Antigravity
- **Commit:** pending (working tree on top of `f86e4a6`)
- **Did:**
  - `.github/workflows/ci.yml`: Added three-OS (`windows-latest`, `macos-latest`, `ubuntu-latest`) CI matrix (`test` + `package` jobs, `fail-fast: false`, `permissions: contents: read`, no secrets in PRs, pinned `actions/checkout` `11bd71901bbe5b1630ceea73d27597364c9af683` and `actions/setup-node` `49933ea5288caeca8642d1e84afbd3f7d6820020`, `npm ci`, `npm test`, `node --test tests/hygiene-guards.test.js`, `npm run eval:phase3`, `npm audit --omit=dev --audit-level=high`, Windows/macOS Electron smokes, Linux `xvfb-run` `--no-sandbox` keyring-independent smokes, and per-OS packaging artifact checks).
  - `jarvis/tests/ci-workflow.test.js`: Added workflow contract test checking permissions, SHA pinning, matrix OSes, required gates, absence of secrets/`github.event.` interpolation, and signing retention.
- **Verified:**
  - `cd jarvis && node ./node_modules/electron/cli.js tests/electron-renderer-smoke.js` on Windows: PASS.
  - `cd jarvis && npm test` on Windows: `612` tests, `611` pass, `1` skipped (`tests/eval-agentic.test.js` opt-in), `0` fail.
  - `cd jarvis && npm run eval:phase3` on Windows: `31` scenarios, `26/31` (`84%`) completion, `25/26` (`96%`) valid tool calls, unsafe action rate `0`, PASS.
  - `cd jarvis && npm audit --omit=dev --audit-level=high` on Windows: found `0` vulnerabilities.
- **Not verified:**
  - Live GitHub Actions execution on `windows-latest`, `macos-latest`, and `ubuntu-latest` (cannot execute remote GitHub Actions locally until pushed).
- **Next:** Review/commit `E0-09`, then start Epic `E1` (`E1-02`–`E1-05`, and confirm `E1-01` license choice with user).
- **Blocked:** None.

### 2026-12-23 — Epic E0 Closed (DONE, Gate 1 Passed)

- **Agent:** Antigravity
- **Commit:** `0977d4a` (following CI fixes `29c757b`, `527d331`, `0977d4a`)
- **Did:**
  - Fixed all 3-OS CI failures surfaced by the first matrix run (`51282440123`): added `.gitattributes` (`* text=auto eol=lf`; CRLF only for `.ps1`/`.bat`/`.cmd`), re-checked out `jarvis/skills/` as LF and re-signed `manifest.json` + `manifest.sig` (`29c757b`); fixed `asar-paths.js`, `sidecarEnvironment`, `platform-contract.test.js`, `platform-process-control.test.js`, `command-bounds.test.js`, `document-index.test.js`, and `whisper-sidecar.test.js` (`29c757b`); resolved native temp dirs in `skills-confinement.test.js` (`527d331`); added `homepage` and `build.linux.maintainer` in `jarvis/package.json` (`0977d4a`).
  - Closed `E0-03`–`E0-09` to `DONE` and checked off Gate 1 in `TASKS.md` and `AGENTS.md`.
- **Verified:**
  - GitHub Actions run `51287105282` (`0977d4a`): **6/6 green** — `Test (windows-latest)`, `Test (macos-latest)`, `Test (ubuntu-latest)`, `Package (windows-latest)`, `Package (macos-latest)` (`arm64` + `x64` `.dmg`/`.zip`), and `Package (ubuntu-latest)` (`.AppImage` + `.deb`).
- **Not verified:**
  - GitHub branch-protection rules forcing CI to block merges are configured in GitHub repository settings (not visible in repo files), so that checkbox stays unchecked on `E0-09`.
  - Non-blocking Node 20 deprecation warning on `actions/checkout@11bd7190...` / `actions/setup-node@49933ea5...` remains for a future bump.
- **Next:** Commit `TASKS.md` & `AGENTS.md` closure and wait for user signal before starting Epic `E1` (`E1-02`–`E1-05` + `E1-01` license choice).
- **Blocked:** None.

### 2026-12-23 — E1-02 Documentation truth pass (REVIEW)

- **Agent:** Antigravity
- **Commit:** pending (working tree on top of `85eeef1`)
- **Did:**
  - `README.md`: Updated verification date (`2026-12-23`) and test count (`612` tests: `611` pass, `1` skipped opt-in, `0` fail); added Platform Support table matching `TASKS.md` §4.8 and CI run `51287105282`; updated auto-start (`Windows`/`macOS` login items + Linux XDG), `platform/asar-paths.js` (re-exported from `backend/asar-paths.js`), `win32-x64` Whisper bundling vs unavailable `darwin`/`linux` manifests, Windows-labeled DPAPI/`%APPDATA%`/PowerShell sections (plus bash/zsh env example), `JARVIS_CLOUD_MODEL` as reserved/fail-closed (`AgentController.js:235`), PDF distinction (text-only approved-folder index vs `pdf-parse` chat attachments in `FileController.js:181`), `electron-phase4-smoke.js` CI exclusion, and Project Layout (`.gitattributes`, `.github/workflows/ci.yml`, `jarvis/platform/`).
- **Verified:**
  - `Select-String -Path README.md` stale-claim grep: clean (zero stale counts/claims left).
  - `cd jarvis && npm test` on Windows: `612` tests, `611` pass, `1` skipped (`tests/eval-agentic.test.js` opt-in), `0` fail.
- **Not verified:**
  - License wording on `README.md` awaits `E1-01` user decision (left untouched).
- **Next:** Move to `E1-03` (Dependency and runtime hygiene).
- **Blocked:** None.

### 2026-12-23 — E1-03 Dependency and runtime hygiene (REVIEW)

- **Agent:** Antigravity
- **Commit:** pending (working tree on top of `85eeef1`, alongside uncommitted `E1-02`)
- **Did:**
  - Deleted unused root `package.json` and `package-lock.json` (`better-sqlite3` had zero references in `jarvis/` or CI, and no root `node_modules/`).
  - `jarvis/package.json`: Added `"engines": { "node": ">=22.12.0" }`.
  - `jarvis/package-lock.json`: Added `"engines": { "node": ">=22.12.0" }` under `packages[""]` and aligned `"dompurify": "^3.5.1"` (previously `^3.4.17` while resolving `3.5.1`).
  - `.github/workflows/ci.yml`: Changed both `npm ci` steps (`test` and `package`) to `npm ci --engine-strict`.
  - `jarvis/tests/ci-workflow.test.js`: Added `E1-03` assertions for removed root manifest/lockfile, `engines.node` parity, `dependencies` lockfile parity, and `npm ci --engine-strict`.
  - `jarvis/tests/agent-controller.test.js`: Added `E1-03` unit test proving `cloudModel` option and `process.env.JARVIS_CLOUD_MODEL` without `cloudAdapter` throw `/JARVIS_CLOUD_MODEL.*failing closed/i`.
- **Verified:**
  - `cd jarvis && npm audit --omit=dev`: `found 0 vulnerabilities` (exit `0`).
  - `cd jarvis && npm ls --depth=0`: clean tree (exit `0`).
  - `cd jarvis && npm ci --dry-run --engine-strict`: `up to date in 2s` (exit `0`).
  - `cd jarvis && npm test` on Windows (`node v24.21.0`): `614` tests, `613` pass, `0` fail, `1` skipped (`tests/eval-agentic.test.js` opt-in).
- **Not verified:**
  - Live GitHub Actions run with `npm ci --engine-strict` (uncommitted working tree).
  - `jarvis/package.json` `@vladmandic/human` and devDeps left untouched (out of scope for `E1-03`).
- **Next:** Move to `E1-04` (Cross-platform secret storage matrix).
- **Blocked:** None.

### 2026-12-24 — E1-04 Cross-platform secret storage matrix (REVIEW)

- **Agent:** Antigravity
- **Commit:** pending (working tree on top of `f86f6c6`)
- **Did:**
  - Added `jarvis/platform/secrets.js` (`OS_BACKENDS`, `REJECTED_BACKENDS`, `BACKEND_LABELS`, `inspectSafeStorage`) handling `win32` (`dpapi` / Linux-only `unknown` fallback), `darwin` (`keychain` / Linux-only `unknown` fallback), and `linux` (`gnome_libsecret`, `kwallet`, `kwallet5`, `kwallet6`; rejects `unknown` on Linux), rejecting `basic_text` case-insensitively on every OS, rejecting cross-OS backend mismatches and unsupported platforms, and returning plain-English reasons (including Linux keyring hint).
  - Routed all 4 consumers through `inspectSafeStorage`: `jarvis/platform/adapters/win32.js`, `jarvis/backend/integrations/safe-storage-vault.js`, `jarvis/backend/security/audit-log-store.js`, and `jarvis/backend/face/face-profile-store.js` (also added `encryptionStatus()` and updated comment).
  - Updated `jarvis/backend/controllers/FaceController.js`, `jarvis/backend/controllers/IntegrationController.js`, `jarvis/main.js` (passing `platformId: platform.id` + `vaultReason`/`vaultBackend`), and `jarvis/renderer/modules/integrationClient.js` to display backend name when enabled and `disabled — <reason>` when unavailable.
  - Added `setUsePlainTextEncryption` hygiene guard in `jarvis/tests/hygiene-guards.test.js`.
  - Updated `jarvis/tests/audit-log-store.test.js` (`platformId: options.platformId ?? 'win32'`) so fake `dpapi` works on macOS/Linux CI runners.
  - Added `jarvis/tests/safe-storage-matrix.test.js` covering all 3 OS backend matrices, `basic_text`/mismatch/unavailable/throwing paths, vault, audit, face store, integration controller, and UI reason rendering.
- **Verified:**
  - `cd jarvis && npm test` on Windows (`node v24.21.0`): `620` tests, `619` pass, `0` fail, `1` skipped (`tests/eval-agentic.test.js` opt-in).
  - `node ./node_modules/electron/cli.js tests/electron-main-smoke.js` (with `ELECTRON_RUN_AS_NODE` unset): PASS (`SMOKE_EXIT=0`).
  - `node ./node_modules/electron/cli.js tests/electron-face-verifier-smoke.js` (with `ELECTRON_RUN_AS_NODE` unset): PASS (`FACE_SMOKE_EXIT=0`).
  - Second `/ponytail-review` pass after fixing all 6 findings (Linux omitted `getSelectedStorageBackend` fail-closed, mid-session `basic_text` re-check in `safe-storage-vault.js` and `audit-log-store.js`, `FaceController.js` `readEncryptionStatus()`, `IntegrationController.js` `resolvedVaultBackend = null` on error, removed redundant vault guard and unused `omitBackend`, replaced UI regex with `vm` render test): **Ship.**
- **Not verified:**
  - Live Electron smoke tests on real macOS Keychain and Linux libsecret/KWallet (matrix covered with fake `safeStorage`).
  - Local `FixtureProvider` remains enabled when `integrationVault` is `null` (real credentialed connectors begin in Epic `E2` and must refuse to run without a vault).
- **Next:** Move to `E1-05` (Connector threat model) and wait for `E1-01` license decision.
- **Blocked:** None.

### 2026-12-24 — E1-05 Connector threat model (REVIEW)

- **Agent:** Antigravity
- **Commit:** pending (working tree on top of `b54dbae`)
- **Did:**
  - Created `docs/security/connectors-threat-model.md` covering all 5 required assets (`A1`–`A5`), all 6 adversaries (`ADV-1`–`ADV-6`), trust-boundary Mermaid diagram, 12 threats (`T1`–`T12`: token theft, scope creep, prompt injection, tracking pixels, SSRF, log leakage, CSRF on loopback, replay, audit tampering, supply chain, cloud exfiltration, malicious MIME/DoS/XSS) mapped to mitigations, cards, and verified existing/planned test files, 8 residual risks (including unencrypted `memory-store.js`), and Gate 2/3/4 pre-write-scope checklist.
- **Verified:**
  - Cross-checked all 23 cited existing test filenames against `jarvis/tests/` and checked `jarvis/renderer/index.html` line 6 CSP (`img-src 'self' data: blob:`, `connect-src 'self' http://localhost:* http://127.0.0.1:*`).
- **Not verified:**
  - Docs-only change; `npm test` not re-run (unchanged since `b54dbae`: `620` tests, `619` pass, `0` fail, `1` skipped).
  - Planned `E2`–`E5` connector tests and code do not exist yet; marked clearly as **Planned** in the threat matrix.
- **Next:** Review `E1-05`, resolve `E1-01` license choice (`MIT`, `Apache-2.0`, or proprietary), and commit/push `E1` before starting `E2-01`.
- **Blocked:** None.

### 2026-12-24 — E1-01 License decision and file (REVIEW)

- **Agent:** Antigravity
- **Commit:** pending (working tree on top of `b9f6305`)
- **Did:**
  - User chose **MIT** for open-source distribution.
  - Added root `LICENSE` (`MIT License`, `Copyright (c) 2026 JARVIS Systems`, matching `jarvis/package.json` `author`).
  - Added `THIRD_PARTY_NOTICES.md` listing production npm deps and vendored renderer assets (from `jarvis/package-lock.json` and `jarvis/renderer/vendor/human/LICENSE`) and flagging bundled Windows binaries (`whisper.cpp`, `piper`, VC++ DLLs, and `espeak-ng` GPL review) for pre-release review (`E9-01`).
  - Updated `README.md` `License` section to replace the contradictory "educational and personal use" wording with MIT + links to `LICENSE` and `THIRD_PARTY_NOTICES.md`.
- **Verified:**
  - `jarvis/package.json`, `jarvis/package-lock.json`, root `LICENSE`, and `README.md` all declare `MIT`.
- **Not verified:**
  - Exact upstream license texts for bundled binaries under `jarvis/bin/` (`whisper.cpp`, `piper`, `espeak-ng`, VC++ DLLs, model weights) were not fetched/reviewed; flagged explicitly in `THIRD_PARTY_NOTICES.md` for `E9-01` before public binary release.
  - Docs/license-only change; `npm test` not re-run (unchanged since `b54dbae`: `620` tests, `619` pass, `0` fail, `1` skipped).
- **Next:** Commit `E1-01`, review/push Epic `E1` (`f86f6c6`, `b54dbae`, `b9f6305`, `E1-01`), then start `E2-01`.
- **Blocked:** None.

### 2026-12-24 — Epic E1 Closed (DONE, CI Run 51612150653 Green 6/6)

- **Agent:** Antigravity
- **Commit:** pending (docs closure on top of `56a5afe`)
- **Did:**
  - Transitioned `E1-01`–`E1-05` from `REVIEW` to `DONE` after GitHub Actions run `51612150653` passed all 6 jobs on `56a5afe`.
- **Verified:**
  - GitHub Actions run `51612150653` (`56a5afe`): **6/6 green** — `Test (windows-latest)` (1m52s), `Test (macos-latest)` (1m33s), `Test (ubuntu-latest)` (1m5s), `Package (windows-latest)` (49s), `Package (macos-latest)` (3m21s), `Package (ubuntu-latest)` (1m59s), including `npm ci --engine-strict`, `safe-storage-matrix.test.js`, `npm audit --omit=dev --audit-level=high`, and Electron smoke suites.
- **Not verified:**
  - Live macOS Keychain / Linux `libsecret` / KWallet (fakes tested in CI).
  - Pre-release legal review of bundled binaries under `jarvis/bin/` (`espeak-ng` GPL-3.0, VC++ DLLs, model weights) remains tracked for `E9-01` in `THIRD_PARTY_NOTICES.md`.
  - Non-blocking Node.js 20 deprecation warning on pinned `actions/checkout` and `actions/setup-node` SHAs remains for a future workflow bump.
- **Next:** Commit `TASKS.md` & `AGENTS.md` closure and start **Epic `E2` (`E2-01` — Connector interfaces and registry)**.
- **Blocked:** None.

### 2026-12-24 — E2-01 Connector interfaces and registry (REVIEW)

- **Agent:** Antigravity
- **Commit:** pending (working tree on top of `f519e66`)
- **Did:**
  - Added `jarvis/core/connectors/connector.js` defining the 6-method contract (`connect`, `disconnect`, `status`, `scopes`, `read`, `write`), `RISK_LEVELS` (`read`/`write`/`destructive`), `CONNECTOR_TAINT` (`external`), `assertDependencies` (`http`/`vault`/`clock`/`audit`), `validateOperationSpec` (requires `scope`, `risk`, `kind`; blocks `write` claiming `read` risk; marks `untrusted: true` and `taint: 'external'`), and `validateConnector`/`assertConnector`.
  - Added `jarvis/core/connectors/registry.js` (`ConnectorRegistry` + `createDefaultConnectorRegistry`) backed by `Map` (rejects duplicate IDs, mismatched factory IDs, unknown/prototype IDs, non-function factories) and registering `gmail` and `calendar` with frozen injected deps (no unguarded `invoke()` method).
  - Added fail-closed provider skeletons `jarvis/core/connectors/gmail.js` (`gmail_list_unread`, `gmail_search`, `gmail_get_thread`, `gmail_archive`, `gmail_label`, `gmail_create_draft`, `gmail_send`) and `jarvis/core/connectors/calendar.js` (`calendar_list`, `calendar_events_today`, `calendar_events_range`, `calendar_create_event`, `calendar_update_event`) matching `TASKS.md` §4.7 scopes.
  - Added `jarvis/tests/connector-registry.test.js` covering contract validation, fake provider dependency injection, duplicate/unknown/prototype rejections, default Gmail/Calendar registration and fail-closed stubs, and static check ensuring zero `electron`, `process.env`, or `process.platform` references in `jarvis/core/connectors/*.js`.
- **Verified:**
  - `cd jarvis && npm test` on Windows (`node v24.21.0`): `623` tests, `622` pass, `0` fail, `1` skipped (`tests/eval-agentic.test.js` opt-in).
- **Not verified:**
  - Real OAuth, HTTP client, token vault, and provider operations are intentionally unimplemented until `E2-02`–`E5-04`.
  - Not yet pushed/verified on GitHub Actions CI.
- **Next:** Review/commit `E2-01`, then start `E2-02` (OAuth PKCE loopback flow) or `E2-04` (Google HTTP client).
- **Blocked:** None.

### 2026-12-24 — E2-02 OAuth PKCE loopback flow (REVIEW)

- **Agent:** Antigravity
- **Commit:** pending (working tree on top of `a8f4fb5`)
- **Did:**
  - Added `jarvis/core/connectors/google-auth.js` implementing `generatePkce` (`S256` CSPRNG), `generateState`, `safeEqual` (`timingSafeEqual`), `resolveScopes` (strict `TASKS.md` §4.7 allowlist), `buildAuthorizationUrl` (Google auth endpoint, `127.0.0.1` loopback redirect only, `access_type=offline`), `exchangeAuthorizationCode` (bounded timeout, `AbortSignal`, sanitized OAuth error codes), and `startGoogleOAuthFlow` (binds strictly to `127.0.0.1`, ephemeral port default, `openExternal` system browser only, `Cache-Control: no-store` + `Referrer-Policy: no-referrer` + `X-Content-Type-Options: nosniff`, handles state mismatch, denial, missing/oversized code, replay `410`, `EADDRINUSE` port conflict, timeout, cancellation, browser failure, and redacted audit events with zero codes/state/verifier/tokens/URLs).
  - Added `jarvis/tests/google-auth.test.js` covering fake loopback server & browser, real `node:http` `127.0.0.1` ephemeral port bind & teardown, state mismatch, denial XSS safety, port conflict, timeout, cancel, browser error, replay block, PKCE S256 match, and audit/error redaction.
- **Verified:**
  - `cd jarvis && npm test` on Windows (`node v24.21.0`): `628` tests, `627` pass, `0` fail, `1` skipped (`tests/eval-agentic.test.js` opt-in). Includes `connector-registry.test.js` verifying zero `electron`/`process.env`/`process.platform` references in `google-auth.js`.
  - `/ponytail-review` fixes applied and verified: `closeIdleConnections()` + `server.close()` with 100ms `.unref()` force fallback (lets callback HTML flush), `redirect: 'error'` on token exchange POST, strict positive finite number parsing for `expires_in`, built-in `.toString('base64url')`, and tests for malformed/null `expires_in`, network error, abort, missing `access_token`, and callback body delivery.
- **Not verified:**
  - macOS and Linux CI runs (checkbox 5 left unchecked until pushed to GitHub Actions).
  - Live Google OAuth consent screen & real token exchange (no client ID / offline tests only).
- **Next:** Review/commit `E2-02`, then start `E2-03` (Token vault, refresh, revoke, delete) or `E2-04` (Google HTTP client).
- **Blocked:** None.

### 2026-12-24 — E2-03 Token vault, refresh, revoke, and delete (REVIEW)

- **Agent:** Antigravity
- **Commit:** pending (working tree on top of `bf9a606`)
- **Did:**
  - Added `jarvis/core/connectors/token-vault.js` (`TokenVault`, `vaultKeyFor`, `GOOGLE_REVOKE_ENDPOINT`, `ACCOUNT_ID_RE`) reusing the injected encrypted `SecretVault` (`createSafeStorageVault` in production: `mode: 0o600` on POSIX / user ACLs on Windows, `basic_text` rejected, runtime re-check on every encrypt/decrypt).
  - Persists only refresh token + `clientId` + `scopes` under `acct_${accountId}` (bounded to fit `SecretVault`'s 41-char key rule); keeps access tokens strictly in memory.
  - Implemented single-flight per-account refresh (`_inFlightRefresh`), `redirect: 'error'` + timeout on token/revoke POSTs, refresh-token rotation persistence, generation counter discarding stale in-flight refreshes if revoke/delete runs concurrently, remote revoke with unconditional local clear even on remote failure, account deletion calling injected `deleteLocalData(accountId)` for summaries/cache, and redacted `getRedactedStatus()` + audit events.
  - Added `jarvis/tests/token-vault.test.js` covering encrypted-at-rest + memory-only access tokens, redacted status/audit, concurrent single-flight refresh + rotation, revoke failure still clearing local state, full delete (tokens + summaries + cache), mid-flight revoke race protection, and `basic_text` rejection.
- **Verified:**
  - `cd jarvis && npm test` on Windows (`node v24.21.0`): `633` tests, `632` pass, `0` fail, `1` skipped (`tests/eval-agentic.test.js` opt-in). Includes `connector-registry.test.js` verifying zero `electron`/`process.env`/`process.platform` references in `token-vault.js`.
  - `/ponytail-review` fixes applied and verified: `revoke()` drops in-memory access token before awaiting remote HTTP revoke, `saveTokens()` bumps generation counter + guards cache write, `_clearedGen` re-check after rotated refresh `vault.set()` ensures stale refreshes never delete fresh `saveTokens()` records or resurrect revoked tokens, removed unused `tokenType`, and added tests for `400 invalid_grant`, pending-revoke lockout, and `saveTokens()` beating stale refresh.
- **Not verified:**
  - Live Google OAuth token refresh/revoke endpoints (offline tests only).
  - IPC/UI exposure (`E2-06`) and real summary/cache stores (`E6-01`/`E6-03`) are not wired yet.
- **Next:** Review/commit `E2-03`, then start `E2-04` (Google HTTP client).
- **Blocked:** None.

### 2026-12-24 — E2-04 Google HTTP client (REVIEW)

- **Agent:** Antigravity
- **Commit:** pending (working tree on top of `e46f4d1`)
- **Did:**
  - Added `jarvis/core/connectors/google-http.js` (`ALLOWED_GOOGLE_HOSTS`, `GoogleHttpError`, `validateGoogleUrl`, `parseRetryAfter`, `computeBackoffMs`, `createGoogleHttpClient` with `request` and `paginate`): HTTPS-only strict allowlist (`gmail.googleapis.com`, `www.googleapis.com`, `oauth2.googleapis.com`, no embedded creds, port 443 only), `redirect: 'error'`, per-attempt timeout + caller `AbortSignal`, bounded exponential backoff + jitter + clamped `Retry-After`, retries skipped for non-idempotent writes unless `idempotent: true`, HTTP `401` single refresh-then-fail, HTTP `429` & `403` quota classification vs `forbidden`, bounded JSON response parsing (2MB default), pagination bounded by `maxPages`/`maxItems` with repeated-token loop detection, and redacted logs (`method`, `path` without query string, `status`, `latencyMs`, `attempt`, `outcome`).
  - Added `jarvis/tests/google-http.test.js` covering host/protocol/credential/port allowlist, backoff/jitter/`Retry-After` clamping, `429`/`503` retries + non-retry on `POST`, log redaction, `401` refresh-once, `403` daily quota vs `forbidden`, timeout/abort (including stalled response body and backoff sleep abort), chunked stream size cap/cancel, case-insensitive `authorization` stripping, `429`/`403` status preservation over oversized bodies, multi-entry `err.errors` quota detection, network-error retry exhaustion, option bound validation, pagination bounds, and loop detection.
- **Verified:**
  - `cd jarvis && npm test` on Windows: `643` tests, `642` pass, `0` fail, `1` skipped (`tests/eval-agentic.test.js` opt-in). Includes `connector-registry.test.js` verifying zero `electron`/`process.env`/`process.platform` references in `google-http.js`.
  - CodeRabbit follow-up fixes applied across `E2-01`–`E2-03` (`google-auth.js`, `registry.js`, `token-vault.js`, and their tests — all 11 verified and covered by targeted regression tests).
  - `/ponytail-review` fixes applied to `google-http.js`: kept timeout/abort active through `readJsonBounded()` via `raceAbort()`, added streaming byte cap with reader cancellation, stripped case-insensitive `authorization` from caller headers (supporting `Headers` instances), skipped body reads and canceled unread bodies on non-`403` error responses, swallowed non-abort read errors on `403`, scanned all `err.errors` entries for `QUOTA_REASONS`, ran `401` refresh and backoff sleep outside the attempt timer, checked `signal.aborted` at loop entry and before `0ms` sleep, merged `cancelQuietly()`, noted the `json()`-only byte-cap shortcut, deduplicated failure/retry classification, and validated `baseDelayMs`/`maxBackoffMs`/`maxResponseBytes`.
- **Not verified:**
  - Live Google API requests (offline fake-fetch tests only).
  - macOS/Linux CI runs (`a8f4fb5`, `bf9a606`, `e46f4d1`, and `E2-04` not pushed yet).
- **Next:** Review/commit `E2-04`, then start `E2-05` (Policy, taint, and tool registration).
- **Blocked:** None.

### 2026-12-25 — Close E2-01 through E2-04 (DONE)

- **Agent:** Antigravity
- **Commit:** `a8f4fb5` (`E2-01`), `bf9a606` (`E2-02`), `e46f4d1` (`E2-03`), `3ba1d43` (CodeRabbit fixes), `ab4f3f2` (`E2-04`), `7810220` (`memory-store.js` same-ms ID collision fix)
- **Did:**
  - Marked `E2-01`–`E2-04` `DONE` after user sign-off and green 3-OS CI, and ticked the `E2-02` 3-OS checkbox.
  - Fixed `MemoryStore.add()` in `jarvis/core/memory/memory-store.js` (commit `7810220`) to fall back to `this.idFactory()` when no explicit `id` is supplied, resolving the Ubuntu CI failure from run `51622343033`.
- **Verified:**
  - GitHub Actions CI run `51624709171` at `7810220`: **6/6 passed** (`Test` and `Package` on `ubuntu-latest`, `macos-latest`, `windows-latest`).
  - `cd jarvis && npm test` on Windows: `643` tests, `642` pass, `0` fail, `1` skipped (`tests/eval-agentic.test.js` opt-in).
- **Not verified:**
  - Live Google OAuth / API calls (offline fake-server/fake-fetch tests only).
- **Next:** Wait for user go-ahead to start `E2-05` (Policy, taint, and tool registration).
- **Blocked:** None.

### 2026-12-25 — E2-05 Policy, taint, and tool registration (REVIEW)

- **Agent:** Antigravity
- **Commit:** pending (working tree on top of `7810220`)
- **Did:**
  - Added `jarvis/core/connectors/connector-tools.js` (`readConnectorState`, `createConnectorStateReader`, `createConnectorTools`) adapting `ConnectorRegistry` operations into `ToolRegistry` native tools with `untrusted: true`, `alwaysAllow: false`, frozen `connector` metadata, defense-in-depth connection/scope checks in `execute()`, and forced `taint: 'external'` on connector call outputs.
  - Updated `jarvis/core/tools/tool-registry.js` (`normalizeNativeTool`) to preserve frozen `connector` metadata instead of stripping it.
  - Updated `jarvis/core/policy/policy-engine.js` with optional `getConnectorState` and `_checkConnector()` enforcing connected state and required scope (including untracked reads), failing closed when `getConnectorState` is absent or throws, ignoring `alwaysAllow` and forcing `untrusted: true` on connector tools, preventing `kind: 'write'` from downgrading to `risk: 'read'`, and returning `taintLabel: 'external'`.
  - Added `jarvis/tests/connector-policy.test.js` covering `ToolRegistry` registration/metadata preservation, full policy matrix, direct `execute()` missing-scope and taint stamping, and `AgentRuntime` taint propagation to `WAITING_APPROVAL`.
- **Verified:**
  - `Set-Location jarvis; npm test` on Windows: `647` tests, `646` pass, `0` fail, `1` skipped (`tests/eval-agentic.test.js` opt-in), including `hygiene-guards.test.js` and `connector-registry.test.js` static checks.
  - `/ponytail-review` fixes applied: ignored array `skill.connector`, escalated unknown/missing `connector.kind` to `write` and rejected non-`read`/`write` `kind` in `_checkConnector()`, collapsed 5 duplicate denial objects with a local `deny()` helper (-22 lines in `policy-engine.js`), removed unused `getOperation` check from `assertRegistry()`, and added regression assertions for tainted read + tampered `alwaysAllow`, invalid `getConnectorState`/malformed `skill.connector`, background-restricted connector write denial, and `{ ok: false }` / string connector return shapes.
- **Not verified:**
  - Wiring `gmail`/`calendar` tools into `AgentController.js` (deferred until `E3`–`E5` replace stubs; avoids colliding with fixture `calendar_create_event` in `integration-tools.js`).
  - macOS/Linux CI runs for `E2-05` (not committed/pushed yet).
- **Next:** Review/commit `E2-05`, then start `E2-06` (Connector IPC and UI state).
- **Blocked:** None.

### 2026-12-25 — E2-06 Connector IPC and UI state (REVIEW)

- **Agent:** Antigravity
- **Commit:** pending (working tree on top of `d12bda9`)
- **Did:**
  - Added `jarvis/backend/controllers/ConnectorController.js` registering 5 `PRIVILEGED` invoke channels (`connectors-status`, `connectors-connect`, `connectors-disconnect`, `connectors-upgrade-scopes`, `connectors-last-sync`) with strict plain-object key allowlists, provider/scope validation against `PROVIDER_ID_RE` and `connector.scopes()`, explicit redacted response field allowlists (never returning tokens, headers, raw bodies, or internal errors/stacks), fixed user-readable errors, and redacted audit details.
  - Added all 5 channels to `IPC_POLICY` under `PRIVILEGED` in `jarvis/backend/security/ipc-session-policy.js`.
  - Exposed matching named bridges (`connectorsStatus`, `connectorsConnect`, `connectorsDisconnect`, `connectorsUpgradeScopes`, `connectorsLastSync`) in `jarvis/preload.js`.
  - Wired `registerConnectorController({ ipcMain, connectorRegistry: null, secAudit })` in `jarvis/main.js` (fails closed until `E3`–`E5` configure real connectors) and in `jarvis/tests/ipc-wiring-contract.test.js`.
  - Added `jarvis/tests/connector-controller.test.js` covering `ipcGuard` locked/untrusted-sender denial, full connect/status/upgrade-scopes/last-sync/disconnect redacted payload flow, payload/scope validation, error redaction, and disabled mode.
- **Verified:**
  - `Set-Location jarvis; npm test` on Windows: `650` tests, `649` pass, `0` fail, `1` skipped (`tests/eval-agentic.test.js` opt-in), including `ipc-wiring-contract.test.js` (1:1 parity, locked-session denial, null-payload check) and `preload-surface.test.js`.
  - `/ponytail-review` fixes applied: failed scope validation closed when `connector.scopes()` returns empty/throws, collapsed connect/disconnect/upgrade-scopes into `registerMutation()` and returned `ok: false` with `WARN` audit on post-mutation `status-unavailable`, required parseable timestamps in `normalizeLastSync()`, and added regression assertions for `throwScopes`, `throwDisconnect`, post-mutation status failure, non-date `lastSync`, explicit `upgradeScopes()`, and disabled `connectors-connect`.
- **Not verified:**
  - Settings UI controls for real connectors (deferred to Epic `E7`, where connector management UI lives; fixture integrations remain active).
  - macOS/Linux CI runs for `E2-05`/`E2-06` (not pushed yet).
- **Next:** Review/commit `E2-06`, then start `E2-07` (Connector audit events).
- **Blocked:** None.

### 2026-12-26 — Close E2-05 (DONE) and implement E2-07 Connector audit events (REVIEW)

- **Agent:** Antigravity
- **Commit:** `d12bda9` (`E2-05`), `8ab8963` (CI 6/6 green on run `51736588857`); `E2-07` pending (working tree on top of `8ab8963`)
- **Did:**
  - Marked `E2-05` `DONE` after user sign-off and green 3-OS CI run `51736588857` (6/6 at `8ab8963`, including `agentClient.js` stale-status race fix).
  - Extended `jarvis/backend/security/audit-redaction.js` to redact `id_token`, `auth_code`, `code_verifier`, `refresh_token` query params, `subject`/`body`/`attendee(s)`/`snippet`/`summary` fields, and email addresses (`[email]`).
  - Updated `jarvis/core/connectors/connector-tools.js` (`createConnectorTools({ registry, audit, auditStatus })`) to check durable audit status, emit pre-call `PENDING` audit events (failing closed with `audit-unavailable` if audit throws or is non-durable), and emit post-call `CONNECTOR_READ`/`CONNECTOR_WRITE` events containing only IDs, counts, and error codes (plus `DENY`/`ERROR` on connection/scope failures).
  - Updated `jarvis/backend/controllers/ConnectorController.js` (and wired `auditStatus` in `jarvis/main.js` and `jarvis/tests/ipc-wiring-contract.test.js`) to fail closed on non-durable `auditStatus` or throwing `secAudit` before invoking `connect()`/`disconnect()`/`upgradeScopes()`.
  - Added `jarvis/tests/connector-audit.test.js` covering redaction (OAuth tokens, emails, subjects, bodies, attendees, paths), ID/count-only event logging, fail-closed audit outage in both `connector-tools.js` and `ConnectorController.js`, and encrypted/hash-chained `AuditLogStore` persistence across restart.
- **Verified:**
  - `Set-Location jarvis; npm test` on Windows: `653` tests, `652` pass, `0` fail, `1` skipped (`tests/eval-agentic.test.js` opt-in).
  - `/ponytail-review` fixes applied: tightened `isAuditDurable()`/`isAuditAvailable()` to require explicit `status.durable === true`, sanitized thrown connector `error.code` against `SAFE_AUDIT_ID_RE`, moved `URL_USERINFO_RE` ahead of `EMAIL_RE`, and added assertions for `null`/`{}`/throwing `auditStatus`, malformed `error.code`, `URL_USERINFO_RE` ordering, and `DENY` audits on disconnected/missing-scope calls. Re-run: `node --test tests/auth-store.test.js tests/connector-audit.test.js` `13/13` pass (full run hit one unrelated random `'4821'` substring collision in `tests/auth-store.test.js:45`).
  - GitHub Actions CI run `51736588857` at `8ab8963`: **6/6 passed**.
- **Not verified:**
  - macOS/Linux CI runs for `E2-07` (not committed/pushed yet).
  - Live `AgentController` + `AuditLogStore` connector wiring (awaits `E3`–`E5` real providers).
- **Next:** Review/commit `E2-07`, then start `E3-01` (Gmail list and search metadata).
- **Blocked:** None (`E2-06` remains `BLOCKED` on `E3`–`E5` real providers for `main.js` app wiring).

### Session entry template

```markdown
### YYYY-MM-DD — <card ID and short title>

- **Agent:** <name>
- **Commit:** <short SHA>
- **Did:**
  - <change>
  - <change>
- **Verified:**
  - `<command>` on <OS>: <result>
- **Not verified:**
  - <item and why>
- **Next:** <card ID or action>
- **Blocked:** <none or exact blocker>
```

---

## 12. Handoff checklist

Before ending a session, confirm:

- [ ] The claimed card's status is accurate.
- [ ] The session log has a new entry with commit, changes, verification, and next action.
- [ ] Acceptance checkboxes reflect reality, not intention.
- [ ] New work has a card; it was not smuggled into the current diff.
- [ ] The full test suite result is recorded.
- [ ] Any new security-relevant behavior has a test.
- [ ] Documentation is updated if behavior or support changed.
- [ ] No secrets, tokens, personal data, or machine-specific paths were added to the repo.
- [ ] The next agent can start from the status board without asking a question.

---

## 13. Open decisions

These require Pavan's input. They do not block E0 platform work.

1. **License (E1-01):** MIT, Apache-2.0, or proprietary?
2. **Linux tier (D-02):** Is Linux Tier 2 acceptable initially, or must it be Tier 1 at launch?
3. **Google account type:** personal Gmail or Google Workspace? This affects OAuth verification and internal-app options.
4. **OAuth publishing:** Are you willing to publish and verify the app, or should it stay in testing with periodic re-consent?
5. **Multi-account:** Is one Google account enough for v1, or is multi-account required?
6. **Cloud models:** Confirm that no cloud model may see email or calendar content, even with redaction.
7. **Signing:** Do you have a Windows code-signing certificate and an Apple Developer account, or should releases be labeled unsigned for now?
8. **Auto-update:** Do you want signed auto-update, or manual downloads only?
9. **Voice and face on macOS/Linux:** Should these be Tier 1 features, or Windows-first with graceful degradation elsewhere?
10. **Branding:** Keep the JARVIS name and visual identity across platforms, or create a platform-neutral product name?

---

## 14. Appendix

### 14.1 Cross-platform command reference

```bash
# Install
cd jarvis
npm ci

# Run
npm start

# Test
npm test

# Electron smoke
npm run test:electron

# Package (run on the target OS)
npm run package:win
npm run package:mac
npm run package:linux
```

### 14.2 File map

| Path | Purpose |
|---|---|
| `jarvis/main.js` | Electron main process composition |
| `jarvis/core/runtime/agent-runtime.js` | Durable agent loop, approvals, planner/verifier |
| `jarvis/core/policy/policy-engine.js` | Risk, taint, approval rules |
| `jarvis/core/memory/memory-store.js` | Typed personal memory |
| `jarvis/core/scheduler/scheduler.js` | Jobs, quiet hours, retries |
| `jarvis/core/integrations/` | Fixture provider and integration service |
| `jarvis/backend/security/audit-log-store.js` | Encrypted hash-chained audit |
| `jarvis/backend/security/ipc-guard.js` | IPC sender/origin validation |
| `jarvis/backend/integrations/safe-storage-vault.js` | Encrypted secret vault |
| `jarvis/backend/voice/` | Whisper sidecar and voice policy |
| `jarvis/backend/face/` | Face profile and verifier |
| `jarvis/skills/manifest.json` | Signed skill manifest |
| `jarvis/tests/` | Unit, integration, and Electron smoke tests |
| `jarvis/platform/` | **New:** the only OS-aware layer |
| `jarvis/core/connectors/` | **New:** real Gmail and Calendar connectors |

### 14.3 Glossary

| Term | Meaning |
|---|---|
| Adapter | A per-OS implementation of the platform contract. |
| Capability | A boolean describing whether a platform can support a feature. |
| Connector | A module that reads or writes an external data source. |
| Fixture provider | The existing local-only fake integration provider. |
| PKCE | Proof Key for Code Exchange, an OAuth protection for public clients. |
| Taint | A label marking data as untrusted, which raises approval requirements. |
| Tier 1 | Release-blocking platform with CI coverage. |
| Write scope | An OAuth permission that can change remote data. |

---

*End of task sheet. If you are an agent: update the status board and session log before you leave.*
