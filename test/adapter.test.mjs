import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import plugin from '../src/plugin.js';
import {
  ANTHROPIC_MODEL,
  DEEPSEEK_MODEL,
  VALID_CERTIFICATION_PAYLOAD,
  VALID_MATRIX_PAYLOAD,
  callTool,
  emitContext,
  emitIdle,
  emitToolAfter,
  emitToolBefore,
  makeComplexSpecMarkdown,
  makeHarness,
  runCommand,
  writeRepoFile,
} from './helpers.mjs';

function fileText(event) {
  const content = event?.result?.content ?? event?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .filter((part) => part && part.type === 'text' && typeof part.text === 'string')
      .map((part) => part.text)
      .join('\n');
  }
  return '';
}

test('plugin entry exports id and setup', () => {
  assert.equal(plugin.id, 'opencode-pi-modulator');
  assert.equal(typeof plugin.setup, 'function');
});

test('full mode registers hooks, contract tools, commands and native skills', async () => {
  const h = await makeHarness();
  try {
    assert.deepEqual([...h.sessionHooks.keys()].sort(), ['context', 'experimental.idle']);
    assert.deepEqual([...h.toolHooks.keys()].sort(), ['execute.after', 'execute.before']);
    assert.deepEqual([...h.tools.keys()].sort(), [
      'modulator_artifact',
      'modulator_complete_build',
      'modulator_complete_review',
    ]);
    assert.deepEqual([...h.commands.keys()].sort(), [
      'modulator',
      'modulator-build',
      'modulator-review',
      'modulator-spec',
    ]);
    assert.deepEqual([...h.skills.keys()].sort(), [
      'modulator-build',
      'modulator-review',
      'modulator-spec',
    ]);
    for (const skill of h.skills.values()) {
      assert.equal(skill.autoinvoke, false);
      assert.ok(existsSync(skill.path), `skill path should exist: ${skill.path}`);
      assert.ok(!skill.content.startsWith('---'), 'frontmatter should be stripped from skill content');
      assert.ok(skill.content.length > 100);
    }
    assert.ok(h.logs.some((line) => line.includes('enabled mode=full')));
    const cleanupResult = await h.cleanup();
    assert.equal(cleanupResult, undefined);
    assert.ok(h.disposals.length > 0, 'cleanup should dispose registrations');
  } finally {
    // cleanup already ran in the happy path; remove temp dir defensively.
    try { await h.cleanup(); } catch { /* ignore */ }
  }
});

test('global kill switches register nothing', async () => {
  for (const variant of [
    { name: 'enabled:false', options: { enabled: false }, env: {} },
    { name: 'MODULATOR_OFF', options: {}, env: { MODULATOR_OFF: '1' } },
    { name: 'PI_MODULATOR_OFF', options: {}, env: { PI_MODULATOR_OFF: 'true' } },
    { name: 'mode off', options: { mode: 'off' }, env: {} },
    { name: 'profile off', options: { profile: 'off' }, env: {} },
  ]) {
    const h = await makeHarness({ options: variant.options, env: variant.env });
    try {
      assert.equal(h.sessionHooks.size, 0, `${variant.name}: no session hooks`);
      assert.equal(h.toolHooks.size, 0, `${variant.name}: no tool hooks`);
      assert.equal(h.tools.size, 0, `${variant.name}: no tools`);
      assert.equal(h.commands.size, 0, `${variant.name}: no commands`);
      assert.equal(h.skills.size, 0, `${variant.name}: no skills`);
    } finally {
      await h.cleanup();
    }
  }
});

