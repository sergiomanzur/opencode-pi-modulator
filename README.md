# opencode-pi-modulator

OpenCode V2 port of [`@pathguided/pi-modulator`](https://github.com/PathGuided/pi-modulator): declarative, model-specific modulation profiles for DeepSeek models, wired into OpenCode's server plugin API.

- **Ambient guards** run automatically on every DeepSeek session. They inject **zero bytes when silent** and react only when a concrete failure pattern appears in a tool call or tool result.
- **Task-contract loop** (spec → build → review) is available in full mode through three commands/skills and three tools with refusal gates.
- **Toggleable at three levels**: config kill switch, per-session commands, and shadow mode.
- **Any DeepSeek model** is matched by default (`deepseek` substring over provider/model), not just one exact route.

> Upstream `pi-modulator` is built for [Pi](https://www.npmjs.com/package/@earendil-works/pi-coding-agent) (v1.9+). This repository is an independent OpenCode V2 port. It is not loadable in Pi and is not affiliated with PathGuided. GPL-3.0-only; see [License & credits](#license--credits).

## Requirements

- OpenCode with the **V2 plugin API** (verified on OpenCode **2.6.7**, Windows 11 / desktop + CLI).
- Optional: `node` on `PATH` for JavaScript/TypeScript truncated-write syntax probes. Without it, the port falls back to a conservative delimiter check.
- Optional: `git` on `PATH` for the git-aware guards (checkout inventory, green checkpoints, hygiene checks). Non-git folders work with bounded scans.

## What you get

### 1. Automatic ambient layer (every matched DeepSeek session)

These come from the vendored profile (`deepseek-official-v2`, v2.1.0) and run in the default `ambient` role:

| Guard | Trigger | What the model sees |
| --- | --- | --- |
| `env_fact_sheet` | First request of a session | Frozen one-line host/runtime/tmpdir/repo-marker/git facts (≤480 chars, ≤400 ms) attached to the first user message of the outgoing request; it is not persisted. |
| `recover_partial_write` | Successful `write` of a source file whose content looks syntactically truncated | `[partial-write check] ...` recovery note with `oldString`/`newString` tail hint (once per file). |
| `fix_edit_anchor` | Failed `edit` (exact match miss) | `[edit-anchor]` hint; on the 2nd+ consecutive failure for the same file, a numbered ±20-line excerpt around the best anchor. |
| `fix_missing_path` | `File not found` / ENOENT on `read`/`edit`/`shell` | `[path inventory]` with checkout-relative nearby/test files. |
| `pre_commit_hygiene_check` | After `git commit` in `shell` | Pre-commit hygiene findings (syntax, diff whitespace/conflict checks, warning suppressions, stray artifacts, post-commit dirty tree). |
| `keep_best_green_checkpoint` | A test command starts failing after edits that followed a green test run | `[green checkpoint]` with the last green tree and `git diff --stat`. |
| `stop_shell_patching` | `shell` heredoc / `sed -i` / `perl -i` / inline script file writes | `[edit-tool notice]` telling the model to switch to `edit`/`write`. |
| `parallelize_midrun_tools` | 4+ consecutive single-call turns | `[batching tip]`. |
| `stop_serial_lookups` | 3+ consecutive single-lookup turns | `[batching notice]` with checkout file inventory. |

Notes are appended to the tool result (or to the tool error message for failed tools) at the moment the pattern fires. The engine applies per-rule `max_doses`, cooldowns, and a per-turn nudge budget (`max_nudges_per_turn: 2`). A per-session let-go limit prevents infinite nagging.

Additional rules in other profiles are supported by the engine, including read widening (`runtime_plumbing` / `widen_small_reads`), stuck-repair pivot, cold-diff audit, and verification gates. Overlapping multi-hunk edit folding only applies when a tool sends an `edits` array; OpenCode's single-hunk `edit` tool does not, so that rule is a no-op for stock OpenCode edit calls.

### 2. Task-contract loop (full mode, explicit)

| Command | What it does |
| --- | --- |
| `/modulator-spec <goal> [--out path.md]` | Sends the spec-authoring skill to the model. Does not change the role or require tools. Writes `.modulator/specs/<slug>/spec.md` (or the given path). |
| `/modulator-build [spec.md]` | Switches the session to `build` role, optionally attaches a compatible `spec.md`, and sends the build skill as a user prompt. |
| `/modulator-review [spec.md] [git-range]` | Switches the session to `review` role, optionally attaches a compatible `spec.md`, and sends the review skill. |

Skills are also registered natively (`modulator-spec`, `modulator-build`, `modulator-review`, `autoinvoke: false`). Calling the native `skill` tool with `modulator-build` / `modulator-review` while full mode is enabled switches the role too.

Build role behavior (from the bundled profile):

- Turn-0 system section (`modulator_build_contract`) is injected on every request while in build role.
- **Pre-edit matrix gate**: on a complex spec (4,000+ chars and 5+ requirements), the first production-code `edit`/`write` is blocked until a valid Requirements-to-Test Matrix is recorded via `modulator_artifact({ kind: "matrix", payload })`. Test-file edits are allowed. The block surfaces as a tool error to the model (the tool call itself is rejected before execution).
- **Done-Done completion gate**: `modulator_complete_build` refuses once if matrix/certification/test coverage/hygiene is incomplete, then the shared refusal cap lets a retry through. Artifacts are written under OpenCode data (`~/.local/share/opencode/pi-modulator/scratch/<session>/junior-protocol/`), outside the repository checkout.
- **Settle nudge**: if the model stops without completing while in `build`/`review`, the `experimental.idle` hook queues one synthetic message pointing at `modulator_complete_build` / `modulator_complete_review`.

Review role behavior:

- Turn-1 review env fact sheet, verdict gates for `pass` with demoted/non-actionable defects, too many blocking findings on `needs-fix`, and evidence-only defects that never trace production code.
- Inspection nudges for caller/producer seam audits and live probes after enough review tool calls.
- `modulator_complete_review` refuses gaps once, then the shared cap lets a retry through.

Contract tools:

| Tool | Allowed role | Purpose |
| --- | --- | --- |
| `modulator_artifact` | `build`, `review` | Record `matrix`, `plan`, or `certification` JSON/text outside the checkout. |
| `modulator_complete_build` | `build` | Submit Done-Done summary + `tests_run`; evaluated by build completion gates. |
| `modulator_complete_review` | `review` | Submit `verdict`, structured `findings`, optional `limitations`/`summary`; evaluated by review verdict gates. |

Tool refusal semantics: the executor throws an error; OpenCode returns it to the model as a failed tool call, so the model can read the gap and retry. Calling a contract tool in the wrong role (or off / unmatched model / missing profile) returns a descriptive error.

### 3. Control commands and toggles

| Command | Effect |
| --- | --- |
| `/modulator` or `/modulator status` | Returns status: mode, role, current model + DeepSeek match, profile + SHA-256, spec, turn counts, `acted`, `wouldHaveFired`, artifact paths. OpenCode V2 plugin commands return `void`, so this report (and usage errors) is surfaced as a command error/notice by the client. |
| `/modulator off` | Disables modulation for this session: no hooks act, contract tools refuse with "inactive (role is off)". |
| `/modulator ambient` | Restores the automatic guard layer for this session. |
| `/modulator build [specPath]` | Same as `/modulator-build`. |
| `/modulator review [specPath]` | Same as `/modulator-review`. |
| `/modulator spec <path>` | Attach a compatible `spec.md` to the current session (no model turn). `/modulator spec` with no path clears it. |
| `/modulator load <id\|path\|https-url> [sha256]` | Load, SHA-256 verify, schema-validate, and activate a declarative profile. On failure it fails closed (modulation disabled until a valid profile is loaded) and returns the error. |

Three independent off-switches:

1. **Global kill switch** — in `~/.config/opencode/opencode.json`, set the plugin entry's `enabled: false`, set `mode: "off"`, remove the entry, or set `MODULATOR_OFF=1` / `PI_MODULATOR_OFF=1` in the environment of the OpenCode server. Config edits hot-reload; env changes apply when the plugin setup next runs (restart the service if needed). With `enabled: false`, nothing registers: no hooks, tools, commands, or skills; zero prompt bytes.
2. **Per-session switch** — `/modulator off` / `/modulator ambient` / `/modulator build` / `/modulator review`. State is in memory for the plugin instance; a new session starts at the configured default role (`ambient` unless `role` is set), and a service/plugin reload resets sessions.
3. **Shadow mode** — `shadow: true` (or `MODULATOR_SHADOW=1`). The engine runs detection and increments `wouldHaveFired`, but injects no system sections, fact sheet, notes, or blocks, and the idle nudge is silent. Useful to evaluate before trusting it. `acted` stays empty; check `/modulator status`.

`mode` values:

- `"full"` (default): ambient guards + task-contract tools/skills/commands.
- `"ambient"`: ambient guards only; contract tools/skills are not registered, `/modulator build|review` is refused. `/modulator`, `/modulator off`, `/modulator ambient`, `/modulator spec`, `/modulator load`, `/modulator status` still work.
- `"off"`: same as disabled (nothing registered).

## Install

Requires OpenCode V2 (tested with 2.6.7).

### 1. Get this repository

```sh
git clone https://github.com/sergiomanzur/opencode-pi-modulator.git
```

On this machine it is already cloned at `C:\Users\sergi\projects\opencode-pi-modulator`, and the live config already references it.

### 2. Add it to the OpenCode server plugin list

Edit `~/.config/opencode/opencode.json` (global) or a project `opencode.json` / `.opencode/opencode.json`:

```json
{
  "plugins": [
    {
      "package": "file:///C:/Users/sergi/projects/opencode-pi-modulator",
      "options": {
        "enabled": true,
        "mode": "full",
        "role": "ambient",
        "models": ["deepseek"],
        "shadow": false
      }
    }
  ]
}
```

- Use a `file://` URL or an absolute path to the cloned folder (the folder must contain this `package.json` with `exports`). Relative `./` paths resolve from the config file's directory.
- Preserve any other entries in your `plugins` array.
- Config changes hot-reload; no restart is required. The plugin also watches its own source files, so editing the clone reloads the plugin. `/reload` or `opencode reload` forces a reload if needed.

Verify it loaded:

```sh
opencode plugin list                                    # shows opencode-pi-modulator
opencode api get /api/command                           # includes /modulator, /modulator-build, ...
opencode api get /api/skill                             # includes modulator-spec/build/review
```

The contract tools (`modulator_artifact`, `modulator_complete_build`, `modulator_complete_review`) appear in OpenCode's tool catalog after loading.

### Configuration options

| Option | Default | Meaning |
| --- | --- | --- |
| `enabled` | `true` | `false` disables the entire plugin (nothing registered). |
| `mode` | `"full"` | `"full"`, `"ambient"`, or `"off"`. |
| `role` | `"ambient"` | Initial per-session role: `"ambient"`, `"build"`, `"review"`, or `"off"`. Forced to `"ambient"` when `mode` is `"ambient"`. |
| `models` | `["deepseek"]` | Patterns matched against provider/model. See [Model matching](#model-matching). String comma lists also accepted. |
| `profile` | `"deepseek-official-v2"` | Bundled profile ID, local JSON path (relative paths resolve from the session/location directory), or `https://` URL. `"off"` disables modulation. |
| `profileSha256` | none | Optional 64-hex SHA-256 pin for the profile. |
| `spec` | none | Optional initial `spec.md` path to attach to new sessions. |
| `shadow` | `false` | Shadow mode (track `wouldHaveFired`, never inject/block). |
| `offline` | `false` | Offline profile loading: remote profiles must come from the verified cache. |
| `dataDir` | `%USERPROFILE%\.local\share\opencode\pi-modulator` (or `$XDG_DATA_HOME`) | Scratch/artifact root. |
| `cacheDir` | `%USERPROFILE%\.cache\opencode\pi-modulator` (or `$XDG_CACHE_HOME`) | Profile cache for HTTPS sources. |

Environment fallbacks (used when the option is absent):

| Variable | Purpose |
| --- | --- |
| `MODULATOR_OFF=1`, `PI_MODULATOR_OFF=1` | Global disable (only these two can override `enabled: true`). |
| `MODULATOR_MODE`, `PI_MODULATOR_MODE` | `full` / `ambient` / `off`. |
| `PI_MODULATOR_ROLE`, `MODULATOR_ROLE` | Initial role. |
| `PI_MODULATOR_PROFILE`, `MODULATOR_PROFILE` | Profile source (or `off`). |
| `PI_MODULATOR_SHA256`, `MODULATOR_SHA256` | Profile SHA-256 pin. |
| `PI_MODULATOR_SPEC`, `MODULATOR_SPEC` | Initial spec path. |
| `MODULATOR_SHADOW`, `PI_MODULATOR_SHADOW` | Shadow mode. |
| `PI_OFFLINE`, `MODULATOR_OFFLINE` | Offline profile mode. |
| `MODULATOR_MODELS` | Comma-separated model patterns. |

## Model matching

The port deliberately replaces upstream's exact `provider/model` selector with pattern matching so it applies to **any DeepSeek model**:

- Default pattern: `["deepseek"]`.
- Patterns without `*` are case-insensitive **substring** matches against `provider/model`, the provider ID, and the model ID (after stripping `:thinking`/`:max`-style suffixes).
- Patterns with `*` are anchored globs tested against `provider/model`, model ID, and provider ID.

| Route (`provider/model`) | Default `deepseek` |
| --- | --- |
| `opencode-go/deepseek-v4.1-flash` | matched |
| `deepseek/deepseek-chat` | matched |
| `openrouter/deepseek/deepseek-v3.2` | matched |
| `nvidia/deepseek-ai/deepseek-r1` | matched |
| `anthropic/claude-sonnet-4-5` | not matched |

Narrowing examples: `models: ["deepseek/*"]` matches only provider `deepseek`; `models: ["opencode-go/deepseek-*"]` matches one provider's DeepSeek models; `models: ["deepseek", "my-proxy/qwen-*"]` adds another family.

The bundled rules were tuned upstream for DeepSeek V4.1 Flash. Applying them to every DeepSeek route is intentional here, but it is not per-model calibration. You can point `profile` (or `/modulator load`) at another bundled/custom declarative profile at any time.

## Profiles and security

Bundled profiles (pure declarative JSON, schema `pathguided-modulator-profile/v1`, validated by `schema/profile.schema.json`):

| ID | SHA-256 | Notes |
| --- | --- | --- |
| `deepseek-official-v2` (default) | `e6cfa2b67b4c8e88ee6c5b8d37cdbc97e82631df2e3607909d3fa1fbfd109031` | DeepSeek V4.1 Flash rules (v2.1.0). |
| `deepseek-isoquant-v2` | `4e571cc7f94a982382435bff10a384b428eb13c2983fecda3504d25954125e12` | US-based ZDR route via Isoquant. |

Profile safety properties from upstream are preserved:

- Profiles contain **zero executable code**; rules reference only the engine's closed primitive catalog. Unknown properties/primitives/templates fail schema validation.
- Loading is fail-closed: validation and optional SHA-256 pinning happen before activation; a failed `/modulator load` disables modulation rather than silently keeping the old profile.
- Remote profiles must be `https://` (or localhost/127.0.0.1 for tests), ≤1 MiB, and are cached only after hash + schema validation.
- `offline: true` / `PI_OFFLINE=1` restricts remote profiles to the verified cache.
- The engine repo-level safety behavior is retained: broad recursive traversal of `/`, home, or ancestors of cwd through shell/grep/glob is refused in `execute.before`.

Operational note: synchronous guards run inside the OpenCode server process. This port bounds the non-git scans it added (advisory inventory walk and non-git working-tree digest) so a large non-git working directory (like a home folder) cannot stall the event loop. Guard git calls have upstream timeouts.

## Differences from the Pi upstream

| Area | Pi upstream | This OpenCode port |
| --- | --- | --- |
| Host | Pi 1.9+ extension | OpenCode V2 server plugin (`Plugin.define`-compatible default `{ id, setup }`; no dependency on `@opencode/plugin` at runtime). |
| Model match | Exact `provider/model` selectors | Any DeepSeek route via `models` patterns (default `deepseek`). |
| Hooks | Pi lifecycle hooks | `session.context` (system sections, fact sheet, turn tracking), `tool.execute.before/after`, `experimental.idle`, commands, skills, tools. |
| Tool names | `bash`, `read`, `edit`, `write`, `apply_patch`, `grep`, `find`, ... | Maps `shell`→`bash`, `glob`→`find`, `patch`→`apply_patch`; passes `read`/`write` inputs by reference; translates OpenCode `edit`'s `oldString`/`newString` and its error wording. |
| Turn tracking | Pi `turn_start` / `turn_end` with assistant tool-call blocks | Reconstructed from each `context` request plus observed tool calls; nested Code Mode calls count individually and the outer `execute` wrapper is excluded. |
| Thinking ceiling | Lowers model thinking level when profile bound is lower | Not applicable to the bundled profile (all bounds are `max`); OpenCode model-variant changes are not forced. |
| Hard run termination | `modulator_complete_*` returns `terminate: true` | OpenCode `Tool.Result` has no terminate flag. Skills still instruct the model to stop; accepted completions return normally, and `completed` silences the idle settle nudge. |
| Settle guard | `agent_before_settle` injection | `experimental.idle` hook admits one synthetic message per run (`ctx.session.synthetic`) in build/review roles. |
| Status / feedback | Pi `ctx.ui.notify` and status bar | `/modulator status` and usage errors are reported through the command error channel; state-changing commands are silent. |
| Skills/commands | `/skill:modulator-*`; `disable-model-invocation` | Native skills registered with `autoinvoke: false`; top-level commands `/modulator-spec`, `/modulator-build`, `/modulator-review` send the skill prompt directly. |
| Overlap folding | Folds multi-hunk `edit({ edits: [...] })` | Engine rule retained, but stock OpenCode `edit` is single-hunk, so no-op unless a tool/profile supplies `edits`. |
| Read widening | Active when profile has `runtime_plumbing` rule | Supported when a profile enables it; bundled DeepSeek profile has no such rule. |
| Partial-write syntax probe | `process.execPath` assumed to be Node | Handles compiled/Bun hosts (tries `node` when on Bun; falls back to delimiter check if no Node binary); accepts Node 22.17 TypeScript EOF diagnostics. |
| Unsupported env flags | `PI_MODULATOR_SPEC`, `PI_MODULATOR_ROLE`, etc. | Supported via options/env table above. Pi-only CLI flags (`--modulator-*`) are not parsed by OpenCode; use plugin options. |

## Troubleshooting

- **Plugin not listed**: check `opencode plugin list`; confirm the `package` path is correct and `package.json` has `exports`. Check `~/.local/share/opencode/log/opencode.log` for `loading plugin` entries and errors. Save the config or run `opencode reload`.
- **`/modulator status`** shows `model: ... [not matched]`: add a pattern matching your route in `models` (or set `models: ["deepseek", "your-route"]`). A model only matches after its first request or once the session model is resolved.
- **`profile: error (...)`**: re-load a valid profile with `/modulator load`, or fix `profile`/`profileSha256`. A SHA-256 pin mismatch shows `failed to load profile ... SHA-256 mismatch`.
- **Contract tools refuse with "only applies to matching models"**: the active model is not DeepSeek per `models`, or the model isn't resolved yet.
- **Guard seems slow in a huge non-git folder**: non-git inventory walks are capped at ~350 ms and cached for 30 s; non-git tree digests are capped at 300 ms / 2,000 files and return no snapshot if exceeded. Git repositories use fast git plumbing instead.
- **Guard fired unexpectedly / toggling off**: `/modulator off` for the session; `"enabled": false`, `"mode": "off"`, or `"mode": "ambient"` in config for persistence; `"shadow": true` to observe only.
- **After editing this repo's source**: OpenCode watches the plugin files and reloads; `/reload` or `opencode reload` forces it.

## Development

```sh
npm test
```

69 tests on Node 22.17 (Windows):

- `test/config.test.mjs` — option/env parsing, kill switches, model pattern matching.
- `test/opencode-bridge.test.mjs` — OpenCode↔engine translation helpers.
- `test/adapter.test.mjs` — full plugin wiring against a fake OpenCode V2 context: registrations, context injection, ambient guards, error/result note injection, matrix gate, build/review gates, toggles, profile loading with SHA pinning, shadow mode, idle nudge, non-DeepSeek sessions.
- `test/upstream-*.test.mjs` — vendored upstream engine/profile-loader/spec-parser suites (only the partial-write assertion updated from `oldText` to `oldString`). The partial-write check runs `node --check` against the host's Node; on Node 22.17 the TypeScript diagnostic matcher was widened for trailing caret diagrams.

Layout:

```text
src/plugin.js           OpenCode V2 entry point (default { id, setup })
src/adapter.js          hook/command/skill/tool wiring + session state
src/config.js           options/env parsing, DeepSeek pattern matching, paths
src/opencode-bridge.js  tool input/output/error translation helpers
src/*.mjs               vendored pi-modulator engine modules (GPL-3.0-only)
profiles/               bundled declarative profiles
schema/                 profile JSON schema
skills/                 modulator-spec / modulator-build / modulator-review (GPL-3.0-only)
test/                   unit + integration tests
```

Design notes: [DESIGN.md](DESIGN.md). Implementation plan/history: [docs/superpowers/plans/2026-12-22-opencode-pi-modulator.md](docs/superpowers/plans/2026-12-22-opencode-pi-modulator.md).

## License & credits

GPL-3.0-only. See [LICENSE](LICENSE) and [NOTICE](NOTICE).

- Upstream engine, profiles, schema, and skill prose: [`PathGuided/pi-modulator`](https://github.com/PathGuided/pi-modulator), commit `c139474313fccbd5024ffab783b8a97ec045488d`.
- OpenCode V2 adapter, model matching changes, bridge/translation layer, tests, and bounded-scan fixes: this repository.
