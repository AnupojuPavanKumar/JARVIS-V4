# Agent Handoff

This repository uses `TASKS.md` as the canonical work plan. Read it before changing code.

## Start here

1. Read `TASKS.md` completely, especially sections 0 through 4.
2. Run:
   ```bash
   git status
   git log -5 --oneline
   cd jarvis
   npm test
   ```
3. Compare the test result with `TASKS.md` section 3.3. If it differs, record the difference before changing anything.
4. Pick the highest-priority `TODO` card whose dependencies are `DONE`.
5. Set that card to `IN_PROGRESS`.
6. Add a session-log entry to `TASKS.md` with the card ID, commit, plan, and expected files.
7. Do the work.

Do not start with a broad refactor. Do not work on multiple cards at once. Do not silently expand scope.

## Non-negotiable rules

These come from `.agents/rules/RULES.md` and `rules.md`:

- Never write scripts to edit code. Use file-editing tools. Scripts are only for testing or debugging.
- Never copy code from another repository. Use it as a reference and build from scratch.
- For every significant problem, present multiple options, state the best one, explain why, and state its cons.
- Test scripts live in `tests/` and are removed when no longer useful.
- Security and data protection come first.

Additional project rules:

- **No Windows hardcoding.** `process.platform` is allowed only in `jarvis/platform/**` and platform-specific tests. No `C:\`, `%APPDATA%`, `%USERPROFILE%`, `.exe`, `powershell`, `taskkill`, or `cmd.exe` in business logic.
- **No shell strings.** Use `spawn(executable, args, { shell: false })`.
- **No plaintext secrets.** Use `safeStorage`; reject `basic_text`; fail closed.
- **No bypassing policy or audit.** Connector tools go through the registry, policy engine, taint tracking, and audit log.
- **No cloud model for personal content.** Email and calendar content stays local unless a future decision explicitly changes this.
- **No unsupported platform claims.** A platform is supported only after CI or recorded manual verification.
- **No secrets in the repo.** No tokens, credentials, personal data, or machine-specific paths.

## Status vocabulary

Use exactly these values in `TASKS.md`:

`TODO`, `IN_PROGRESS`, `BLOCKED`, `REVIEW`, `DONE`, `DEFERRED`.

Rules:

- `DONE` requires review and evidence.
- `REVIEW` means implementation and tests are complete but not yet reviewed.
- `BLOCKED` requires the exact blocker and the smallest unblock action.
- `DEFERRED` requires a reason and a trigger for revisiting.

## Before you finish

1. Run the card's tests and the full suite:
   ```bash
   cd jarvis
   npm test
   ```
2. Run the platform hygiene guard once it exists (E0-07).
3. Tick only the acceptance criteria you actually proved.
4. Update the status board in `TASKS.md` section 7.
5. Append a session-log entry in section 11 with:
   - card ID and commit;
   - what changed;
   - exact commands and results;
   - what was not verified and why;
   - next action.
6. Set the card to `REVIEW` unless a reviewer has already accepted it.
7. If you discovered new work, add a card. Do not hide it in the current diff.

## Handoff message template

Use this when ending a session:

```markdown
Card: E0-01
Status: REVIEW
Commit: <short SHA>

Changed:
- <file>: <what and why>

Verified:
- `cd jarvis && npm test` on <OS>: <result>
- <specific test or command>: <result>

Not verified:
- <item> because <reason>

Next:
- <card ID or exact action>

Blocked:
- <none or exact blocker>
```

## Where things live

| Topic | Location |
|---|---|
| Work plan, decisions, status | `TASKS.md` |
| User rules | `.agents/rules/RULES.md`, `rules.md` |
| App entry | `jarvis/main.js` |
| Policy and approvals | `jarvis/core/policy/`, `jarvis/core/runtime/` |
| Audit | `jarvis/backend/security/audit-log-store.js` |
| Existing fixture integrations | `jarvis/core/integrations/` |
| Tests | `jarvis/tests/` |
| New platform layer | `jarvis/platform/` |
| New real connectors | `jarvis/core/connectors/` |

## Current focus

**Epic `E0` (`E0-01`–`E0-09`), Epic `E1` (`E1-01`–`E1-05`), and `E2-01`–`E2-04` are `DONE` (CI run `51624709171` passed 6/6 at `7810220`). `S1-01`–`S1-09` and `E2-05` (`d12bda9`) are `REVIEW`. `E2-06` (`5ab406a`) is `BLOCKED` on `E3`–`E5` real providers for app wiring.** Next up: review `E2-05` and mark it `DONE` before starting `E2-07`.

If `TASKS.md` and this file disagree, `TASKS.md` wins. Fix this file in the same change.