test('ambient mode keeps automatic guards but removes contract tools, skills and build/review commands', async () => {
  const h = await makeHarness({ options: { mode: 'ambient', role: 'build' } });
  try {
    assert.deepEqual([...h.sessionHooks.keys()].sort(), ['context', 'experimental.idle']);
    assert.deepEqual([...h.toolHooks.keys()].sort(), ['execute.after', 'execute.before']);
    assert.equal(h.tools.size, 0);
    assert.equal(h.skills.size, 0);
    assert.deepEqual([...h.commands.keys()], ['modulator']);

    const event = await emitContext(h, 's1');
    assert.equal(event.messages[0].content.length, 2, 'ambient fact sheet should still be injected');
    assert.ok(event.messages[0].content[1].text.startsWith('[env-fact-sheet]'));

    await assert.rejects(
      () => runCommand(h, 'modulator', 's1', 'build spec.md'),
      /full mode is disabled/,
    );
    assert.equal(h.prompts.length, 0);

    // Shell patch guard still fires in ambient mode.
    await emitToolBefore(h, 's1', 'shell', { command: "cat > src/a.js <<'EOF'\nexport const a = 1;\nEOF" });
    const after = await emitToolAfter(h, 's1', 'shell', { command: "cat > src/a.js <<'EOF'\nexport const a = 1;\nEOF" });
    assert.match(fileText(after), /\[edit-tool notice\]/);
  } finally {
    await h.cleanup();
  }
});

test('context injection: every DeepSeek route gets the frozen env fact sheet; other models get nothing', async () => {
  const h = await makeHarness({ prepare: (dir) => writeRepoFile(dir, 'src/a.js', 'export const a = 1;\n') });
  try {
    const event = await emitContext(h, 's1');
    assert.equal(event.messages.length, 1);
    assert.equal(event.messages[0].content.length, 2);
    assert.ok(event.messages[0].content[1].text.includes('[env-fact-sheet]'));
    assert.ok(event.messages[0].content[1].text.includes('host:'));
    assert.equal(event.system.length, 1, 'ambient role has no turn-0 system sections');

    // Same outgoing message object processed again is marker-idempotent.
    await h.sessionHooks.get('context')(event);
    assert.equal(event.messages[0].content.length, 2);

    // Fresh request copy gets the same frozen fact sheet again.
    const second = await emitContext(h, 's1');
    assert.equal(second.messages[0].content.length, 2);
    assert.equal(second.messages[0].content[1].text, event.messages[0].content[1].text);

    // Route through provider "deepseek" (model has no deepseek substring) also matches.
    const providerMatch = await emitContext(h, 's1-deepseek-provider', {
      model: { providerID: 'deepseek', id: 'chat' },
    });
    assert.equal(providerMatch.messages[0].content.length, 2);

    // Non-DeepSeek models receive no fact sheet and no system section.
    const other = await emitContext(h, 's2', { model: ANTHROPIC_MODEL });
    assert.equal(other.messages[0].content.length, 1);
    assert.equal(other.system.length, 1);

    // Switching the same session away and back works without leaking state.
    const away = await emitContext(h, 's1', { model: ANTHROPIC_MODEL });
    assert.equal(away.messages[0].content.length, 1);
    const back = await emitContext(h, 's1', { model: DEEPSEEK_MODEL });
    assert.equal(back.messages[0].content.length, 2);
  } finally {
    await h.cleanup();
  }
});

