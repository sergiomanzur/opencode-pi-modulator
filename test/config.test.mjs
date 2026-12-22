import assert from 'node:assert/strict';
import test from 'node:test';

import {
  DEFAULT_PROFILE,
  matchesModelPatterns,
  parseConfig,
  safeSessionFileName,
} from '../src/config.js';

test('parseConfig defaults: full mode, ambient role, bundled DeepSeek profile, DeepSeek matcher', () => {
  const config = parseConfig({}, {});
  assert.equal(config.enabled, true);
  assert.equal(config.mode, 'full');
  assert.equal(config.role, 'ambient');
  assert.equal(config.profile, DEFAULT_PROFILE);
  assert.deepEqual(config.models, ['deepseek']);
  assert.equal(config.shadow, false);
  assert.equal(config.offline, false);
  assert.equal(config.profileSha256, null);
});

test('parseConfig kill switches: enabled=false, MODULATOR_OFF, PI_MODULATOR_OFF, mode off, profile off', () => {
  assert.equal(parseConfig({ enabled: false }, {}).enabled, false);
  assert.equal(parseConfig({}, { MODULATOR_OFF: '1' }).enabled, false);
  assert.equal(parseConfig({}, { PI_MODULATOR_OFF: 'true' }).enabled, false);
  assert.equal(parseConfig({ mode: 'off' }, {}).enabled, false);
  assert.equal(parseConfig({ profile: 'off' }, {}).enabled, false);
  assert.equal(parseConfig({}, { MODULATOR_MODE: 'off' }).enabled, false);
  // Truthy-looking strings that are not in the accepted truthy set stay enabled.
  assert.equal(parseConfig({}, { MODULATOR_OFF: '0' }).enabled, true);
});

test('parseConfig ambient mode forces ambient role and disables task-contract roles', () => {
  const config = parseConfig({ mode: 'ambient', role: 'build' }, {});
  assert.equal(config.enabled, true);
  assert.equal(config.mode, 'ambient');
  assert.equal(config.role, 'ambient');
});

test('parseConfig reads env fallbacks and option precedence', () => {
  const fromEnv = parseConfig({}, {
    PI_MODULATOR_ROLE: 'review',
    PI_MODULATOR_PROFILE: 'deepseek-isoquant-v2',
    PI_MODULATOR_SHA256: 'a'.repeat(64),
    MODULATOR_SHADOW: '1',
    MODULATOR_MODELS: 'deepseek,openrouter/*',
  });
  assert.equal(fromEnv.role, 'review');
  assert.equal(fromEnv.profile, 'deepseek-isoquant-v2');
  assert.equal(fromEnv.profileSha256, 'a'.repeat(64));
  assert.equal(fromEnv.shadow, true);

  const overridden = parseConfig(
    { role: 'build', profile: 'custom-id', shadow: false, models: ['deepseek/*'] },
    { PI_MODULATOR_ROLE: 'review', PID: '1', PI_MODULATOR_PROFILE: 'other', MODULATOR_SHADOW: '1' },
  );
  assert.equal(overridden.role, 'build');
  assert.equal(overridden.profile, 'custom-id');
  assert.equal(overridden.shadow, false);
  assert.deepEqual(overridden.models, ['deepseek/*']);
});

test('parseConfig accepts string or array models and falls back to deepseek when empty', () => {
  assert.deepEqual(parseConfig({ models: 'deepseek, moonshot/*' }, {}).models, ['deepseek', 'moonshot/*']);
  assert.deepEqual(parseConfig({ models: ['  ', ''] }, {}).models, ['deepseek']);
  assert.deepEqual(parseConfig({}, {}).models, ['deepseek']);
});

test('matchesModelPatterns default matches every DeepSeek route', () => {
  assert.equal(matchesModelPatterns('opencode-go', 'deepseek-v4.1-flash'), true);
  assert.equal(matchesModelPatterns('deepseek', 'deepseek-chat'), true);
  assert.equal(matchesModelPatterns('openrouter', 'deepseek/deepseek-v3.2'), true);
  assert.equal(matchesModelPatterns('nvidia', 'deepseek-ai/deepseek-r1'), true);
  assert.equal(matchesModelPatterns('opencode-go', 'deepseek-v4.1-flash:max'), true);
  assert.equal(matchesModelPatterns('opencode-go', 'DeepSeek-V4.1-Flash'), true);
});

test('matchesModelPatterns rejects unrelated models and missing identifiers', () => {
  assert.equal(matchesModelPatterns('anthropic', 'claude-sonnet-4-5'), false);
  assert.equal(matchesModelPatterns('openai', 'gpt-5-codex'), false);
  assert.equal(matchesModelPatterns('', ''), false);
  assert.equal(matchesModelPatterns(null, null), false);
});

test('matchesModelPatterns supports wildcard globs and custom substrings', () => {
  assert.equal(matchesModelPatterns('deepseek', 'deepseek-chat', ['deepseek/*']), true);
  assert.equal(matchesModelPatterns('opencode-go', 'deepseek-v4.1-flash', ['deepseek/*']), false);
  assert.equal(matchesModelPatterns('opencode-go', 'deepseek-v4.1-flash', ['*deepseek*']), true);
  assert.equal(matchesModelPatterns('acme', 'coder-v2', ['acme/coder-*']), true);
  assert.equal(matchesModelPatterns('acme', 'coder-v2', ['other']), false);
  assert.equal(matchesModelPatterns('acme', 'coder-v2', []), false);
});

test('safeSessionFileName strips unsafe characters and bounds length', () => {
  assert.equal(safeSessionFileName('ses_abc/../123'), 'ses_abc_.._123');
  assert.equal(safeSessionFileName(''), 'session');
  assert.ok(safeSessionFileName('x'.repeat(500)).length <= 120);
});
