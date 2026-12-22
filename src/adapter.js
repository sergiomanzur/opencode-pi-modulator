// OpenCode V2 adapter for the pi-modulator engine.
// Thin wiring: session hooks + tool hooks + commands + tools + skills.

import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  matchesModelPatterns,
  parseConfig,
  safeSessionFileName,
} from './config.js';
import {
  applyCanonicalEditMutations,
  appendNotesToResult,
  canonicalToolName,
  canonicalizeToolInput,
  errorWithNotes,
  extractResultText,
  injectFactSheet,
  isCodeModeWrapper,
  isModulatorTool,
  normalizePathArg,
  specPathFromArgs,
  splitArgs,
  wrapSkillPrompt,
} from './opencode-bridge.js';
import { createModulatorSession } from './engine.mjs';
import { loadProfile } from './profile-loader.mjs';
import { parseSpecMarkdown } from './spec-parser.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const SKILLS_DIR = join(ROOT, 'skills');
const SKILL_IDS = ['modulator-spec', 'modulator-build', 'modulator-review'];
const BUILD_SKILLS = new Set(['modulator-build', 'modulator-review']);

const ARTIFACT_SCHEMA = {
  type: 'object',
  properties: {
    kind: {
      type: 'string',
      enum: ['matrix', 'plan', 'certification'],
      description:
        "Artifact kind: 'matrix' (pre-edit Requirements-to-Test Matrix JSON), 'plan', or 'certification' (Done-Done Certification JSON).",
    },
    payload: {
      type: 'string',
      description:
        "JSON string for 'matrix' ({ requirements: [{ id, clause, edge_or_fault_cases, planned_test_file, verification_command }] }) or 'certification' ({ verified_requirements: [{ req_id, status, last_run_passed, last_run_command }], self_review: { baseline_tests_intact, no_untested_clauses, boundary_and_fault_paths_checked } }), or JSON/text notes for 'plan'.",
    },
  },
  required: ['kind', 'payload'],
  additionalProperties: false,
};

const COMPLETE_BUILD_SCHEMA = {
  type: 'object',
  properties: {
    summary: {
      type: 'string',
      description: 'Done-Done summary mapping delivered file changes to every requirement.',
    },
    tests_run: {
      type: 'array',
      items: { type: 'string' },
      description: 'Exact verification commands executed and observed passing.',
    },
    notes: {
      type: 'string',
      description: 'Optional residual caveats or follow-up notes.',
    },
  },
  required: ['summary'],
  additionalProperties: false,
};

const REVIEW_FINDING_SCHEMA = {
  type: 'object',
  properties: {
    id: { type: 'string', description: 'Stable finding identifier (e.g. F1).' },
    severity: { type: 'string', enum: ['HIGH', 'MED', 'LOW'], description: 'Finding severity.' },
    category: {
      type: 'string',
      description: 'Category such as correctness, security, perf, simplification, guardrail, or evidence.',
    },
    file: { type: 'string', description: 'Repository-relative path to the affected file.' },
    symbol: { type: 'string', description: 'Nearest stable function, class, or export anchor.' },
    line: { type: 'number', description: '1-based line number for display.' },
    actionable: {
      type: 'boolean',
      description: 'Whether this finding blocks approval (triggers needs-fix).',
    },
    title: { type: 'string', description: 'Short concrete defect title.' },
    summary: { type: 'string', description: 'Concise defect summary.' },
    detail: { type: 'string', description: 'Detailed technical analysis.' },
    explanation: { type: 'string', description: 'Concrete harm explanation.' },
    evidence: { type: 'string', description: 'Observed code or live probe output demonstrating the defect.' },
    correction: { type: 'string', description: 'Minimal concrete fix required.' },
    description: { type: 'string', description: 'Alternative detailed defect description.' },
  },
  required: ['severity', 'file'],
  additionalProperties: false,
};