test('ambient guards translate OpenCode tool names, errors and results into notes', async () => {
  const h = await makeHarness({
    prepare: (dir) => {
      writeRepoFile(dir, 'src/a.js', 'export const a = 1;\nexport const b = 2;\nexport const c = 3;\n');
      writeRepoFile(dir, 'src/keep.js', 'export const keep = true;\n');
    },
  });
  try {
    await emitContext(h, 's1');
    const originalError = Object.assign(new Error('Could not find oldString in src/a.js. It must match exactly, including whitespace and indentation.'), { metadata: { source: 'edit' } });

    // 1. Edit anchor mismatch: OpenCode error message is recognized and the first retry gets the anchor guard.
    const firstError = await emitToolAfter(h, 's1', 'edit', {
      path: 'src/a.js',
      oldString: 'export const b = 999;',
      newString: 'export const b = 4;',
    }, { status: 'error', error: originalError });
    assert.ok(firstError.error.message.includes('Could not find oldString in src/a.js'));
    assert.match(firstError.error.message, /\[edit-anchor\]/);
    assert.match(firstError.error.message, /oldString/);
    assert.deepEqual(firstError.error.metadata, { source: 'edit' });

    // 2. Second consecutive failure includes a numbered excerpt of the current file around the anchor.
    const secondError = await emitToolAfter(h, 's1', 'edit', {
      path: 'src/a.js',
      oldString: 'export const b = 999;',
      newString: 'export const b = 4;',
    }, { status: 'error', error: originalError });
    assert.match(secondError.error.message, /Exact text mismatch in src\/a\.js/);
    assert.match(secondError.error.message, /current file excerpt around line/);
    assert.match(secondError.error.message, /1: export const a = 1;/);

    // New turn so the per-turn nudge budget resets.
    await emitContext(h, 's1');

    // 3. Missing path inventory recognizes OpenCode's "File not found" error text.
    const missing = await emitToolAfter(h, 's1', 'read', { path: 'src/nope.js' }, {
      status: 'error',
      error: { message: 'File not found: src/nope.js' },
    });
    assert.match(missing.error.message, /File not found: src\/nope\.js/);
    assert.match(missing.error.message, /\[path inventory\]/);
    assert.match(missing.error.message, /src\/nope\.js does not exist/);
    assert.match(missing.error.message, /src\/a\.js/);

    // 4. Shell heredoc mutation: OpenCode's "shell" tool maps to the engine's bash guard.
    const shellInput = { command: "cat > src/a.js <<'EOF'\nexport const a = 99;\nEOF" };
    await emitToolBefore(h, 's1', 'shell', shellInput);
    const shellAfter = await emitToolAfter(h, 's1', 'shell', shellInput, { status: 'completed', result: { content: 'wrote file' } });
    assert.match(fileText(shellAfter), /wrote file/);
    assert.match(fileText(shellAfter), /\[edit-tool notice\]/);
    assert.match(fileText(shellAfter), /Switch immediately to edit\/write/);

    // 5. Non-matching model sessions are untouched by the same hook events.
    await emitContext(h, 's2', { model: ANTHROPIC_MODEL });
    const ignored = await emitToolAfter(h, 's2', 'shell', shellInput, { status: 'completed', result: { content: 'plain' } });
    assert.equal(ignored.result.content, 'plain');
  } finally {
    await h.cleanup();
  }
});

test('partial-write recovery fires once for a truncated OpenCode write result', async () => {
  const cutCode = 'export function computeTotal(items) {\n  let sum = 0;\n  for (const item of items) {\n    sum += item.price';
  const h = await makeHarness({
    prepare: (dir) => writeRepoFile(dir, 'src/cut.mjs', cutCode),
  });
  try {
    await emitContext(h, 's1');
    const input = { path: 'src/cut.mjs', content: cutCode };
    const first = await emitToolAfter(h, 's1', 'write', input, {
      status: 'completed',
      result: { content: 'Wrote src/cut.mjs' },
    });
    assert.match(fileText(first), /\[partial-write check\]/);
    assert.match(fileText(first), /oldString/);

    const second = await emitToolAfter(h, 's1', 'write', input, {
      status: 'completed',
      result: { content: 'Wrote src/cut.mjs' },
    });
    assert.equal(fileText(second), 'Wrote src/cut.mjs');
  } finally {
    await h.cleanup();
  }
});

test('serial single-call lookups trigger the batching nudge and glob counts as a lookup', async () => {
  const h = await makeHarness();
  try {
    await emitContext(h, 's1');
    for (let turn = 0; turn < 4; turn += 1) {
      if (turn > 0) await emitContext(h, 's1');
      const tool = turn === 1 ? 'glob' : 'read';
      const input = tool === 'glob' ? { pattern: '**/*.js' } : { path: 'package.json', limit: 20 };
      await emitToolBefore(h, 's1', tool, input);
      const after = await emitToolAfter(h, 's1', tool, input);
      const text = fileText(after);
      if (turn === 3) {
        assert.match(text, /\[batching notice\] 3 serial 1-call lookups in a row/);
      } else {
        assert.doesNotMatch(text, /\[batching notice\]/);
      }
    }
  } finally {
    await h.cleanup();
  }
});

