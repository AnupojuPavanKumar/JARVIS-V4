# Connectors Threat Model

**Card:** `E1-05` · **Status:** `REVIEW` · **Last updated:** 2026-12-24  
**Scope:** Real Gmail and Google Calendar connectors planned under `jarvis/core/connectors/` (Epics `E2`–`E6`). This document is required before any write scope (`gmail.modify`, `gmail.send`, `calendar.events`) is enabled (`TASKS.md` §8, Gate 4).

> Today, only the local `FixtureProvider` exists under `jarvis/core/integrations/`. Existing tests listed below verify controls already built; entries marked **Planned** must land with their mapped card before that gate can close.

---

## 1. Assets

| ID | Asset | Sensitivity | Where it lives | Current / planned protection |
|---|---|---|---|---|
| A1 | **OAuth refresh tokens** (and short-lived access tokens) | Critical | Refresh token encrypted on disk via `safeStorage` (`E2-03`); access token in main-process memory only | Never sent to renderer, logs, audit, or model prompts; `basic_text` rejected (`jarvis/platform/secrets.js`) |
| A2 | **Email bodies & metadata** (subjects, senders, snippets, attachments list) | High | Transient in main-process memory; summaries + IDs + TTL only on disk (`D-08`, `E6-01`) | Local Ollama summarization only (`E3-03`); no cloud model; no attachment download by default (`E3-02`) |
| A3 | **Calendar data** (events, descriptions, locations, attendees) | High | Transient in memory; minimal summaries + IDs + TTL on disk (`D-08`, `E6-01`) | Local processing only; descriptions treated as untrusted; links never auto-opened (`E4-01`) |
| A4 | **Audit log** | High | Encrypted SHA-256 hash-chained JSONL + head checkpoint under `userData/security-audit/` | `safeStorage` per-record encryption, truncation detection, fail-closed (`audit-log-store.js`) |
| A5 | **Personal memory** | High | Local JSON store (`jarvis/core/memory/memory-store.js`) | Sensitivity labels; tainted tasks cannot promote verified procedures (`memory-store.test.js`) |

---

## 2. Adversaries

| ID | Adversary | Capabilities | Primary goal |
|---|---|---|---|
| ADV-1 | **Malicious sender** (email / calendar invite) | Sends crafted HTML, MIME, tracking pixels, phishing links, or prompt-injection text | Exfiltrate data, trigger unauthorized sends/edits, confirm mail was opened, or hijack the agent |
| ADV-2 | **Malicious OAuth app / lookalike consent flow** | Requests excessive scopes, impersonates JARVIS or Google consent, abuses testing-mode clients | Harvest refresh tokens or gain unapproved read/write access |
| ADV-3 | **Local malware / compromised same-user process** | Reads user-accessible files, probes loopback ports, injects IPC or inspects memory | Steal tokens/data, tamper with or wipe audit logs, execute arbitrary connector actions |
| ADV-4 | **Network attacker** (MITM / hostile LAN / DNS rebinding) | Observes or redirects traffic, injects malicious responses or redirects to private IPs | Intercept tokens/data, exploit SSRF to reach loopback (`Ollama`, `FaceModelServer`) or LAN |
| ADV-5 | **Compromised dependency** | Runs arbitrary code on install or runtime inside Electron main or renderer | Exfiltrate refresh tokens, bypass policy/audit, inject malicious scripts |
| ADV-6 | **Shoulder surfer / physical observer** | Sees the unlocked/locked screen, logs, notifications, or terminal output | Read emails, calendar details, PINs, or approval previews left visible |

---

## 3. Trust Boundaries

