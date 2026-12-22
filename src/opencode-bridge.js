// Translation helpers between OpenCode V2 hook/tool shapes and the Pi-facing modulator engine.

export const MODULATOR_TOOL_NAMES = Object.freeze([
  'modulator_artifact',
  'modulator_complete_build',
  'modulator_complete_review',
]);

const MODULATOR_TOOL_SET = new Set(MODULATOR_TOOL_NAMES);
const CODE_MODE_WRAPPER = 'execute';

export function isModulatorTool(toolName) {
  return MODULATOR_TOOL_SET.has(String(toolName ?? ''));
}

export function isCodeModeWrapper(toolName) {
  return String(toolName ?? '') === CODE_MODE_WRAPPER;
}

/**
 * Maps OpenCode tool names onto the names the upstream engine understands.
 * `shell` -> `bash`, `glob` -> `find`, `patch` -> `apply_patch`.
 */
export function canonicalToolName(toolName) {
  const name = String(toolName ?? '');
  if (name === 'shell') return 'bash';
  if (name === 'glob') return 'find';
  if (name === 'patch') return 'apply_patch';
  return name;
}

const PATCH_TARGET_RE = /^\*\*\* (?:Add File|Update File|Delete File|Move to):\s*(.+?)\s*$/;
const PROD_EXT_RE = /\.(?:mjs|cjs|js|ts|tsx|jsx|rs|ex|exs|py|go|rb|java|kt|c|cc|cpp|h|hpp|cs|php|swift|zig|svelte|vue)$/i;
const TEST_PATH_RE = /(?:^|\/)(?:tests?|__tests__|spec)\/|\.(?:test|spec)\.[A-Za-z0-9]+$|_test\.(?:go|rs|exs|py|mjs|js|ts|cjs)$|(?:^|\/)test_[^/]+\.py$/i;

