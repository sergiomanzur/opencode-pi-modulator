// Configuration parsing and DeepSeek model matching for the OpenCode port.

import { homedir } from 'node:os';
import { join } from 'node:path';

export const PLUGIN_ID = 'opencode-pi-modulator';
export const DEFAULT_PROFILE = 'deepseek-official-v2';
export const VALID_MODES = Object.freeze(['full', 'ambient', 'off']);
export const VALID_ROLES = Object.freeze(['ambient', 'build', 'review', 'off']);
export const DEFAULT_MODELS = Object.freeze(['deepseek']);

function truthy(value) {
  if (typeof value === 'boolean') return value;
  if (typeof value !== 'string') return false;
  const normalized = value.trim().toLowerCase();
  return normalized === '1' || normalized === 'true' || normalized === 'yes' || normalized === 'on';
}

function firstNonEmpty(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}

function normalizeModels(raw) {
  const candidates = Array.isArray(raw)
    ? raw
    : typeof raw === 'string'
      ? raw.split(',')
      : [];
  const patterns = [];
  for (const value of candidates) {
    if (typeof value !== 'string') continue;
    const trimmed = value.trim();
    if (trimmed) patterns.push(trimmed);
  }
  return patterns.length > 0 ? patterns : [...DEFAULT_MODELS];
}

export function defaultDataDir(env = process.env) {
  const base = firstNonEmpty(env.MODULATOR_DATA_DIR) || join(homedir(), '.local', 'share');
  return join(base, 'opencode', 'pi-modulator');
}

export function defaultCacheDir(env = process.env) {
  const base = firstNonEmpty(env.XDG_CACHE_HOME, env.MODULATOR_CACHE_DIR) || join(homedir(), '.cache');
  return join(base, 'opencode', 'pi-modulator');
}

export function parseConfig(options = {}, env = process.env) {
  const opts = options && typeof options === 'object' ? options : {};
  const envOff = truthy(env.MODULATOR_OFF) || truthy(env.PI_MODULATOR_OFF);

  const requestedMode = firstNonEmpty(opts.mode, env.MODULATOR_MODE, env.PI_MODULATOR_MODE, 'full').toLowerCase();
  const mode = VALID_MODES.includes(requestedMode) ? requestedMode : 'full';

  const requestedRole = firstNonEmpty(opts.role, env.PI_MODULATOR_ROLE, env.MODULATOR_ROLE, 'ambient').toLowerCase();
  let role = VALID_ROLES.includes(requestedRole) ? requestedRole : 'ambient';

  const rawProfile = firstNonEmpty(opts.profile, env.PI_MODULATOR_PROFILE, env.MODULATOR_PROFILE, DEFAULT_PROFILE);
  const profile = rawProfile || DEFAULT_PROFILE;
  const profileSha256 = firstNonEmpty(opts.profileSha256, env.PI_MODULATOR_SHA256, env.MODULATOR_SHA256) || null;
  const spec = firstNonEmpty(opts.spec, env.PI_MODULATOR_SPEC, env.MODULATOR_SPEC) || null;

  const shadow = typeof opts.shadow === 'boolean'
    ? opts.shadow
    : truthy(env.MODULATOR_SHADOW ?? env.PI_MODULATOR_SHADOW);
  const offline = typeof opts.offline === 'boolean'
    ? opts.offline
    : truthy(env.PI_OFFLINE ?? env.MODULATOR_OFFLINE);

  const enabledOption = opts.enabled === undefined ? true : opts.enabled !== false;
  const profileOff = profile.toLowerCase() === 'off';
  const enabled = enabledOption && !envOff && mode !== 'off' && !profileOff;

  // Ambient mode keeps only the automatic guard layer; task-contract roles are disabled.
  if (mode === 'ambient' && role !== 'off') role = 'ambient';

  return {
    enabled,
    mode,
    role,
    shadow,
    offline,
    profile: profileOff ? 'off' : profile,
    profileSha256,
    spec,
    models: normalizeModels(opts.models ?? env.MODULATOR_MODELS),
    dataDir: firstNonEmpty(opts.dataDir) || defaultDataDir(env),
    cacheDir: firstNonEmpty(opts.cacheDir) || defaultCacheDir(env),
  };
}

const THINKING_SUFFIX_RE = /:(?:thinking|off|minimal|low|medium|high|xhigh|max)$/i;

export function normalizeModelId(modelId) {
  return String(modelId ?? '').trim().toLowerCase().replace(THINKING_SUFFIX_RE, '');
}

function wildcardToRegExp(pattern) {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`^${escaped}$`, 'i');
}

/**
 * Matches any provider/model route against the configured patterns.
 * Patterns without `*` are case-insensitive substrings over `provider/model`, the provider ID
 * and the model ID; patterns with `*` are full-string globs over `provider/model` or the model ID.
 * The default single pattern `deepseek` therefore matches every DeepSeek route:
 * `opencode-go/deepseek-v4.1-flash`, `deepseek/deepseek-chat`, `openrouter/deepseek/deepseek-v3`, ...
 */
export function matchesModelPatterns(providerID, modelID, patterns = DEFAULT_MODELS) {
  const provider = String(providerID ?? '').trim().toLowerCase();
  const model = normalizeModelId(modelID);
  if (!provider && !model) return false;
  const combined = `${provider}/${model}`;
  const candidates = [combined, provider, model];

  const list = Array.isArray(patterns) && patterns.length > 0 ? patterns : DEFAULT_MODELS;
  for (const raw of list) {
    const pattern = String(raw ?? '').trim().toLowerCase();
    if (!pattern) continue;
    if (pattern.includes('*')) {
      let re;
      try {
        re = wildcardToRegExp(pattern);
      } catch {
        continue;
      }
      if (re.test(combined) || re.test(model) || re.test(provider)) return true;
      continue;
    }
    if (candidates.some((candidate) => candidate.includes(pattern))) return true;
  }
  return false;
}

export function safeSessionFileName(sessionID) {
  const cleaned = String(sessionID ?? '')
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .slice(0, 120);
  return cleaned || 'session';
}