```mermaid
flowchart LR
  subgraph External["Untrusted External"]
    Google["Google APIs & OAuth"]
    Sender["Email / Invite Content (taint: external)"]
    Browser["System Browser (OAuth consent)"]
  end

  subgraph Main["Electron Main Process (Trusted Core)"]
    Loopback["Loopback OAuth Listener (127.0.0.1:ephemeral)"]
    HTTP["google-http.js (allowlist + safeFetch rules)"]
    Auth["google-auth.js (PKCE + state)"]
    Vault["SecretVault + platform/secrets.js"]
    Connectors["core/connectors/ Registry"]
    Policy["PolicyEngine + Taint Tracking + Approvals"]
    Audit["audit-log-store.js (encrypted hash chain)"]
    Ollama["Local Ollama (loopback only)"]
  end

  subgraph Renderer["Sandboxed Renderer (Untrusted UI Input)"]
    UI["Connectors & Approval UI"]
  end

  Browser -->|"auth code + state"| Loopback
  Loopback --> Auth
  Auth --> Vault
  Google <-->|"HTTPS, allowlisted hosts"| HTTP
  Sender -->|"untrusted data"| Connectors
  HTTP --> Connectors
  Connectors --> Policy
  Policy -->|"metadata / summaries only"| UI
  UI -->|"named IPC + ipcGuard"| Policy
  Policy --> Audit
  Connectors -->|"untrusted prompt framing"| Ollama
```

Key boundaries:
1. **External content → Main (`taint: external`):** Email bodies, subjects, snippets, MIME headers, and calendar descriptions are data, never instructions.
2. **Main ↔ Renderer (`ipcGuard` + preload allowlist):** Context-isolated renderer with zero Node access; locked sessions deny connector reads; tokens and raw API responses never cross into renderer.
3. **Main ↔ OS keyring (`safeStorage`):** `jarvis/platform/secrets.js` rejects `basic_text` everywhere and rejects unknown/absent backends on Linux; re-checks on every vault and audit encrypt/decrypt call.
4. **Main ↔ Google / loopback:** Direct REST via allowlisted Google hosts only; system browser for consent (no embedded `BrowserWindow`); `127.0.0.1` ephemeral port bound only during active sign-in.
5. **Main ↔ Local model:** Personal content stays local (`Ollama`); `JARVIS_CLOUD_MODEL` fails closed without an explicit adapter (`AgentController.js:235`).

---

## 4. Threat Matrix (Mitigations & Tests)

