import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createModulatorRuntime } from '../src/adapter.js';

export const DEEPSEEK_MODEL = Object.freeze({ providerID: 'opencode-go', id: 'deepseek-v4.1-flash' });
export const ANTHROPIC_MODEL = Object.freeze({ providerID: 'anthropic', id: 'claude-sonnet-4-5' });

export function makeTempDir(prefix = 'oc-mod-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

export function removeDir(dir) {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // best-effort cleanup
  }
}

function createFakeCtx({ directory, options, sessionModel, sessionDirectory }) {
  const sessionHooks = new Map();
  const toolHooks = new Map();
  const tools = new Map();
  const commands = new Map();
  const skills = new Map();
  const prompts = [];
  const synthetics = [];
  const sessionGetCalls = [];
  const disposals = [];

  const makeRegistration = (label) => ({
    dispose: async () => {
      disposals.push(label);
    },
  });

  const ctx = {
    options,
    location: { directory, project: { directory, canonical: directory } },
    app: { version: '2.6.7' },
    session: {
      hook: async (name, callback) => {
        sessionHooks.set(name, callback);
        return makeRegistration(`session.${name}`);
      },
      prompt: async (input) => {
        prompts.push(input);
        return {};
      },
      synthetic: async (input) => {
        synthetics.push(input);
        return {};
      },
      get: async (input) => {
        sessionGetCalls.push(input);
        return {
          id: input.sessionID,
          model: sessionModel ?? DEEPSEEK_MODEL,
          location: { directory: sessionDirectory ?? directory },
        };
      },
    },
    tool: {
      hook: async (name, callback) => {
        toolHooks.set(name, callback);
        return makeRegistration(`tool.${name}`);
      },
      transform: async (callback) => {
        const editor = {
          add: (tool) => {
            if (tools.has(tool.name)) throw new Error(`duplicate tool ${tool.name}`);
            tools.set(tool.name, tool);
          },
        };
        callback(editor);
        return makeRegistration('tool.transform');
      },
    },
    command: {
      transform: async (callback) => {
        const editor = {
          add: (command) => {
            if (commands.has(command.name)) throw new Error(`duplicate command ${command.name}`);
            commands.set(command.name, command);
          },
        };
        callback(editor);
        return makeRegistration('command.transform');
      },
    },
    skill: {
      transform: async (callback) => {
        const editor = {
          add: (skill) => {
            if (skills.has(skill.id)) throw new Error(`duplicate skill ${skill.id}`);
            skills.set(skill.id, skill);
          },
        };
        callback(editor);
        return makeRegistration('skill.transform');
      },
    },
  };

  return { ctx, sessionHooks, toolHooks, tools, commands, skills, prompts, synthetics, sessionGetCalls, disposals };
}

export async function makeHarness({
  options = {},
  env = {},
  sessionModel = null,
  sessionDirectory = null,
  role = null,
  prepare = null,
} = {}) {
  const root = makeTempDir();
  const directory = join(root, 'repo');
  const dataDir = join(root, 'data');
  const cacheDir = join(root, 'cache');
  mkdirSync(directory, { recursive: true });
  if (typeof prepare === 'function') prepare(directory);

  const finalOptions = {
    dataDir,
    cacheDir,
    ...(role ? { role } : {}),
    ...options,
  };
  const fake = createFakeCtx({ directory, options: finalOptions, sessionModel, sessionDirectory });
  const logs = [];
  const logger = {
    log: (...args) => logs.push(args.map(String).join(' ')),
    error: (...args) => logs.push(
      `ERROR ${args.map((value) => (value instanceof Error ? value.stack || value.message : String(value))).join(' ')}`,
    ),
  };

  const cleanup = await createModulatorRuntime(fake.ctx, { env, logger });
  return {
    ...fake,
    root,
    directory,
    dataDir,
    cacheDir,
    logs,
    cleanup: async () => {
      try {
        if (typeof cleanup === 'function') await cleanup();
      } finally {
        removeDir(root);
      }
    },
  };
}

export function writeRepoFile(directory, relativePath, content) {
  const absolute = join(directory, relativePath);
  mkdirSync(join(absolute, '..'), { recursive: true });
  writeFileSync(absolute, content, 'utf8');
  return absolute;
}

export function makeContextEvent(sessionID, {
  model = DEEPSEEK_MODEL,
  agent = 'build',
  messages = [{ role: 'user', content: [{ type: 'text', text: 'Implement the feature.' }] }],
  system = [{ type: 'text', text: 'base system' }],
} = {}) {
  return {
    sessionID,
    agent,
    model: model ? { ...model } : undefined,
    system,
    messages,
    options: {},
    tools: {},
  };
}

export async function emitContext(harness, sessionID, opts = {}) {
  const event = makeContextEvent(sessionID, opts);
  const hook = harness.sessionHooks.get('context');
  if (!hook) throw new Error('context hook is not registered');
  await hook(event);
  return event;
}