const COMPLETE_REVIEW_SCHEMA = {
  type: 'object',
  properties: {
    verdict: {
      type: 'string',
      enum: ['pass', 'needs-fix'],
      description: "Final audit verdict: 'pass' or 'needs-fix'.",
    },
    findings: {
      type: 'array',
      items: REVIEW_FINDING_SCHEMA,
      description: 'Structured findings with concrete evidence and harm.',
    },
    limitations: {
      type: 'array',
      items: { type: 'string' },
      description: 'Scope, environment, or unexecuted-check boundaries.',
    },
    summary: { type: 'string', description: 'Concise overview of audited files, probes run, and verdict.' },
  },
  required: ['verdict', 'findings'],
  additionalProperties: false,
};

function parseFrontmatter(raw) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(raw);
  if (!match) return { frontmatter: {}, body: raw.replace(/^\uFEFF/, '').trim() };
  const frontmatter = {};
  for (const line of match[1].split(/\r?\n/)) {
    const entry = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (!entry) continue;
    frontmatter[entry[1]] = entry[2].trim().replace(/^['"]|['"]$/g, '');
  }
  return { frontmatter, body: match[2].replace(/^\uFEFF/, '').trim() };
}

function loadSkills() {
  const skills = new Map();
  for (const id of SKILL_IDS) {
    const skillPath = join(SKILLS_DIR, id, 'SKILL.md');
    try {
      const raw = readFileSync(skillPath, 'utf8');
      const { frontmatter, body } = parseFrontmatter(raw);
      skills.set(id, {
        id,
        name: frontmatter.name || id,
        description: frontmatter.description || '',
        path: skillPath,
        body,
      });
    } catch (error) {
      console.error(`[opencode-pi-modulator] failed to read skill ${id}:`, error);
    }
  }
  return skills;
}

function firstString(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value;
  }
  return '';
}

