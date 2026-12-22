# OpenCode pi-modulator Port — Implementation Plan

> Status: complete. Implemented natively in this session after the user approved the full port with global/per-session/shadow toggles.

**Goal:** Port `@pathguided/pi-modulator` to an OpenCode V2 plugin that activates automatically on any DeepSeek model, with a config kill switch, per-session commands, and shadow mode.

**Architecture:** Vendored pure-ESM engine/profiles/schema/skills from upstream; new OpenCode V2 adapter mapping `context`, tool `execute.before/after`, `experimental.idle`, commands, skills, and contract tools onto the engine.

**Tech stack:** Plain ESM JavaScript (no runtime deps), Node 22.17 test runner for development, OpenCode V2 plugin API 2.6.7.

**Spec:** `DESIGN.md`, `README.md` (user-approved scope: full port, toggleable).

## Global constraints

- GPL-3.0-only, retaining upstream LICENSE and attribution in NOTICE.
- Zero runtime npm dependencies; no `@opencode/plugin` import required at runtime.
- Model matching must default to any DeepSeek route.
- `enabled:false` / `mode:off` / env kill must register nothing.
- All setup/hook failures isolated so plugin cannot take down the V2 generation (except intentional pre-tool blocks).
- Sync filesystem scans must be bounded.

## Review focus

- Large non-git cwd (home directory) must not block the server event loop — covered by bounded inventory walk/TTL and bounded tree digest; live repro previously restarted the server.
- Non-DeepSeek model sessions must receive no injected context, notes, or tool blocks — covered in adapter tests.
- Contract tools called in the wrong role or on unmatched models must fail with a clear message instead of leaking state — covered.
- Shadow mode must not inject/mutate/block — covered.
- Failed profile load (bad path or SHA mismatch) must fail closed and be recoverable via `/modulator load` — covered.

---

### Task 1: Scaffold and vendor upstream

- [x] Create project folder and git repo placeholder.
- [x] Copy upstream engine (`src/*.mjs` except benchmark-only `run-metrics.mjs`), `profiles/*.json`, `schema/profile.schema.json`, `LICENSE`; normalize LF so profile hashes match upstream README.
- [x] Write `NOTICE` with attribution and modification list.
- [x] Add package.json (`exports` "." and "./server" → `src/plugin.js`).

### Task 2: Port engine deltas

- [x] `habit-guards.mjs`: accept OpenCode errors (`File not found`, `Found N matches`), OpenCode `oldString` wording, bound non-git walk (350 ms), cache inventory 30 s.
- [x] `edit-ergonomics.mjs`: anchor extraction also reads `oldString`.
- [x] `partial-write.mjs`: dynamic `node:module.stripTypeScriptTypes` (Bun-safe), Node-binary fallback for `--check`, TS EOF matcher for trailing carets, OpenCode `oldString/newString` recovery text.
- [x] `hygiene-checkpoint.mjs`: bound non-git lightweight tree digest (300 ms / 2,000 files, return null when exceeded).

### Task 3: OpenCode V2 adapter

- [x] `src/config.js`: parse options/env, defaults, ambient-mode role clamp, DeepSeek pattern matcher, data/cache paths.
- [x] `src/opencode-bridge.js`: tool name mapping (`shell`→`bash`, `glob`→`find`, `patch`→`apply_patch`), canonical edit/read inputs, patch path extraction, result text extraction, notes appenders, error replacement, fact-sheet injection, arg/skill helpers.
- [x] `src/adapter.js`: setup/toggles, profile load/swap fail-closed, session records + engine sync, context hook (turn tracking, sections, fact sheet), tool hooks (guards/blocks/notes/turn calls), idle settle nudge, `/modulator` control command, skill commands, native skill registration, contract tool registration and role/model validation.
- [x] `src/plugin.js`: default `{ id, setup }` with top-level catch.
- [x] Adapt three skill files for OpenCode commands/tools.

### Task 4: Tests

- [x] `test/config.test.mjs` (9 tests).
- [x] `test/opencode-bridge.test.mjs` (12 tests).
- [x] `test/adapter.test.mjs` (15 integration tests with fake ctx): registrations, kill switches, ambient mode, context injection/matching, ambient guards, partial-write, serial lookup batching, build workflow + pre-edit gate, done-done happy path + refusal cap, review workflow + gates, idle nudge, toggles/status/spec/profile load SHA, shadow mode, unmatched model tool refusal.
- [x] Vendor upstream engine tests (`test/upstream-*.test.mjs`): 33 tests; update only the partial-write assertion oldText→oldString.
- [x] `npm test` → 69 pass / 0 fail on Node 22.17.

### Task 5: Live integration in the user's OpenCode

- [x] Add plugin entry to `C:\Users\sergi\.config\opencode\opencode.json` with `file:///C:/Users/sergi/projects/opencode-pi-modulator` and options `{enabled:true, mode:full, role:ambient, models:[deepseek], shadow:false}`.
- [x] Verified via `opencode plugin list` (opencode-pi-modulator local loaded), `/api/command` (4 commands), `/api/skill` (3 skills, autoinvoke false), and tool catalog system message (3 modulator tools).
- [x] Fixed live-discovered event-loop stall: bounded non-git inventory walk + cached; bounded non-git tree digest; re-ran `npm test` (69 pass) without server restart.

### Task 6: Docs, commit, publish

- [x] Write README.md, DESIGN.md, this plan, update NOTICE.
- [x] `git init`, commit, create `github.com/sergiomanzur/opencode-pi-modulator` via `gh`, push `main` (branch tracks `origin/main`).
- [x] Add `.gitattributes` (`* text=auto eol=lf`) so bundled profile SHA-256 hashes stay reproducible on Windows checkouts.