| ID | Threat | Assets | Adversaries | Mitigation (implemented / planned) | Card(s) | Verification / Test |
|---|---|---|---|---|---|---|
| T1 | **Token theft** (at rest, in logs, or via renderer) | A1 | ADV-2, ADV-3, ADV-5 | Encrypt refresh tokens via `safeStorage` (`mode: 0o600` on POSIX; user-profile ACLs on Windows), reject `basic_text` everywhere, runtime re-check on every encrypt/decrypt, access tokens in memory only, zero tokens over IPC, single-flight refresh, revoke + delete on disconnect. | `E1-04`, `E2-03`, `E2-06` | Existing: `safe-storage-matrix.test.js`, `secret-vault.test.js`, `hygiene-guards.test.js`, `ipc-wiring-contract.test.js` · Planned: `E2-03` vault/revoke/delete tests, `E2-06` payload-shape tests |
| T2 | **Scope creep** (over-privileged OAuth tokens) | A1, A2, A3 | ADV-2 | Incremental consent (`D-06`): `openid email profile` + `gmail.readonly` + `calendar.readonly` first; `gmail.modify`, `gmail.send`, `calendar.events` requested only on explicit upgrade. Every tool declares required scope and risk. | `E2-01`, `E2-05`, `E5-01` | Existing: `integration-service.test.js` (fixture scope narrowing) · Planned: `E2-05` policy/scope-missing tests, `E5-01` approval/upgrade tests |
| T3 | **Prompt injection** (email/invite hijacks agent tools or writes) | A2, A3, A5 | ADV-1 | Mark all connector outputs `untrusted: true` / `taint: external`; tainted tasks require approval before any write; `gmail.send` always needs fresh approval with no "remember"; local summarization uses data-only framing + strict JSON schema fallback; kill switch `JARVIS_CONNECTOR_WRITES=0`. | `E2-05`, `E3-03`, `E3-04`, `E5-04`, `E5-05` | Existing: `policy-engine.test.js`, `agent-runtime.test.js`, `integration-tools.test.js`, `memory-store.test.js`, `phase3-evals.test.js` · Planned: `E3-04` (8+ injection fixtures), `E5-05` taint/kill-switch tests |
| T4 | **Tracking pixels & remote HTML loads** | A2 | ADV-1, ADV-4 | Prefer `text/plain`; conservative HTML-to-text strips `<script>`/`<style>` and never fetches remote images, CSS, or links; renderer CSP blocks external origins (`img-src`/`connect-src`). | `E3-02`, `S1-09` | Existing: `browser-policy.test.js`, `p0-action-registry.test.js` · Planned: `E3-02` HTML/MIME fixture corpus, `E3-04` tracking-pixel tests |
| T5 | **SSRF** (redirect or URL tricks reaching loopback / metadata / LAN) | A1, A2, A3 | ADV-1, ADV-4 | Strict Google API host allowlist in `google-http.js`; reuse `core/net/safe-fetch.js` rules (block private/loopback/link-local/metadata IPs, re-validate redirects, timeouts, byte caps). Do not download links or attachments by default. | `E2-04`, `E3-02`, `S1-09` | Existing: `safe-fetch.test.js`, `browser-policy.test.js`, `external-url.test.js` · Planned: `E2-04` host-allowlist/fake-fetch tests |
| T6 | **Log & UI leakage** (secrets, bodies, subjects, paths, screen exposure) | A1, A2, A3, A4 | ADV-3, ADV-6 | `jarvis/backend/security/audit-redaction.js` (`createAuditRedactor`) strips secrets, PINs, and OS home paths; `google-http.js` and `E2-07` log method/path/status/IDs/counts only (no tokens, bodies, subjects, attendee emails, or full callback URLs); lock screen blocks connector reads. | `E0-02`, `E2-02`, `E2-04`, `E2-06`, `E2-07` | Existing: `audit-log-store.test.js`, `ipc-policy.test.js`, `ipc-guard.test.js` · Planned: `E2-04`/`E2-07` redaction tests, `E2-06` locked-session tests |
| T7 | **CSRF on OAuth loopback listener** | A1 | ADV-2, ADV-3, ADV-4 | Bind strictly to `127.0.0.1` on an ephemeral port (never `0.0.0.0`); use CSPRNG `state` + PKCE (`S256`); verify `state` in constant time and bind callback to initiating account; reject missing/mismatched `state`; close listener on success, error, timeout, or cancel. | `E2-02` | Planned: `E2-02` fake loopback/browser tests (state mismatch, timeout, denial, port conflict) |
| T8 | **Replay attacks** (OAuth codes, duplicate writes/sends, stale approvals) | A1, A2, A3 | ADV-3, ADV-4 | Single-use auth code + listener closes after first valid/final callback; atomic claim on approval (`consumedAt`) before execution; idempotency key in `extendedProperties.private` for Calendar writes; duplicate-send guard and approval expiry for Gmail send. | `E2-02`, `E5-01`, `E5-02`, `E5-04`, `S1-06` | Existing: `agent-runtime.test.js` (`S1-06` double-approval claim) · Planned: `E2-02` replay test, `E5-01` expiry test, `E5-02`/`E5-04` duplicate tests |
| T9 | **Audit tampering & truncation** | A4 | ADV-3 | Per-record `safeStorage` encryption + SHA-256 hash chain + encrypted head checkpoint detects corrupt lines, truncated tails, and wiped files when `head.seq > 0`; audit failure fails closed and disables scoped capabilities (`terminal`, `screen-capture`, `export-save`) and planned connector operations (`E2-07`). | `S1-05`, `E1-04`, `E2-07` | Existing: `audit-log-store.test.js`, `audit-controller.test.js`, `safe-storage-matrix.test.js` · Planned: `E2-07` audit-failure connector tests |
| T10 | **Supply chain compromise** | A1–A5 | ADV-5 | Direct REST via global `fetch` instead of `googleapis` (`D-05`); minimal dependencies; single `jarvis/package-lock.json`; `engines.node >=22.12.0` + `npm ci --engine-strict` in 3-OS CI; pinned GitHub Action SHAs; `npm audit --omit=dev --audit-level=high`; Ed25519-signed skills manifest; `purify.min.js` byte-parity check. | `E0-09`, `E1-03`, `E2-04`, `S1-08` | Existing: `ci-workflow.test.js`, `hygiene-guards.test.js`, `manifest.test.js`, `manifest-schema-parity.test.js` (plus `npm audit --omit=dev` in CI) |
| T11 | **Cloud exfiltration of personal content** | A2, A3, A5 | ADV-4, ADV-5 | Personal mail/calendar summarization stays on local Ollama (`D-08` / project rule); `ModelRouter` blocks cloud routing when `localOnly` or `tainted`; `AgentController` throws fail-closed if `JARVIS_CLOUD_MODEL` is set without `cloudAdapter`. | `E1-03`, `E3-03`, `S1-09` | Existing: `model-router.test.js`, `agent-controller.test.js` (`E1-03` cloud fail-closed) · Planned: `E3-03` local-only summarization tests |
| T12 | **Malicious MIME / HTML / oversized payloads (DoS & XSS)** | A2, A3 | ADV-1 | Cap result counts, query length, pagination, and body size before/after parsing; strip executable markup; escape all rendered strings (DOMPurify / `textContent`); fail gracefully on malformed MIME. | `E3-01`, `E3-02`, `S1-07` | Existing: `p0-action-registry.test.js`, `safe-storage-matrix.test.js` (`vm` HTML-escape check) · Planned: `E3-01`/`E3-02`/`E3-04` huge/malformed/unicode fixtures |