export function parsePatchPaths(patchText) {
  const paths = [];
  for (const line of String(patchText ?? '').split(/\r?\n/)) {
    const match = PATCH_TARGET_RE.exec(line);
    if (!match) continue;
    const cleaned = match[1].trim().replace(/^["']|["']$/g, '');
    if (cleaned && !paths.includes(cleaned)) paths.push(cleaned);
  }
  return paths;
}

/**
 * Builds the input object the engine expects. For `read` (and pass-through tools) the
 * original input object is returned so in-place mutations such as read widening reach the tool.
 */
export function canonicalizeToolInput(toolName, input) {
  const source = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  if (toolName === 'edit') {
    return {
      ...source,
      oldText: source.oldString,
      newText: source.newString,
    };
  }
  if (toolName === 'patch') {
    const paths = parsePatchPaths(source.patchText);
    const prodPath = paths.find((p) => PROD_EXT_RE.test(p) && !TEST_PATH_RE.test(p.replace(/\\/g, '/')));
    return {
      ...source,
      ...(prodPath ?? paths[0] ? { path: prodPath ?? paths[0] } : {}),
      ...(paths.length > 0 ? { paths } : {}),
    };
  }
  return source;
}

/**
 * Copies any in-place edits the engine made to a canonical `edit` input copy back to the
 * real OpenCode edit arguments (`oldString` / `newString`).
 */
export function applyCanonicalEditMutations(originalInput, canonicalInput) {
  if (!originalInput || typeof originalInput !== 'object') return originalInput;
  if (canonicalInput.oldText !== undefined && canonicalInput.oldText !== originalInput.oldString) {
    originalInput.oldString = canonicalInput.oldText;
  }
  if (canonicalInput.newText !== undefined && canonicalInput.newText !== originalInput.newString) {
    originalInput.newString = canonicalInput.newText;
  }
  return originalInput;
}

export function extractResultText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (part && part.type === 'text' && typeof part.text === 'string' ? part.text : ''))
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

/**
 * Appends modulator notes to a completed tool result without dropping existing text or file parts.
 */
export function appendNotesToResult(result, notes) {
  if (!Array.isArray(notes) || notes.length === 0) return result;
  const noteParts = notes.map((text) => ({ type: 'text', text: String(text) }));
  const base = result && typeof result === 'object' ? result : {};
  const current = base.content;
  if (Array.isArray(current)) {
    return { ...base, content: [...current, ...noteParts] };
  }
  if (typeof current === 'string') {
    return current.length > 0
      ? { ...base, content: [{ type: 'text', text: current }, ...noteParts] }
      : { ...base, content: noteParts };
  }
  if (current === undefined || current === null) {
    return { ...base, content: noteParts };
  }
  return { ...base, content: noteParts };
}

/**
 * Produces a replacement Tool.Error-compatible object carrying appended modulator notes.
 * OpenCode normalizes a plain `{ message, error?, metadata? }` after `execute.after` hooks.
 */
export function errorWithNotes(error, notes) {
  if (!Array.isArray(notes) || notes.length === 0) return error;
  const message = error && typeof error.message === 'string'
    ? error.message
    : String(error ?? 'Tool failed');
  const combined = [message, ...notes.map(String)].filter(Boolean).join('\n\n');
  const replacement = { message: combined };
  if (error && typeof error === 'object') {
    if (error.error !== undefined) replacement.error = error.error;
    if (error.metadata && typeof error.metadata === 'object') replacement.metadata = error.metadata;
  }
  return replacement;
}

const ENV_FACT_MARKER = '[env-fact-sheet]';

/**
 * Inserts the frozen env fact sheet into the outgoing request only (never persisted history).
 * It is attached to the end of the first user message in the request, every request, at a
 * stable position so the cached prefix stays identical across steps.
 */
export function injectFactSheet(messages, text) {
  if (!Array.isArray(messages) || typeof text !== 'string' || !text.trim()) return false;
  const firstUser = messages.find((message) => message && message.role === 'user');
  if (firstUser && Array.isArray(firstUser.content)) {
    const alreadyPresent = firstUser.content.some(
      (part) => part && part.type === 'text' && typeof part.text === 'string' && part.text.includes(ENV_FACT_MARKER),
    );
    if (alreadyPresent) return false;
    firstUser.content.push({ type: 'text', text });
    return true;
  }
  const hasUserMessage = messages.some((message) => message && message.role === 'user');
  if (hasUserMessage) {
    // A user message with an unexpected content shape: append a dedicated user message instead.
    messages.push({ role: 'user', content: [{ type: 'text', text }] });
    return true;
  }
  messages.push({ role: 'user', content: [{ type: 'text', text }] });
  return true;
}

export function splitArgs(input) {
  const matches = String(input ?? '').match(/(?:\[Image\s+\d+\]|"[^"]*"|'[^']*'|[^\s"']+)/gi);
  if (!matches) return [];
  return matches.map((argument) => argument.replace(/^["']|["']$/g, ''));
}

export function normalizePathArg(rawPath) {
  const trimmed = String(rawPath ?? '').trim().replace(/^['"]|['"]$/g, '');
  return trimmed.startsWith('@') ? trimmed.slice(1) : trimmed;
}

/** Extracts the first argument token that looks like a `.md` spec path. */
export function specPathFromArgs(argsText) {
  for (const token of splitArgs(argsText)) {
    const candidate = normalizePathArg(token);
    if (candidate.toLowerCase().endsWith('.md')) return candidate;
  }
  return null;
}

/**
 * Wraps skill markdown in OpenCode's `<skill_content>` convention and appends invocation arguments.
 */
export function wrapSkillPrompt({ name, content, args }) {
  const body = [
    `<skill_content name="${name}">`,
    `# Skill: ${name}`,
    '',
    String(content ?? '').trim(),
    '</skill_content>',
  ].join('\n');
  const argText = String(args ?? '').trim();
  return argText ? `${body}\n\nARGUMENTS: ${argText}` : body;
}