export async function emitToolBefore(harness, sessionID, tool, input, extra = {}) {
  const hook = harness.toolHooks.get('execute.before');
  if (!hook) throw new Error('execute.before hook is not registered');
  const event = {
    tool,
    sessionID,
    agent: 'build',
    messageID: 'm1',
    id: `call_${Math.random().toString(36).slice(2)}`,
    codemode: false,
    input,
    ...extra,
  };
  await hook(event);
  return event;
}

export async function emitToolAfter(harness, sessionID, tool, input, {
  status = 'completed',
  result = { content: 'ok' },
  error = null,
  extra = {},
} = {}) {
  const hook = harness.toolHooks.get('execute.after');
  if (!hook) throw new Error('execute.after hook is not registered');
  const event = {
    tool,
    sessionID,
    agent: 'build',
    messageID: 'm1',
    id: `call_${Math.random().toString(36).slice(2)}`,
    codemode: false,
    input,
    status,
    ...(status === 'completed' ? { result } : { error }),
    ...extra,
  };
  await hook(event);
  return event;
}

export async function emitIdle(harness, sessionID, background = []) {
  const hook = harness.sessionHooks.get('experimental.idle');
  if (!hook) throw new Error('experimental.idle hook is not registered');
  await hook({ sessionID, background });
}

export async function runCommand(harness, name, sessionID, text = '') {
  const command = harness.commands.get(name);
  if (!command) throw new Error(`command not registered: ${name}`);
  await command.execute({
    sessionID,
    prompt: { text, files: [] },
    delivery: 'steer',
  });
}

export async function callTool(harness, name, sessionID, input) {
  const tool = harness.tools.get(name);
  if (!tool) throw new Error(`tool not registered: ${name}`);
  return tool.execute(input, { sessionID, agent: 'build', messageID: 'm1', id: 'call_1' });
}

export function makeComplexSpecMarkdown(title = 'TTL Cache Engine') {
  const overview = 'This feature introduces a deterministic TTL cache with explicit capacity limits and predictable eviction. '.repeat(28);
  const clausePadding = 'The implementation must preserve boundary behavior, error atomicity, and regression safety under concurrent and repeated access. '.repeat(3);
  const requirements = Array.from({ length: 6 }, (_, index) => [
    `### REQ-${index + 1}: Cache behaviour ${index + 1}`,
    `- Observable clause ${index + 1} that can be verified deterministically.`,
    `- ${clausePadding}`,
    '',
  ].join('\n')).join('\n');
  return [
    `# ${title}`,
    '',
    '## Overview & Scope',
    overview,
    '',
    '### Target files',
    '- `src/cache.mjs` — cache implementation',
    '- `test/cache.test.mjs` — behavioral tests',
    '',
    '### Out of scope',
    '- unrelated modules',
    '',
    '### Brownfield invariants',
    '- existing public exports remain intact',
    '',
    '## Shared Contracts',
    '- Exported symbols & signatures: `createCache(options)` returns `{ get, set }`.',
    '- Error / refusal matrix: invalid TTL throws `RangeError`.',
    '',
    '## Requirements',
    requirements,
    '## Acceptance & Verification',
    '',
    '### Verification commands',
    '```sh',
    'node --test test/cache.test.mjs',
    '```',
    '',
    '### Failure hypotheses to reject',
    '- **REQ-1:** entries never expire',
    '',
    '### Regression suites to preserve',
    '- existing cache tests',
    '',
  ].join('\n');
}

export const VALID_MATRIX_PAYLOAD = JSON.stringify({
  requirements: [
    {
      id: 'REQ-1',
      clause: 'Store entries with explicit TTL expiry',
      edge_or_fault_cases: ['ttl <= 0 rejects'],
      planned_test_file: 'test/cache.test.mjs',
      verification_command: 'node --test test/cache.test.mjs',
    },
    {
      id: 'REQ-2',
      clause: 'Evict expired entries before returning',
      edge_or_fault_cases: ['exact boundary expiry'],
      planned_test_file: 'test/cache.test.mjs',
      verification_command: 'node --test test/cache.test.mjs',
    },
    {
      id: 'REQ-3',
      clause: 'Enforce maxEntries LRU eviction cap',
      edge_or_fault_cases: ['exact N vs N+1 eviction'],
      planned_test_file: 'test/cache.test.mjs',
      verification_command: 'node --test test/cache.test.mjs',
    },
  ],
});

export const VALID_CERTIFICATION_PAYLOAD = JSON.stringify({
  verified_requirements: [
    { req_id: 'REQ-1', status: 'verified', last_run_command: 'node --test test/cache.test.mjs', last_run_passed: true },
    { req_id: 'REQ-2', status: 'verified', last_run_command: 'node --test test/cache.test.mjs', last_run_passed: true },
    { req_id: 'REQ-3', status: 'verified', last_run_command: 'node --test test/cache.test.mjs', last_run_passed: true },
  ],
  self_review: {
    baseline_tests_intact: true,
    no_untested_clauses: true,
    boundary_and_fault_paths_checked: true,
  },
});

export function readProfileSha(relative = 'deepseek-official-v2.profile.json') {
  return readFileSync(new URL(`../profiles/${relative}`, import.meta.url), 'utf8');
}