---

## 5. Residual Risks

1. **Same-user OS compromise (`ADV-3`):** On a desktop OS, malware running as the same user can invoke DPAPI/Keychain/libsecret, read in-memory access tokens while the app runs, or delete the entire `userData/security-audit/` directory. The audit log is **tamper-evident, not tamper-proof**.
2. **In-process connector blast radius (`D-03`):** Connectors run in the Electron main process rather than a separate sandboxed helper. A serious bug or compromised dependency in main can reach tokens before policy checks run.
3. **Indirect prompt injection via local model:** Local LLM framing and taint tracking stop silent writes, but a crafted email could still trick the model into summarizing inaccurately or *proposing* a misleading draft/action that a fatigued user approves (`R5`, `R12`).
4. **Google OAuth "Testing" mode & verification:** Unverified/testing-mode Google apps expire refresh tokens quickly, and restricted scopes (`gmail.readonly`, `gmail.modify`) require Google verification for public distribution (`R1`, `TASKS.md` §4.7). Decide publishing strategy before `E5` write scopes.
5. **Physical shoulder surfing & OS notifications:** An unlocked screen, desktop toast notification, or approval preview can reveal message metadata/bodies to someone nearby. Users remain responsible for OS screen locking and notification privacy settings.
6. **Headless / keyring-less Linux:** Without `gnome_libsecret` or `kwallet*`, JARVIS refuses to persist tokens or durable audit logs by design (`R2`). Local `FixtureProvider` remains enabled today; `E2` real connectors must refuse to run without an active vault.
7. **Unsigned release binaries & unpinned install scripts:** Until `E9-02` code signing/notarization lands, users must verify release checksums manually; `electron-winstaller` and `esbuild` currently run npm install scripts (flagged by npm warnings).
8. **Unencrypted personal memory (`A5`):** `jarvis/core/memory/memory-store.js` stores personal memory as plain JSON on disk (relying on OS user-account permissions). Do not write raw email or calendar bodies into memory (`E3-03`); any future encrypted cache is scoped under `E6-03`.

---

## 6. Pre-Write-Scope Gate Checklist

Before enabling any write scope (`E5`+), confirm all items from `TASKS.md` §8:

- **Gate 2 (Secrets):** Tokens only in `safeStorage`; `basic_text` rejected; no plaintext fallback; no token in renderer/logs/prompts/audit/crash reports; revoke & delete tested.
- **Gate 3 (Read-only):** Least-privilege scopes; OAuth `state` + PKCE validated; connector output tainted `external`; no remote HTML/image fetches; audit covers connect/read/refresh/revoke/failure; `E3-04` injection suite green.
- **Gate 4 (Writes):** This threat model updated for any new scope or provider; preview + explicit approval on every write; bulk list/count shown; permanent delete absent/blocked; taint cannot auto-approve; `JARVIS_CONNECTOR_WRITES=0` and dry-run tested; rollback plan recorded.