test('build workflow: command loads skill + spec, injects turn-0 contract, gates production edits until matrix', async () => {
  const specMarkdown = makeComplexSpecMarkdown();
  const h = await makeHarness({
    prepare: (dir) => {
      writeRepoFile(dir, '.modulator/specs/cache/spec.md', specMarkdown);
      writeRepoFile(dir, 'src/cache.mjs', 'export class Cache {}\n');
    },
  });
  try {
    await runCommand(h, 'modulator-build', 's1', '.modulator/specs/cache/spec.md');
    assert.equal(h.prompts.length, 1);
    assert.ok(h.prompts[0].text.startsWith('<skill_content name="modulator-build">'));
    assert.match(h.prompts[0].text, /ARGUMENTS: \.modulator\/specs\/cache\/spec\.md/);
    assert.equal(h.prompts[0].delivery, 'steer');

    const ctxEvent = await emitContext(h, 's1');
    assert.equal(ctxEvent.messages[0].content.length, 2, 'build role still gets fact sheet');
    const contract = ctxEvent.system.find((part) => part.metadata?.section === 'modulator_build_contract');
    assert.ok(contract, 'turn-0 build contract section is injected');
    assert.match(contract.text, /modulator_complete_build/);

    const prodEdit = { path: 'src/cache.mjs', oldString: 'Cache', newString: 'TtlCache' };
    await assert.rejects(
      () => emitToolBefore(h, 's1', 'edit', prodEdit),
      /Requirements-to-Test Matrix/,
    );

    // Test-file edits are allowed before the matrix exists.
    await emitToolBefore(h, 's1', 'write', { path: 'test/cache.test.mjs', content: '// test placeholder\n' });

    // Artifact tool records the matrix outside the checkout.
    const recorded = await callTool(h, 'modulator_artifact', 's1', {
      kind: 'matrix',
      payload: VALID_MATRIX_PAYLOAD,
    });
    assert.match(recorded.content, /Recorded valid matrix artifact/);
    assert.equal(recorded.metadata.ok, true);
    assert.ok(recorded.metadata.path.startsWith(h.dataDir));
    assert.equal(existsSync(recorded.metadata.path), true);

    // Production edit now passes the gate.
    await emitToolBefore(h, 's1', 'edit', prodEdit);
  } finally {
    await h.cleanup();
  }
});

test('contract tools: done-done happy path accepts and premature completion is refused once', async () => {
  const specMarkdown = makeComplexSpecMarkdown();
  const h = await makeHarness({
    prepare: (dir) => {
      writeRepoFile(dir, '.modulator/specs/cache/spec.md', specMarkdown);
      writeRepoFile(dir, 'src/cache.mjs', 'export class Cache {}\n');
    },
  });
  try {
    await runCommand(h, 'modulator-build', 's1', '.modulator/specs/cache/spec.md');
    await emitContext(h, 's1');

    await callTool(h, 'modulator_artifact', 's1', { kind: 'matrix', payload: VALID_MATRIX_PAYLOAD });

    const prodContent = 'export const ok = true;\n';
    const prodInput = { path: 'src/cache.mjs', content: prodContent };
    await emitToolBefore(h, 's1', 'write', prodInput);
    await emitToolAfter(h, 's1', 'write', prodInput, { status: 'completed', result: { content: 'Wrote src/cache.mjs' } });

    const testContent = 'export {};\n';
    const testInput = { path: 'test/cache.test.mjs', content: testContent };
    await emitToolBefore(h, 's1', 'write', testInput);
    await emitToolAfter(h, 's1', 'write', testInput, { status: 'completed', result: { content: 'Wrote test/cache.test.mjs' } });

    // Passing test run after the final edit.
    const testCommand = 'node --test test/cache.test.mjs';
    await emitToolBefore(h, 's1', 'shell', { command: testCommand });
    await emitToolAfter(h, 's1', 'shell', { command: testCommand }, {
      status: 'completed',
      result: { content: 'pass 3\nfail 0' },
    });

    // Certification artifact.
    const cert = await callTool(h, 'modulator_artifact', 's1', {
      kind: 'certification',
      payload: VALID_CERTIFICATION_PAYLOAD,
    });
    assert.equal(cert.metadata.ok, true);

    const complete = await callTool(h, 'modulator_complete_build', 's1', {
      summary: 'Implemented TTL cache with tests for REQ-1..REQ-3',
      tests_run: [testCommand],
    });
    assert.equal(complete.content, 'Build completion accepted.');
    assert.equal(complete.metadata.ok, true);

    // After completion the settle nudge is silent.
    await emitIdle(h, 's1');
    assert.equal(h.synthetics.length, 0);

    // Premature completion on a fresh session is refused once, then the shared cap lets a retry pass.
    await runCommand(h, 'modulator-build', 's2', '.modulator/specs/cache/spec.md');
    await emitContext(h, 's2');
    await callTool(h, 'modulator_artifact', 's2', { kind: 'matrix', payload: VALID_MATRIX_PAYLOAD });
    await assert.rejects(
      () => callTool(h, 'modulator_complete_build', 's2', { summary: 'done', tests_run: [] }),
      /Done-Done|done-done|certification/,
    );
    const secondAttempt = await callTool(h, 'modulator_complete_build', 's2', { summary: 'done', tests_run: [] });
    assert.equal(secondAttempt.content, 'Build completion accepted.');

    // Artifact tool is unavailable in ambient and unmatched sessions.
    await assert.rejects(
      () => callTool(h, 'modulator_artifact', 's3', { kind: 'plan', payload: 'notes' }),
      /unavailable in 'ambient' role/,
    );
  } finally {
    await h.cleanup();
  }
});