export async function createModulatorRuntime(ctx, { env = process.env, logger = console } = {}) {
  const config = parseConfig(ctx?.options ?? {}, env);
  const registrations = [];
  const skills = loadSkills();
  const logError = (message, error) => {
    try {
      logger.error(`[opencode-pi-modulator] ${message}:`, error);
    } catch {
      // Never let logging break a request.
    }
  };

  if (!config.enabled) {
    logger.log?.('[opencode-pi-modulator] disabled by configuration/environment');
    return () => {};
  }

  const locationDirectory = firstString(
    ctx?.location?.directory,
    ctx?.location?.project?.directory,
    ctx?.location?.project?.canonical,
  ) || process.cwd();

  const state = {
    config,
    profile: null,
    profileSha: null,
    profileSource: config.profile,
    profileFromCache: false,
    profileError: null,
    profileRevision: 0,
    sessions: new Map(),
  };

  const initialDirectory = locationDirectory;

  function resolveProfileSource(source, directory = initialDirectory) {
    const raw = String(source ?? '').trim();
    if (!raw) return raw;
    if (/^https?:\/\//i.test(raw) || raw.startsWith('file://')) return raw;
    if (raw.startsWith('./') || raw.startsWith('../') || isAbsolute(raw) || /^[A-Za-z]:[\\/]/.test(raw)) {
      return resolve(directory || process.cwd(), raw);
    }
    return raw;
  }

  async function loadProfileFromSource(source, expectedSha, { directory = initialDirectory } = {}) {
    const resolved = resolveProfileSource(source, directory);
    try {
      const loaded = await loadProfile({
        source: resolved,
        expectedSha256: expectedSha || undefined,
        cacheDir: config.cacheDir,
        offline: config.offline,
      });
      state.profile = loaded.profile;
      state.profileSha = loaded.sha256;
      state.profileSource = source;
      state.profileFromCache = Boolean(loaded.fromCache);
      state.profileError = null;
      state.profileRevision += 1;
      for (const record of state.sessions.values()) clearEngine(record);
      return loaded;
    } catch (error) {
      // Fail closed: a failed load never leaves a stale profile silently active.
      state.profile = null;
      state.profileSha = null;
      state.profileSource = source;
      state.profileFromCache = false;
      state.profileError = error instanceof Error ? error.message : String(error);
      state.profileRevision += 1;
      for (const record of state.sessions.values()) clearEngine(record);
      throw error;
    }
  }

  function parseSpecText(markdown, specPath) {
    return parseSpecMarkdown(markdown, specPath);
  }

  async function readSpecFile(rawPath, directory) {
    const normalized = normalizePathArg(rawPath);
    if (!normalized) return null;
    const absolute = isAbsolute(normalized) ? normalized : resolve(directory || initialDirectory, normalized);
    const markdown = await readFile(absolute, 'utf8');
    return { spec: parseSpecText(markdown, absolute), path: absolute };
  }

  // Optional startup spec (`spec` option / PI_MODULATOR_SPEC).
  let defaultSpecState = { spec: null, path: null, error: null };
  if (config.spec) {
    try {
      const loaded = await readSpecFile(config.spec, initialDirectory);
      defaultSpecState = { spec: loaded.spec, path: loaded.path, error: null };
    } catch (error) {
      defaultSpecState = {
        spec: null,
        path: config.spec,
        error: error instanceof Error ? error.message : String(error),
      };
      logError(`failed to read initial spec '${config.spec}'`, error);
    }
  }

  // Load the initial profile before registering anything.
  try {
    await loadProfileFromSource(config.profile, config.profileSha256, { directory: initialDirectory });
  } catch (error) {
    logError(`failed to load profile '${config.profile}'`, error);
  }

  logger.log?.(
    `[opencode-pi-modulator] enabled mode=${config.mode} role=${config.role} profile=${state.profile ? state.profile.profile_id : 'unavailable'} models=${config.models.join(',')}${config.shadow ? ' shadow=true' : ''}`,
  );

  // --- Session records ---------------------------------------------------------------

  function createRecord(sessionID) {
    return {
      id: String(sessionID),
      cwd: locationDirectory,
      role: config.role,
      model: null,
      modelKnown: false,
      modelLookupAttempted: false,
      modelMatched: false,
      agent: null,
      spec: defaultSpecState.spec,
      specPath: defaultSpecState.path,
      specError: defaultSpecState.error,
      specRevision: 0,
      engine: null,
      engineKey: null,
      sections: null,
      turnOpen: false,
      pendingToolCalls: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
  }

  function getRecord(sessionID) {
    const key = String(sessionID ?? 'unknown-session');
    let record = state.sessions.get(key);
    if (!record) {
      record = createRecord(key);
      state.sessions.set(key, record);
    }
    record.updatedAt = Date.now();
    return record;
  }

  async function ensureModelForRecord(record) {
    if (record.modelKnown || record.modelLookupAttempted) return;
    record.modelLookupAttempted = true;
    try {
      const response = await ctx?.session?.get?.({ sessionID: record.id });
      const info = response?.data ?? response;
      if (info?.model && typeof info.model.providerID === 'string' && typeof info.model.id === 'string') {
        record.model = { providerID: info.model.providerID, id: info.model.id };
        record.modelKnown = true;
      }
      if (typeof info?.agent === 'string' && info.agent) record.agent = info.agent;
      if (typeof info?.location?.directory === 'string' && info.location.directory) {
        record.cwd = info.location.directory;
      }
    } catch {
      // Session lookup is best-effort; the next context request supplies the model anyway.
    }
  }

  function clearEngine(record) {
    record.engine = null;
    record.engineKey = null;
    record.sections = null;
    record.turnOpen = false;
    record.pendingToolCalls = [];
  }

  function modelMatches(record) {
    if (!state.profile || !record.model) return false;
    return matchesModelPatterns(record.model.providerID, record.model.id, config.models);
  }

  function syncEngine(record) {
    const matched = modelMatches(record);
    record.modelMatched = matched;
    if (!matched || record.role === 'off' || !state.profile) {
      clearEngine(record);
      return null;
    }
    const engineKey = [
      record.role,
      state.profileRevision,
      record.specRevision,
      record.spec?.path ?? '',
      record.cwd,
      config.shadow ? 'shadow' : 'live',
    ].join('|');
    if (record.engine && record.engineKey === engineKey) return record.engine;

    record.engine = createModulatorSession({
      cwd: record.cwd,
      scratchDir: join(config.dataDir, 'scratch', safeSessionFileName(record.id)),
      role: record.role,
      profile: state.profile,
      spec: record.spec,
      difficulty: record.spec?.difficulty ?? null,
      shadowMode: config.shadow,
    });
    record.engineKey = engineKey;
    record.sections = null;
    record.turnOpen = false;
    record.pendingToolCalls = [];
    return record.engine;
  }

  async function loadSpecIntoRecord(record, rawPath, { allowClear = true } = {}) {
    const normalized = normalizePathArg(rawPath);
    if (!normalized) {
      if (!allowClear) return null;
      record.spec = null;
      record.specPath = null;
      record.specError = null;
      record.specRevision += 1;
      clearEngine(record);
      return null;
    }
    try {
      const loaded = await readSpecFile(normalized, record.cwd);
      record.spec = loaded.spec;
      record.specPath = loaded.path;
      record.specError = null;
      record.specRevision += 1;
      clearEngine(record);
      return loaded.spec;
    } catch (error) {
      record.spec = null;
      record.specPath = null;
      record.specError = error instanceof Error ? error.message : String(error);
      record.specRevision += 1;
      clearEngine(record);
      throw error;
    }
  }

  function describeProfile() {
    if (state.profile) {
      const shortSha = state.profileSha ? state.profileSha.slice(0, 12) : 'unknown';
      const cacheTag = state.profileFromCache ? ', cached' : '';
      return `${state.profile.profile_id} v${state.profile.version ?? '?'} (sha256:${shortSha}…${cacheTag})`;
    }
    if (state.profileError) return `error (${state.profileError})`;
    return `not loaded (${state.profileSource})`;
  }

  function describeSpec(record) {
    if (record.spec) {
      const title = record.spec.title || 'untitled';
      return `${record.spec.path ?? '(inline)'} (${title}, ${record.spec.requirementCount} reqs, ${record.spec.difficulty})`;
    }
    return record.specError ? `error (${record.specError})` : 'none';
  }

  function statusReport(record) {
    const engine = syncEngine(record);
    const modelLabel = record.model
      ? `${record.model.providerID}/${record.model.id}`
      : '(unknown — no request yet)';
    const matchLabel = record.model
      ? record.modelMatched
        ? ' [deepseek match]'
        : ' [not matched]'
      : '';
    const lines = [
      'pi-modulator status',
      `mode: ${config.mode}${config.shadow ? ' (shadow)' : ''}${config.shadow ? ' — tracking wouldHaveFired only' : ''}`,
      `role: ${record.role}`,
      `model: ${modelLabel}${matchLabel}`,
      `profile: ${describeProfile()}`,
      ...(state.profileSha ? [`profile_sha256: ${state.profileSha}`] : []),
      `spec: ${describeSpec(record)}`,
      `models: ${config.models.join(', ')}`,
    ];
    const summary = engine?.summary?.();
    if (summary) {
      lines.push(
        `turns: ${summary.turn} (single-call turns: ${summary.singleCallTurns}/${summary.totalTurns})`,
        `acted: ${JSON.stringify(summary.acted)}`,
        `wouldHaveFired: ${JSON.stringify(summary.wouldHaveFired)}`,
      );
      if (Array.isArray(summary.artifacts) && summary.artifacts.length > 0) {
        lines.push(`artifacts: ${summary.artifacts.join(', ')}`);
      }
    }
    return lines.join('\n');
  }

  // --- Hook handlers -----------------------------------------------------------------

  async function handleContext(event) {
    const sessionID = event?.sessionID;
    if (!sessionID) return;
    const record = getRecord(sessionID);
    if (event.model && typeof event.model === 'object') {
      record.model = {
        providerID: String(event.model.providerID ?? ''),
        id: String(event.model.id ?? ''),
      };
      record.modelKnown = true;
      record.modelLookupAttempted = true;
    }
    if (typeof event.agent === 'string') record.agent = event.agent;

    const engine = syncEngine(record);
    if (!engine) return;

    if (record.turnOpen) {
      engine.endTurn(record.pendingToolCalls);
      record.pendingToolCalls = [];
    }
    engine.startTurn();
    record.turnOpen = true;

    if (!record.sections) record.sections = engine.systemSections() ?? {};
    if (Array.isArray(event.system) && record.sections && typeof record.sections === 'object') {
      for (const [sectionId, text] of Object.entries(record.sections)) {
        if (typeof text !== 'string' || !text) continue;
        event.system.push({
          type: 'text',
          text,
          metadata: { source: 'opencode-pi-modulator', section: sectionId },
        });
      }
    }

    const factSheet = engine.turn1Message();
    if (factSheet) injectFactSheet(event.messages, factSheet);
  }

  async function handleToolBefore(event) {
    const name = String(event?.tool ?? '');
    if (!name) return null;
    if (isModulatorTool(name) || isCodeModeWrapper(name)) return null;

    const record = await getRecordWithModel(event.sessionID);

    if (name === 'skill') {
      const skillId = String(event?.input?.id ?? '');
      if (config.mode === 'full' && BUILD_SKILLS.has(skillId)) {
        record.role = skillId === 'modulator-build' ? 'build' : 'review';
        clearEngine(record);
        syncEngine(record);
      }
      return null;
    }

    const engine = syncEngine(record);
    if (!engine) return null;

    const toolName = canonicalToolName(name);
    const canonicalInput = canonicalizeToolInput(name, event.input);
    const result = engine.toolCall(toolName, canonicalInput);

    if (name === 'edit' && result?.input) {
      applyCanonicalEditMutations(event.input, result.input);
    } else if (result?.input && result.input !== event.input && name !== 'read') {
      event.input = result.input;
    }

    record.pendingToolCalls.push({ name: toolName, input: result?.input ?? canonicalInput });

    if (result?.block) {
      return typeof result.block === 'string'
        ? result.block
        : result.block.reason || 'Blocked by pi-modulator guard';
    }
    return null;
  }

  async function handleToolAfter(event) {
    const name = String(event?.tool ?? '');
    if (!name) return;
    if (isModulatorTool(name) || isCodeModeWrapper(name) || name === 'skill') return;

    const record = await getRecordWithModel(event.sessionID);
    const engine = syncEngine(record);
    if (!engine) return;

    const toolName = canonicalToolName(name);
    const canonicalInput = canonicalizeToolInput(name, event.input);
    const isError = event?.status === 'error';
    const text = isError
      ? String(event?.error?.message ?? '')
      : extractResultText(event?.result?.content);

    const result = engine.toolResult({ toolName, input: canonicalInput, content: text, isError });
    const notes = Array.isArray(result?.notes) ? result.notes : [];
    if (notes.length === 0) return;

    if (event.status === 'completed') {
      event.result = appendNotesToResult(event.result, notes);
    } else if (event.status === 'error') {
      event.error = errorWithNotes(event.error, notes);
    }
  }

  async function handleIdle(event) {
    const sessionID = event?.sessionID;
    if (!sessionID) return;
    const record = state.sessions.get(String(sessionID));
    if (!record?.engine) return;
    if (record.role !== 'build' && record.role !== 'review') return;
    const result = record.engine.beforeSettle();
    if (!result?.nudge) return;
    await ctx.session.synthetic({
      sessionID: record.id,
      text: result.nudge,
      delivery: 'steer',
    });
  }

  async function getRecordWithModel(sessionID) {
    const record = getRecord(sessionID);
    await ensureModelForRecord(record);
    return record;
  }

  // --- Commands ----------------------------------------------------------------------

  async function startWorkflow({ input, record, role, skillId, argsText }) {
    if (config.mode !== 'full') {
      throw new Error('pi-modulator full mode is disabled (mode: ambient). Only automatic guards are active.');
    }
    const skill = skills.get(skillId);
    if (!skill) throw new Error(`Modulator skill is not available: ${skillId}`);

    const specCandidate = specPathFromArgs(argsText);
    if (specCandidate) {
      try {
        await loadSpecIntoRecord(record, specCandidate);
      } catch (error) {
        throw new Error(`modulator: failed to load spec '${specCandidate}': ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    record.role = role;
    clearEngine(record);
    await ensureModelForRecord(record);
    syncEngine(record);

    const effectiveArgs = String(argsText ?? '').trim() || record.spec?.path || '';
    const text = wrapSkillPrompt({ name: skillId, content: skill.body, args: effectiveArgs });
    await ctx.session.prompt({
      ...(input.prompt ?? {}),
      sessionID: input.sessionID,
      text,
      delivery: input.delivery,
    });
  }

  async function handleControlCommand(input) {
    const sessionID = input?.sessionID;
    if (!sessionID) throw new Error('Missing session ID.');
    const record = await getRecordWithModel(sessionID);
    const args = splitArgs(input?.prompt?.text ?? '');
    const verb = (args.shift() ?? 'status').toLowerCase();

    if (verb === 'status') {
      // OpenCode plugin commands return void; throwing surfaces the report as a command notice.
      throw new Error(statusReport(record));
    }

    if (verb === 'off') {
      record.role = 'off';
      clearEngine(record);
      return;
    }

    if (verb === 'ambient') {
      record.role = 'ambient';
      clearEngine(record);
      return;
    }

    if (verb === 'spec') {
      const rawPath = args.join(' ').trim();
      if (!rawPath) {
        await loadSpecIntoRecord(record, '', { allowClear: true });
        return;
      }
      try {
        await loadSpecIntoRecord(record, rawPath);
      } catch (error) {
        throw new Error(`modulator: failed to load spec '${rawPath}': ${error instanceof Error ? error.message : String(error)}`);
      }
      return;
    }

    if (verb === 'load') {
      const source = args[0];
      const expectedSha = args[1] ?? null;
      if (!source) {
        throw new Error('Usage: /modulator load <profile-id|path|https-url> [sha256]');
      }
      try {
        await loadProfileFromSource(source, expectedSha, { directory: record.cwd });
      } catch (error) {
        throw new Error(`modulator: failed to load profile '${source}': ${error instanceof Error ? error.message : String(error)}`);
      }
      return;
    }

    if (verb === 'build' || verb === 'review') {
      await startWorkflow({
        input,
        record,
        role: verb,
        skillId: verb === 'build' ? 'modulator-build' : 'modulator-review',
        argsText: args.join(' ').trim(),
      });
      return;
    }

    throw new Error('Usage: /modulator [status|load <id|path|url> [sha256]|spec <path>|build [spec]|review [spec]|ambient|off]');
  }

  async function handleSkillCommand(skillId, input) {
    const sessionID = input?.sessionID;
    if (!sessionID) throw new Error('Missing session ID.');
    const skill = skills.get(skillId);
    if (!skill) throw new Error(`Modulator skill is not available: ${skillId}`);
    const argsText = String(input?.prompt?.text ?? '').trim();

    if (skillId === 'modulator-build' || skillId === 'modulator-review') {
      const role = skillId === 'modulator-build' ? 'build' : 'review';
      const record = await getRecordWithModel(sessionID);
      await startWorkflow({ input, record, role, skillId, argsText });
      return;
    }

    // modulator-spec: no role switch, no contract tools required.
    const text = wrapSkillPrompt({ name: skillId, content: skill.body, args: argsText });
    await ctx.session.prompt({
      ...(input.prompt ?? {}),
      sessionID,
      text,
      delivery: input.delivery,
    });
  }

  // --- Contract tool handlers --------------------------------------------------------

  async function resolveContractEngine(sessionID, allowedRoles) {
    if (config.mode !== 'full') {
      throw new Error('pi-modulator task-contract tools are disabled (mode: ambient).');
    }
    const record = await getRecordWithModel(sessionID);
    if (!allowedRoles.includes(record.role)) {
      if (record.role === 'off') {
        throw new Error('Modulator session is inactive (role is off).');
      }
      const hint = allowedRoles.includes('build') && allowedRoles.includes('review')
        ? 'Use /modulator-build or /modulator-review first.'
        : `Use /modulator-${allowedRoles[0]} first.`;
      throw new Error(`Modulator task-contract tool is unavailable in '${record.role}' role. ${hint}`);
    }
    const engine = syncEngine(record);
    if (!engine) {
      if (!state.profile) {
        throw new Error(`Modulator profile is not loaded${state.profileError ? `: ${state.profileError}` : ''}.`);
      }
      const model = record.model ? `${record.model.providerID}/${record.model.id}` : 'unknown';
      throw new Error(`pi-modulator only applies to matching models (${config.models.join(', ')}). Current model: ${model}.`);
    }
    return { record, engine };
  }

  async function executeArtifact(input, toolContext) {
    const { engine } = await resolveContractEngine(toolContext?.sessionID, ['build', 'review']);
    const result = engine.recordArtifact({ kind: input?.kind, payload: input?.payload });
    if (!result.ok) {
      throw new Error(result.summary || 'Artifact rejected.');
    }
    return {
      content: result.summary || `Recorded ${input.kind} artifact at ${result.path}`,
      metadata: { ok: true, kind: input.kind, path: result.path, modulator: result.events ?? [] },
    };
  }

  async function executeCompleteBuild(input, toolContext) {
    const { engine } = await resolveContractEngine(toolContext?.sessionID, ['build']);
    const result = engine.evaluateBuildCompletion({
      summary: input?.summary ?? '',
      tests_run: Array.isArray(input?.tests_run) ? input.tests_run : [],
      notes: input?.notes,
    });
    if (!result.ok) {
      throw new Error(result.refusal || 'Build completion refused. Address the reported gap, re-verify, and call modulator_complete_build again.');
    }
    return {
      content: 'Build completion accepted.',
      metadata: {
        ok: true,
        summary: input?.summary ?? '',
        tests_run: Array.isArray(input?.tests_run) ? input.tests_run : [],
        notes: input?.notes,
        modulator: result.events ?? [],
      },
    };
  }

  async function executeCompleteReview(input, toolContext) {
    const { engine } = await resolveContractEngine(toolContext?.sessionID, ['review']);
    const findings = Array.isArray(input?.findings) ? input.findings : [];
    const limitations = Array.isArray(input?.limitations) ? input.limitations : [];
    const verdict = input?.verdict;
    const result = engine.evaluateReviewCompletion({
      verdict,
      findings,
      limitations,
      summary: input?.summary,
    });
    if (!result.ok) {
      throw new Error(result.refusal || 'Review completion refused. Address the audit gap and call modulator_complete_review again.');
    }
    return {
      content: `Review completion accepted (verdict: ${verdict}, findings: ${findings.length}).`,
      metadata: {
        ok: true,
        verdict,
        findings,
        limitations,
        summary: input?.summary ?? '',
        modulator: result.events ?? [],
      },
    };
  }

  // --- Registration ------------------------------------------------------------------

  async function registerHook(domain, name, callback, label, options) {
    try {
      const hookDomain = ctx?.[domain];
      if (!hookDomain || typeof hookDomain.hook !== 'function') return;
      const registration = await (options === undefined
        ? hookDomain.hook(name, callback)
        : hookDomain.hook(name, callback, options));
      if (registration && typeof registration.dispose === 'function') registrations.push(registration);
    } catch (error) {
      logError(`failed to register ${label ?? `${domain}.${name}`} hook`, error);
    }
  }

  // Session request hook: system sections, turn tracking and frozen env fact sheet.
  await registerHook('session', 'context', async (event) => {
    try {
      await handleContext(event);
    } catch (error) {
      logError('context hook failed', error);
    }
  }, 'session.context');

  // Settle-boundary nudge for build/review roles (runs before the session goes idle).
  await registerHook('session', 'experimental.idle', async (event) => {
    try {
      await handleIdle(event);
    } catch (error) {
      logError('experimental.idle hook failed', error);
    }
  }, 'session.experimental.idle');

  // Tool hooks. execute.before may intentionally reject to block a call; everything else is contained.
  if (ctx?.tool && typeof ctx.tool.hook === 'function') {
    try {
      const registration = await ctx.tool.hook('execute.before', async (event) => {
        let blockReason = null;
        try {
          blockReason = await handleToolBefore(event);
        } catch (error) {
          logError('tool execute.before hook failed', error);
          return;
        }
        if (blockReason) throw new Error(blockReason);
      });
      if (registration && typeof registration.dispose === 'function') registrations.push(registration);
    } catch (error) {
      logError('failed to register tool execute.before hook', error);
    }

    try {
      const registration = await ctx.tool.hook('execute.after', async (event) => {
        try {
          await handleToolAfter(event);
        } catch (error) {
          logError('tool execute.after hook failed', error);
        }
      });
      if (registration && typeof registration.dispose === 'function') registrations.push(registration);
    } catch (error) {
      logError('failed to register tool execute.after hook', error);
    }
  }

  // Commands: /modulator always; skill commands only in full mode.
  if (ctx?.command && typeof ctx.command.transform === 'function') {
    try {
      await ctx.command.transform((editor) => {
        const definitions = [
          {
            name: 'modulator',
            description:
              'Inspect or control pi-modulator: /modulator [status|load <id|path|url> [sha256]|spec <path>|build [spec]|review [spec]|ambient|off]',
            execute: async (input) => {
              await handleControlCommand(input);
            },
          },
        ];
        if (config.mode === 'full') {
          definitions.push(
            {
              name: 'modulator-spec',
              description: 'Author a modulator spec.md from a goal: /modulator-spec <goal> [--out path]',
              execute: async (input) => {
                await handleSkillCommand('modulator-spec', input);
              },
            },
            {
              name: 'modulator-build',
              description: 'Implement a spec or task with pi-modulator build gates: /modulator-build [spec.md]',
              execute: async (input) => {
                await handleSkillCommand('modulator-build', input);
              },
            },
            {
              name: 'modulator-review',
              description: 'Audit changes against a spec with pi-modulator review gates: /modulator-review [spec.md] [git-range]',
              execute: async (input) => {
                await handleSkillCommand('modulator-review', input);
              },
            },
          );
        }
        for (const definition of definitions) {
          try {
            editor.add(definition);
          } catch (error) {
            logError(`command registration rejected for ${definition.name}`, error);
          }
        }
      });
    } catch (error) {
      logError('failed to register modulator commands', error);
    }
  }

  // Native skills (explicit-only: autoinvoke: false keeps them out of the auto-loaded catalog).
  if (config.mode === 'full' && ctx?.skill && typeof ctx.skill.transform === 'function') {
    try {
      await ctx.skill.transform((editor) => {
        for (const skill of skills.values()) {
          try {
            editor.add({
              id: skill.id,
              name: skill.name,
              description: skill.description,
              autoinvoke: false,
              path: skill.path,
              content: skill.body,
            });
          } catch (error) {
            logError(`skill registration rejected for ${skill.id}`, error);
          }
        }
      });
    } catch (error) {
      logError('failed to register modulator skills', error);
    }
  }

  // Contract tools: only meaningful in full mode; executors validate role/model/profile.
  if (config.mode === 'full' && ctx?.tool && typeof ctx.tool.transform === 'function') {
    try {
      await ctx.tool.transform((editor) => {
        const tools = [
          {
            name: 'modulator_artifact',
            description:
              "Record a structured build or review artifact (Requirements-to-Test Matrix, plan, or certification) outside the repository checkout. Use kind='matrix' before editing production files on medium/hard specs.",
            input: ARTIFACT_SCHEMA,
            execute: executeArtifact,
          },
          {
            name: 'modulator_complete_build',
            description:
              'Submit a Done-Done build completion summary and executed verification commands. Evaluates build completion gates and returns a refusal if a gap remains.',
            input: COMPLETE_BUILD_SCHEMA,
            execute: executeCompleteBuild,
          },
          {
            name: 'modulator_complete_review',
            description:
              "Submit structured review findings, limitations, and final verdict ('pass' or 'needs-fix'). Evaluates review verdict gates and returns a refusal if a gap remains.",
            input: COMPLETE_REVIEW_SCHEMA,
            execute: executeCompleteReview,
          },
        ];
        for (const tool of tools) {
          try {
            editor.add(tool);
          } catch (error) {
            logError(`tool registration rejected for ${tool.name}`, error);
          }
        }
      });
    } catch (error) {
      logError('failed to register modulator tools', error);
    }
  }

  return async () => {
    state.sessions.clear();
    for (const registration of registrations.splice(0)) {
      try {
        await registration.dispose();
      } catch {
        // Ignore disposal errors during plugin unload.
      }
    }
  };
}
