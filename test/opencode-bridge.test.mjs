import assert from 'node:assert/strict';
import test from 'node:test';

import {
  appendNotesToResult,
  applyCanonicalEditMutations,
  canonicalToolName,
  canonicalizeToolInput,
  errorWithNotes,
  extractResultText,
  injectFactSheet,
  normalizePathArg,
  parsePatchPaths,
  specPathFromArgs,
  splitArgs,
  wrapSkillPrompt,
} from '../src/opencode-bridge.js';

test('canonicalToolName maps OpenCode tool names to engine names', () => {
  assert.equal(canonicalToolName('shell'), 'bash');
  assert.equal(canonicalToolName('glob'), 'find');
  assert.equal(canonicalToolName('patch'), 'apply_patch');
  assert.equal(canonicalToolName('edit'), 'edit');
  assert.equal(canonicalToolName('read'), 'read');
});

test('canonicalizeToolInput translates edit fields without mutating the original', () => {
  const input = { path: 'src/a.js', oldString: 'old', newString: 'new', replaceAll: true };
  const canonical = canonicalizeToolInput('edit', input);
  assert.deepEqual(canonical, {
    path: 'src/a.js',
    oldString: 'old',
    newString: 'new',
    replaceAll: true,
    oldText: 'old',
    newText: 'new',
  });
  assert.notEqual(canonical, input);
  assert.equal(input.oldText, undefined);
});

test('canonicalizeToolInput passes read input by reference so in-place mutations reach the tool', () => {
  const input = { path: 'src/a.js', offset: 1, limit: 20 };
  assert.equal(canonicalizeToolInput('read', input), input);
});

test('applyCanonicalEditMutations copies changed canonical edit fields back', () => {
  const input = { path: 'src/a.js', oldString: 'a', newString: 'b' };
  applyCanonicalEditMutations(input, { oldText: 'a2', newText: 'b2', path: 'src/a.js' });
  assert.deepEqual(input, { path: 'src/a.js', oldString: 'a2', newString: 'b2' });
});

test('parsePatchPaths finds add/update/delete/move targets and patch canonical input picks a prod path', () => {
  const patchText = [
    '*** Begin Patch',
    '*** Update File: test/cache.test.mjs',
    '+// test',
    '*** Update File: src/cache.mjs',
    '+// prod',
    '*** Add File: docs/notes.md',
    '*** End Patch',
  ].join('\n');
  assert.deepEqual(parsePatchPaths(patchText), ['test/cache.test.mjs', 'src/cache.mjs', 'docs/notes.md']);
  const canonical = canonicalizeToolInput('patch', { patchText });
  assert.equal(canonical.path, 'src/cache.mjs');
  assert.equal(canonical.paths.length, 3);
});

test('extractResultText handles strings, content arrays and missing content', () => {
  assert.equal(extractResultText('hello'), 'hello');
  assert.equal(
    extractResultText([{ type: 'text', text: 'a' }, { type: 'file', uri: 'file:///x' }, { type: 'text', text: 'b' }]),
    'a\nb',
  );
  assert.equal(extractResultText(undefined), '');
  assert.equal(extractResultText(null), '');
});

test('appendNotesToResult preserves existing content, output and metadata', () => {
  const stringResult = appendNotesToResult({ content: 'original', output: { x: 1 }, metadata: { k: 'v' } }, ['note 1', 'note 2']);
  assert.equal(stringResult.output.x, 1);
  assert.equal(stringResult.metadata.k, 'v');
  assert.deepEqual(stringResult.content, [
    { type: 'text', text: 'original' },
    { type: 'text', text: 'note 1' },
    { type: 'text', text: 'note 2' },
  ]);

  const arrayResult = appendNotesToResult(
    { content: [{ type: 'file', uri: 'file:///x', mime: 'image/png' }] },
    ['note'],
  );
  assert.equal(arrayResult.content.length, 2);
  assert.equal(arrayResult.content[0].type, 'file');
  assert.deepEqual(arrayResult.content[1], { type: 'text', text: 'note' });

  const emptyResult = appendNotesToResult({ content: undefined }, ['note']);
  assert.deepEqual(emptyResult.content, [{ type: 'text', text: 'note' }]);

  assert.deepEqual(appendNotesToResult({ content: 'x' }, []), { content: 'x' });
});

test('errorWithNotes builds a normalized replacement error with preserved fields', () => {
  const metadata = { source: 'test' };
  const cause = new Error('root cause');
  const replaced = errorWithNotes({ message: 'Could not find oldString', metadata, error: cause }, ['note one', 'note two']);
  assert.equal(replaced.message, 'Could not find oldString\n\nnote one\n\nnote two');
  assert.equal(replaced.metadata, metadata);
  assert.equal(replaced.error, cause);
  assert.equal(errorWithNotes('plain failure', ['note']).message, 'plain failure\n\nnote');
  assert.equal(errorWithNotes({ message: 'x' }, []).message, 'x');
});

test('injectFactSheet attaches to the first user message, is marker-idempotent, and survives missing users', () => {
  const messages = [{ role: 'assistant', content: [{ type: 'text', text: 'preface' }] }, { role: 'user', content: [{ type: 'text', text: 'hello' }] }];
  assert.equal(injectFactSheet(messages, '[env-fact-sheet]\nhost: test'), true);
  assert.equal(messages[1].content.length, 2);
  assert.equal(messages[1].content[1].text, '[env-fact-sheet]\nhost: test');
  assert.equal(messages[0].content.length, 1);

  assert.equal(injectFactSheet(messages, '[env-fact-sheet]\nhost: test'), false);
  assert.equal(messages[1].content.length, 2);

  const empty = [];
  assert.equal(injectFactSheet(empty, '[env-fact-sheet]\nhost: test'), true);
  assert.deepEqual(empty, [{ role: 'user', content: [{ type: 'text', text: '[env-fact-sheet]\nhost: test' }] }]);
  assert.equal(injectFactSheet(empty, ''), false);
});

test('splitArgs, specPathFromArgs and normalizePathArg parse command arguments', () => {
  assert.deepEqual(splitArgs('build "my spec.md" path/to/other.md'), ['build', 'my spec.md', 'path/to/other.md']);
  assert.equal(specPathFromArgs('Spec title and /tmp/spec.md --flag'), '/tmp/spec.md');
  assert.equal(specPathFromArgs('Build a rate limiter for the search endpoint'), null);
  assert.equal(specPathFromArgs('build .modulator/specs/cache/spec.md'), '.modulator/specs/cache/spec.md');
  assert.equal(specPathFromArgs('"C:\\tmp\\my spec.md" HEAD~1..HEAD'), 'C:\\tmp\\my spec.md');
  assert.equal(normalizePathArg('@spec.md'), 'spec.md');
  assert.equal(normalizePathArg('"spec.md"'), 'spec.md');
  assert.equal(normalizePathArg(''), '');
});

test('wrapSkillPrompt wraps content in skill_content and appends arguments only when present', () => {
  const withArgs = wrapSkillPrompt({ name: 'modulator-build', content: 'Do the thing.', args: 'spec.md' });
  assert.ok(withArgs.startsWith('<skill_content name="modulator-build">'));
  assert.ok(withArgs.includes('Do the thing.'));
  assert.ok(withArgs.endsWith('ARGUMENTS: spec.md'));
  const withoutArgs = wrapSkillPrompt({ name: 'modulator-review', content: 'Review.', args: '   ' });
  assert.ok(!withoutArgs.includes('ARGUMENTS:'));
});