test('review workflow: skill prompt, verdict acceptance, refusal gate, wrong-role rejection', async () => {
  const h = await makeHarness({
    prepare: (dir) => {
      writeRepoFile(dir, '.modulator/specs/cache/spec.md', makeComplexSpecMarkdown());
    },
  });
  try {
    // Ambient tool rejection.
    await assert.rejects(
      () => callTool(h, 'modulator_complete_review', 's-ambient', { verdict: 'pass', findings: [] }),
      /unavailable in 'ambient' role/,
    );

    await runCommand(h, 'modulator-review', 's1', '.modulator/specs/cache/spec.md');
    assert.ok(h.prompts[0].text.startsWith('<skill_content name="modulator-review">'));
    assert.match(h.prompts[0].text, /ARGUMENTS: \.modulator\/specs\/cache\/spec\.md/);
    const event = await emitContext(h, 's1');
    assert.equal(event.system.length, 1, 'review role has no turn-0 system section in this profile');
    assert.ok(event.messages[0].content[1].text.startsWith('[env-fact-sheet]'));

    // pass with no actionable findings is accepted.
    const accepted = await callTool(h, 'modulator_complete_review', 's1', {
      verdict: 'pass',
      findings: [],
      summary: 'audited files',
    });
    assert.equal(accepted.content, 'Review completion accepted (verdict: pass, findings: 0).');

    // Fresh session: pass while demoting a defect is refused, then accepted under the one-refusal cap.
    await runCommand(h, 'modulator-review', 's2', '');
    await emitContext(h, 's2');
    const demoted = {
      id: 'F1',
      severity: 'LOW',
      category: 'simplification',
      file: 'src/cache.mjs',
      actionable: false,
      title: 'advisory',
      summary: 'advisory-only note',
    };
    await assert.rejects(
      () => callTool(h, 'modulator_complete_review', 's2', { verdict: 'pass', findings: [demoted] }),
      /non-actionable|advisory/i,
    );
    const retry = await callTool(h, 'modulator_complete_review', 's2', { verdict: 'pass', findings: [demoted] });
    assert.match(retry.content, /Review completion accepted \(verdict: pass, findings: 1\)/);

    // Wrong-role rejection in build mode.
    await runCommand(h, 'modulator-build', 's3', '');
    await assert.rejects(
      () => callTool(h, 'modulator_complete_review', 's3', { verdict: 'pass', findings: [] }),
      /unavailable in 'build' role/,
    );
  } finally {
    await h.cleanup();
  }
});

