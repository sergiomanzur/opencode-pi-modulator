# Design: opencode-pi-modulator

## Goal

Bring [`@pathguided/pi-modulator`](https://github.com/PathGuided/pi-modulator) to OpenCode V2 so its model-specific DeepSeek modulation applies automatically whenever any DeepSeek model is selected, while keeping every layer disableable at runtime.

## Non-goals

- Not a Pi replacement or a dual-harness package; Pi users should keep using upstream.
- No new executable profile language; profiles remain declarative validated JSON.
- No native UI panel in OpenCode; control is via config, env, and commands.
- No per-model calibration for non-V4.1-Flash DeepSeek models (the bundled rule set is reused intentionally).

## Why a port is needed

Upstream is a Pi 1.9+ extension (`extensions/modulator.ts`) on top of a Pi-free ESM engine (`src/*.mjs`), three Pi skills, and declarative profiles pinned to exact `provider/model` routes. OpenCode was detected as the active harness (desktop + CLI 2.6.7) and Pi was not installed. Upstream has no OpenCode adapter. The pure engine can be vendored unchanged in substance, while a new adapter maps OpenCode V2 plugin hooks/commands/skills/tools onto it.

## Architecture

```
OpenCode V2 server
  └─ plugin entry src/plugin.js  ({ id: "opencode-pi-modulator", setup(ctx) })
       └─ src/adapter.js  (createModulatorRuntime)
            ├─ src/config.js           options/env parsing, DeepSeek pattern matcher, paths
            ├─ src/opencode-bridge.js  OpenCode input/result/error ↔ engine canonical shapes
            ├─ src/profile-loader.mjs  bundled/path/https profiles + SHA-256 + cache (vendored)
            ├─ src/schema-validator.mjs (vendored)
            ├─ src/engine.mjs + helper modules (vendored)
            ├─ profiles/*.profile.json, schema/profile.schema.json (vendored)
            └─ skills/modulator-{spec,build,review}/SKILL.md (vendored/adapted)

  Session request (agent loop)
    context hook ──► turn tracking (endTurn previous + startTurn), cached turn-0 system
                     sections, frozen env fact sheet appended to first user message
  Tool calls
    execute.before ──► canonical tool name/input, engine.toolCall guards/blocks,
                       pending tool-call tracking for turn semantics
    execute.after  ──► engine.toolResult notes appended to completed content or error
                       message; pending tool-call/result context
  Session goes idle
    experimental.idle ──► engine.beforeSettle() nudge via ctx.session.synthetic (once)
  Commands: /modulator, /modulator-spec, /modulator-build, /modulator-review
  Skills: modulator-spec, modulator-build, modulator-review (autoinvoke: false)
  Tools (full mode): modulator_artifact, modulator_complete_build, modulator_complete_review
```

### Per-session state

`state.sessions: Map<sessionID, Record>` holds `role`, model seen from the latest `context` event, cwd, attached spec + revision, cached engine key, cached system sections, turn-open flag and pending tool calls. `syncEngine(record)` creates a fresh engine whenever the profile revision, spec revision, role, cwd, matched status, or shadow flag changes; otherwise the same engine is reused. `role: off` or a non-matching model clears the engine.

`state.profile`, `profileRevision`, and `profileSource` are global to the plugin instance; `/modulator load` swaps the profile for all sessions (engines rebuilt lazily).

### Model matching

`matchesModelPatterns(providerID, modelID, patterns)` implements the user requirement "used when using any deepseek model":

- Default `["deepseek"]`; non-wildcard patterns are case-insensitive substrings over `provider/model`, provider, and model (after stripping `:max`-style suffixes).
- Wildcard patterns (`*`) become anchored regexes.
- Non-matching models are completely untouched: no fact sheet, no sections, no notes, no blocks, contract tools refuse.

### Tool mapping

| OpenCode tool | Canonical engine tool | Input translation |
| --- | --- | --- |
| `shell` | `bash` | pass-through (`command`, `workdir`, ...) |
| `glob` | `find` | pass-through |
| `patch` | `apply_patch` | adds `path` (first prod target from `patchText`, else first target) + `paths` |
| `edit` | `edit` | copy with `oldText=oldString`, `newText=newString`; mutations synced back |
| `read` | `read` | original input object, so in-place widening reaches the actual tool |
| `write` | `write` | pass-through |
| meta tools, `execute` wrapper | skipped for guards/turn tracking | |

Errors: `event.error.message` is fed as text with `isError: true`. `File not found` and `Found N matches` are normalized via updated regexes in `habit-guards.mjs`. Notes on errors replace `event.error` with a plain `{ message, error?, metadata? }` object, which OpenCode's post-hook adapter normalizes back to a `Tool.Error`.

### Toggles

| Layer | Control | Behavior when off |
| --- | --- | --- |
| Global | config `enabled:false` / `mode:"off"` / `profile:"off"` / env `MODULATOR_OFF=1` or `PI_MODULATOR_OFF=1`; or remove the plugin entry | Setup registers nothing (no hooks/commands/skills/tools); zero prompt bytes. Config hot reloads. |
| Ambient-only | config `mode:"ambient"`, or env `MODULATOR_MODE=ambient` | Hooks stay; no contract tools/skills/commands besides `/modulator`; build/review commands refuse. |
| Session | `/modulator off`, `/modulator ambient`, `/modulator build`, `/modulator review` | `off` clears the engine and makes contract tools refuse "inactive"; next context injects nothing. |
| Observation | config `shadow:true` / `MODULATOR_SHADOW=1` | Engine's shadow mode: no sections/fact sheet/notes/blocks/nudge; `wouldHaveFired` increments; status reports it. |

### Failure isolation

- Plugin `setup` is wrapped in try/catch in `plugin.js` so a setup error cannot disable the V2 plugin generation.
- Each hook registration and each transform item is individually try/caught; hook callbacks catch and log internally.
- Only the intentional pre-tool block throws through `execute.before`, which is the documented failure channel for rejecting a single tool call.
- Profile load failures fail closed: modulation inactive until a valid profile loads; error shown in status and `/modulator load`.

### Performance constraints

Guards run synchronously inside the OpenCode server, so anything scanning the filesystem must be bounded:

- Advisory checkout inventory walk: ≤350 ms deadline on non-git dirs, cached 30 s per engine (upstream rescanned every turn).
- Non-git lightweight tree digest (used by green checkpoint capture when a test run succeeds): ≤300 ms / 2,000 files, returns `null` when exceeded instead of stalling.
- Git-based operations use upstream's existing timeouts.
- Env fact sheet probe: ≤400 ms deadline, computed once per engine session.

These bounds were added after live testing showed an unbounded non-git home-directory scan blocking the server event loop and causing watchdog restarts.

## Trade-offs and deviations accepted

- No thinking ceiling enforcement for this profile (no-op upstream because bounds are max).
- No hard `terminate` on completion tools (not available in OpenCode's Tool.Result); gates + skill instructions + idle nudge cover it.
- Status/usage commands surface as command errors because V2 plugin commands have no output channel.
- Turn/single-call streak semantics are reconstructed approximations from requests + tool hook events, with the Code Mode `execute` wrapper excluded.
- `/modulator` session state is in memory and resets on plugin/service reload.