test('settle nudge runs once at idle in build/review roles only', async () => {
  const h = await makeHarness({
    prepare: (dir) => writeRepoFile(dir, '.modulator/specs/cache/spec.md', makeComplexSpecMarkdown()),
  });
  try {
    // Ambient session: no settle nudge.
    await emitContext(h, 'ambient-1');
    await emitIdle(h, 'ambient-1');
    assert.equal(h.synthetics.length, 0);

    // Build session: one nudge mentioning modulator_complete_build.
    await runCommand(h, 'modulator-build', 'build-1', '.modulator/specs/cache/spec.md');
    await emitContext(h, 'build-1');
    await emitIdle(h, 'build-1');
    assert.equal(h.synthetics.length, 1);
    assert.match(h.synthetics[0].text, /running in build task-contract mode/);
    assert.match(h.synthetics[0].text, /modulator_complete_build/);
    assert.equal(h.synthetics[0].delivery, 'steer');
    await emitIdle(h, 'build-1');
    assert.equal(h.synthetics.length, 1, 'settle nudge fires at most once');

    // Review session: one nudge mentioning modulator_complete_review.
    await runCommand(h, 'modulator-review', 'review-1', '');
    await emitContext(h, 'review-1');
    await emitIdle(h, 'review-1');
    assert.equal(h.synthetics.length, 2);
    assert.match(h.synthetics[1].text, /running in review task-contract mode/);
    assert.match(h.synthetics[1].text, /modulator_complete_review/);
  } finally {
    await h.cleanup();
  }
});

test('toggles: /modulator off, ambient, spec attach/clear, status report and profile load with SHA pin', async () => {
  const h = await makeHarness({
    prepare: (dir) => {
      writeRepoFile(dir, '.modulator/specs/cache/spec.md', makeComplexSpecMarkdown());
    },
  });
  try {
    const first = await emitContext(h, 's1');
    assert.equal(first.messages[0].content.length, 2);

    // status surfaces as a command notice (thrown error).
    await assert.rejects(
      () => runCommand(h, 'modulator', 's1', 'status'),
      (error) => {
        assert.match(error.message, /pi-modulator status/);
        assert.match(error.message, /mode: full/);
        assert.match(error.message, /role: ambient/);
        assert.match(error.message, /opencode-go\/deepseek-v4\.1-flash \[deepseek match\]/);
        assert.match(error.message, /profile: deepseek-official-v2 v2\.1\.0/);
        assert.match(error.message, /spec: none/);
        return true;
      },
    );

    // /modulator off disables injection, guards and tools for the session.
    await runCommand(h, 'modulator', 's1', 'off');
    const offEvent = await emitContext(h, 's1');
    assert.equal(offEvent.messages[0].content.length, 1);
    const shell = { command: "cat > src/a.js <<'EOF'\nexport const a = 1;\nEOF" };
    const offShell = await emitToolAfter(h, 's1', 'shell', shell, { status: 'completed', result: { content: 'ok' } });
    assert.equal(offShell.result.content, 'ok');
    await assert.rejects(
      () => callTool(h, 'modulator_artifact', 's1', { kind: 'plan', payload: 'x' }),
      /inactive \(role is off\)/,
    );

    // /modulator ambient restores the ambient guard layer.
    await runCommand(h, 'modulator', 's1', 'ambient');
    const restored = await emitContext(h, 's1');
    assert.equal(restored.messages[0].content.length, 2);

    // /modulator spec attaches and clears a spec.
    await runCommand(h, 'modulator', 's1', 'spec .modulator/specs/cache/spec.md');
    await assert.rejects(
      () => runCommand(h, 'modulator', 's1', 'status'),
      (error) => {
        assert.match(error.message, /spec: .*spec\.md \(TTL Cache Engine, 6 reqs, hard\)/);
        return true;
      },
    );
    await runCommand(h, 'modulator', 's1', 'spec');
    await assert.rejects(
      () => runCommand(h, 'modulator', 's1', 'status'),
      (error) => {
        assert.match(error.message, /spec: none/);
        return true;
      },
    );

    // Bad spec path fails visibly.
    await assert.rejects(
      () => runCommand(h, 'modulator', 's1', 'spec missing/spec.md'),
      /failed to load spec/,
    );

    // /modulator-spec sends the spec skill prompt without changing the role.
    await runCommand(h, 'modulator-spec', 's1', 'Add rate-limit headers to /api/search');
    const specPrompt = h.prompts.at(-1);
    assert.ok(specPrompt.text.startsWith('<skill_content name="modulator-spec">'));
    assert.match(specPrompt.text, /ARGUMENTS: Add rate-limit headers to \/api\/search/);
    await assert.rejects(() => runCommand(h, 'modulator', 's1', 'status'), /role: ambient/);
    await assert.rejects(() => runCommand(h, 'modulator', 's1', 'bogus'), /Usage: \/modulator/);

    // /modulator load with a wrong SHA fails closed and reports the profile error.
    const isoquantSource = readFileSync(new URL('../profiles/deepseek-isoquant-v2.profile.json', import.meta.url), 'utf8');
    const isoquantPath = join(h.dataDir, 'isoquant.profile.json');
    mkdirSync(h.dataDir, { recursive: true });
    writeFileSync(isoquantPath, isoquantSource, 'utf8');
    const sha = createHash('sha256').update(isoquantSource, 'utf8').digest('hex');
    await assert.rejects(
      () => runCommand(h, 'modulator', 's1', `load "${isoquantPath}" ${'0'.repeat(64)}`),
      /failed to load profile/,
    );
    await assert.rejects(
      () => runCommand(h, 'modulator', 's1', 'status'),
      /profile: error \(SHA-256 mismatch/,
    );
    assert.equal((await emitContext(h, 's1')).messages[0].content.length, 1, 'failed profile load disables modulation');

    // Correct SHA restores a working profile (matching stays DeepSeek-driven, profile rules swapped).
    await runCommand(h, 'modulator', 's1', `load "${isoquantPath}" ${sha}`);
    await assert.rejects(
      () => runCommand(h, 'modulator', 's1', 'status'),
      /profile: deepseek-isoquant-v2/,
    );
    const loaded = await emitContext(h, 's1');
    assert.equal(loaded.messages[0].content.length, 2);
  } finally {
    await h.cleanup();
  }
});

test('shadow mode tracks wouldHaveFired without injecting, mutating, blocking or nudging', async () => {
  const h = await makeHarness({
    options: { shadow: true },
    prepare: (dir) => writeRepoFile(dir, '.modulator/specs/cache/spec.md', makeComplexSpecMarkdown()),
  });
  try {
    await runCommand(h, 'modulator-build', 's1', '.modulator/specs/cache/spec.md');
    const event = await emitContext(h, 's1');
    assert.equal(event.messages[0].content.length, 1, 'no fact sheet in shadow mode');
    assert.equal(event.system.length, 1, 'no turn-0 section in shadow mode');

    // Pre-edit gate must not block in shadow mode.
    await emitToolBefore(h, 's1', 'edit', { path: 'src/cache.mjs', oldString: 'a', newString: 'b' });

    // Shell patch guard must not add notes in shadow mode.
    const shellInput = { command: "cat > src/a.js <<'EOF'\nexport const a = 1;\nEOF" };
    await emitToolBefore(h, 's1', 'shell', shellInput);
    const after = await emitToolAfter(h, 's1', 'shell', shellInput, { status: 'completed', result: { content: 'ok' } });
    assert.equal(after.result.content, 'ok');

    // Settle nudge must not fire in shadow mode.
    await emitIdle(h, 's1');
    assert.equal(h.synthetics.length, 0);

    await assert.rejects(
      () => runCommand(h, 'modulator', 's1', 'status'),
      (error) => {
        assert.match(error.message, /mode: full \(shadow\)/);
        assert.match(error.message, /wouldHaveFired/);
        assert.match(error.message, /"stop_shell_patching":1/);
        return true;
      },
    );
  } finally {
    await h.cleanup();
  }
});

test('non-matching model keeps contract tools unavailable even in build role', async () => {
  const h = await makeHarness({ sessionModel: ANTHROPIC_MODEL });
  try {
    await runCommand(h, 'modulator-build', 's1', '');
    assert.equal(h.prompts.length, 1, 'skill prompt still sent for non-DeepSeek model');
    await emitContext(h, 's1', { model: ANTHROPIC_MODEL });
    await assert.rejects(
      () => callTool(h, 'modulator_artifact', 's1', { kind: 'matrix', payload: VALID_MATRIX_PAYLOAD }),
      /only applies to matching models/,
    );
  } finally {
    await h.cleanup();
  }
});
