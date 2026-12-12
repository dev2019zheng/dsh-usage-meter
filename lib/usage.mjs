/**
 * Pure Host logic for dsh-usage-meter.
 *
 * Contract: docs/providers/opencode-go.md (v1) — this module is the only implementation
 * of the key-resolution chain, the upstream call, normalization, the error
 * matrix, and the success cache. `index.js` only wires routes to this module.
 *
 * The API key is a secret: it travels from a read-only source into one
 * Authorization header and nowhere else. It is never logged, never returned,
 * and never written to disk.
 */

import { readFileSync } from 'node:fs';
import { homedir as osHomedir } from 'node:os';
import { join } from 'node:path';

import { DEFAULT_PROVIDER, PROVIDERS, listProviders, resolveProvider } from './providers.mjs';

/** Upstream usage endpoint (contract §1.1). */
export const USAGE_URL = 'https://opencode.ai/zen/go/v1/usage';

/** Default environment variable carrying the key (contract §3). */
export const DEFAULT_API_KEY_ENV = 'OPENCODE_GO_API_KEY';

/** Success-cache TTL in milliseconds (contract §5.2). */
export const DEFAULT_REFRESH_MS = 60_000;

/** Upstream call budget in milliseconds (contract §1.1). */
export const DEFAULT_TIMEOUT_MS = 8_000;

/** Accepted request-body budget for the POST refresh route. */
export const MAX_BODY_BYTES = 4_096;

/** Bucket ids in contract order. */
export const BUCKET_ORDER = ['rolling', 'weekly', 'monthly'];

/** Display labels fixed by the contract (the client localizes its own copy). */
export const BUCKET_LABELS = { rolling: '5 小时', weekly: '本周', monthly: '本月' };

/** Share of the monthly allowance each bucket represents. */
export const BUCKET_SHARES = { rolling: 0.2, weekly: 0.5, monthly: 1 };

/** Monthly allowance per plan tier; never overridable by configuration. */
export const PLAN_MONTHLY_USD = { go: 10, 'go-plus': 40, 'go-teams': 20 };

/** Fixed error messages (contract §4). */
export const ERROR_MESSAGES = {
  'no-key': '未找到 OpenCode Go 密钥，请设置 OPENCODE_GO_API_KEY',
  'upstream-401': '密钥无效或已失效，请更新 OpenCode Go 密钥',
  'upstream-403': '该密钥未开通 OpenCode Go，请检查订阅状态',
  'upstream-429': '请求过于频繁，请稍后重试',
  timeout: '连接 OpenCode 超时，稍后将自动重试',
  'upstream-error': 'OpenCode 服务异常，请稍后重试',
  'invalid-payload': 'OpenCode 返回了无法识别的数据',
};

/** Host HTTP status per error code (contract §4). */
export const HTTP_STATUS_BY_CODE = {
  'no-key': 200,
  'upstream-401': 401,
  'upstream-403': 403,
  'upstream-429': 429,
  timeout: 504,
  'upstream-error': 502,
  'invalid-payload': 502,
};

/** Exact Host routes; the trailing `/usage` segment is contract-fixed. */
export const routes = {
  usage: '/api/dsh-usage-meter/usage',
  refresh: '/api/dsh-usage-meter/refresh',
  providers: '/api/dsh-usage-meter/providers',
  icon: '/api/dsh-usage-meter/icon',
};

/**
 * Resolve the plan tier and its monthly allowance.
 * @param {unknown} tier - configured tier, defaulting to `go` when absent or unknown.
 * @returns {{ tier: 'go' | 'go-plus' | 'go-teams', monthlyUsd: 10 | 40 | 20 }} normalized plan.
 */
export function resolvePlan(tier, provider = PROVIDERS[DEFAULT_PROVIDER]) {
  const plans = provider !== null && typeof provider === 'object' && provider.plans !== null
    ? provider.plans
    : null;
  if (plans !== null && typeof tier === 'string' && Object.hasOwn(plans, tier)) {
    return { tier, monthlyUsd: plans[tier].monthlyUsd };
  }
  const fallback = typeof provider?.defaultPlan === 'string' ? provider.defaultPlan : 'go';
  const monthlyUsd = plans !== null && Object.hasOwn(plans, fallback)
    ? plans[fallback].monthlyUsd
    : (PLAN_MONTHLY_USD[fallback] ?? PLAN_MONTHLY_USD.go);
  return { tier: fallback, monthlyUsd };
}

/**
 * Resolve the configured upstream usage endpoint.
 * @param {unknown} value - configured `endpoint`.
 * @returns {string} absolute http(s) URL, or {@link USAGE_URL} when absent/invalid.
 */
export function resolveEndpoint(value) {
  if (typeof value !== 'string') return USAGE_URL;
  const trimmed = value.trim();
  if (trimmed === '') return USAGE_URL;
  try {
    const url = new URL(trimmed);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.toString() : USAGE_URL;
  } catch {
    return USAGE_URL;
  }
}

/**
 * Read one file as UTF-8 text, treating every failure as "absent".
 * @param {(path: string) => string} readFile - synchronous reader.
 * @param {string} path - path to read.
 * @returns {string | null} file text, or null when unreadable.
 */
function readText(readFile, path) {
  try {
    return readFile(path);
  } catch {
    return null;
  }
}

/**
 * Extract the key from a `/proc/1/environ` payload (NUL-separated entries).
 * @param {string} text - raw environ text.
 * @param {string} apiKeyEnv - variable name to look up.
 * @returns {string | null} trimmed value, or null.
 */
function keyFromProcEnviron(text, apiKeyEnv) {
  const prefix = `${apiKeyEnv}=`;
  for (const entry of text.split('\0')) {
    if (entry.startsWith(prefix)) {
      const value = entry.slice(prefix.length).trim();
      return value === '' ? null : value;
    }
  }
  return null;
}

/**
 * Read a key out of one `opencode-go` entry: string entry, else `key` → `token`
 * → `access_token` (contract §3; no other field names).
 * @param {unknown} entry - auth entry.
 * @returns {string | null} trimmed key, or null.
 */
function keyFromEntry(entry) {
  if (typeof entry === 'string') {
    const value = entry.trim();
    return value === '' ? null : value;
  }
  if (entry === null || typeof entry !== 'object') return null;
  for (const field of ['key', 'token', 'access_token']) {
    const value = entry[field];
    if (typeof value === 'string' && value.trim() !== '') return value.trim();
  }
  return null;
}

/**
 * Parse auth.json-shaped text and read its `opencode-go` entry.
 * @param {string} text - JSON text.
 * @returns {string | null} trimmed key, or null when unparsable/absent.
 */
function keyFromAuthContent(text) {
  try {
    const parsed = JSON.parse(text);
    return keyFromEntry(parsed?.['opencode-go']);
  } catch {
    return null;
  }
}

/**
 * Default auth.json path: `$XDG_DATA_HOME/opencode/auth.json`, else
 * `~/.local/share/opencode/auth.json`.
 * @param {Record<string, string | undefined>} env - environment.
 * @param {string} homeDir - home directory.
 * @returns {string} path to auth.json.
 */
function defaultAuthPath(env, homeDir) {
  const xdg = typeof env?.XDG_DATA_HOME === 'string' ? env.XDG_DATA_HOME.trim() : '';
  return xdg === ''
    ? join(homeDir, '.local', 'share', 'opencode', 'auth.json')
    : join(xdg, 'opencode', 'auth.json');
}

/**
 * Resolve the API key through the four-step chain (contract §3). Missing keys
 * are not errors: the result is `{ missing: true }` and no upstream call runs.
 * @param {object} [options] - injection seam for tests.
 * @param {Record<string, string | undefined>} [options.env] - environment to read.
 * @param {string} [options.apiKeyEnv] - variable carrying the key.
 * @param {string} [options.procEnvironPath] - PID 1 environ path.
 * @param {string} [options.authFilePath] - explicit auth.json path.
 * @param {(path: string) => string} [options.readFile] - synchronous file reader.
 * @param {string} [options.homeDir] - home directory override.
 * @returns {{ key: string, source: 'env' | 'proc1-environ' | 'keys-file' | 'auth-file' | 'auth-content' } | { missing: true }} resolution.
 */
export function resolveKey(options = {}) {
  const {
    env = process.env,
    apiKeyEnv = DEFAULT_API_KEY_ENV,
    providerId = null,
    procEnvironPath = '/proc/1/environ',
    authFilePath,
    keysFilePath,
    readFile = (path) => readFileSync(path, 'utf8'),
    homeDir = osHomedir(),
  } = options;

  const fromEnv = typeof env?.[apiKeyEnv] === 'string' ? env[apiKeyEnv].trim() : '';
  if (fromEnv !== '') return { key: fromEnv, source: 'env' };

  const proc = readText(readFile, procEnvironPath);
  if (proc !== null) {
    const key = keyFromProcEnviron(proc, apiKeyEnv);
    if (key !== null) return { key, source: 'proc1-environ' };
  }

  // A per-user key file lets a provider work without restarting the host, whose
  // environment is fixed at boot. It is read-only: the plugin never writes it.
  const keysFile = readText(readFile, keysFilePath ?? join(homeDir, '.dsh', 'usage-meter', 'keys.json'));
  if (keysFile !== null) {
    try {
      const parsed = JSON.parse(keysFile);
      const candidate = typeof parsed?.[providerId] === 'string'
        ? parsed[providerId]
        : typeof parsed?.[apiKeyEnv] === 'string' ? parsed[apiKeyEnv] : '';
      const key = candidate.trim();
      if (key !== '') return { key, source: 'keys-file' };
    } catch {
      // A malformed file is treated as absent; the chain continues.
    }
  }

  const authFile = readText(readFile, authFilePath ?? defaultAuthPath(env, homeDir));
  if (authFile !== null) {
    const key = keyFromAuthContent(authFile);
    if (key !== null) return { key, source: 'auth-file' };
  }

  const authContent = typeof env?.OPENCODE_AUTH_CONTENT === 'string' ? env.OPENCODE_AUTH_CONTENT : '';
  if (authContent.trim() !== '') {
    const key = keyFromAuthContent(authContent);
    if (key !== null) return { key, source: 'auth-content' };
  }

  return { missing: true };
}

/**
 * Parse a Retry-After value into whole seconds.
 * @param {string | null | undefined} value - header value (seconds or HTTP date).
 * @returns {number | undefined} remaining seconds, when known.
 */
function parseRetryAfter(value) {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed);
  const date = Date.parse(trimmed);
  if (Number.isNaN(date)) return undefined;
  return Math.max(0, Math.ceil((date - Date.now()) / 1000));
}

/**
 * Read the upstream error message for logging only; it never reaches a response.
 * @param {Response} response - upstream response.
 * @returns {Promise<string | undefined>} upstream message when recognizable.
 */
async function readUpstreamMessage(response) {
  try {
    const text = typeof response.text === 'function' ? await response.text() : '';
    if (text === '') return undefined;
    const parsed = JSON.parse(text);
    const message = parsed?.error?.message;
    return typeof message === 'string' ? message : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Call the upstream usage endpoint once with an 8 s budget; no retries.
 * @param {object} options - call options.
 * @param {string} options.key - API key for the Authorization header.
 * @param {typeof fetch} [options.fetchImpl] - fetch implementation.
 * @param {number} [options.timeoutMs] - abort budget.
 * @param {string} [options.endpoint] - absolute http(s) URL; defaults to {@link USAGE_URL}.
 * @returns {Promise<{ ok: true, body: unknown } | { ok: false, code: string, detail?: string, retryAfterSeconds?: number }>} outcome.
 */
export async function fetchUsage({ key, fetchImpl = globalThis.fetch, timeoutMs = DEFAULT_TIMEOUT_MS, endpoint = USAGE_URL } = {}) {
  if (typeof fetchImpl !== 'function') return { ok: false, code: 'upstream-error', detail: 'fetch is unavailable' };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(endpoint, {
      method: 'GET',
      headers: { authorization: `Bearer ${key}`, accept: 'application/json' },
      signal: controller.signal,
    });
    if (response.status === 200) {
      const text = await response.text();
      try {
        return { ok: true, body: JSON.parse(text) };
      } catch {
        return { ok: false, code: 'invalid-payload', detail: 'response body is not JSON' };
      }
    }
    const detail = await readUpstreamMessage(response);
    if (response.status === 401) return { ok: false, code: 'upstream-401', detail };
    if (response.status === 403) return { ok: false, code: 'upstream-403', detail };
    if (response.status === 429) {
      const retryAfterSeconds = parseRetryAfter(response.headers?.get?.('retry-after'));
      return { ok: false, code: 'upstream-429', detail, retryAfterSeconds };
    }
    return { ok: false, code: 'upstream-error', detail: detail ?? `upstream HTTP ${response.status}` };
  } catch (error) {
    if (controller.signal.aborted || error?.name === 'AbortError') return { ok: false, code: 'timeout' };
    return { ok: false, code: 'upstream-error', detail: error?.message };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Round to two decimals without -0.
 * @param {number} value - raw number.
 * @returns {number} rounded value.
 */
function round2(value) {
  const rounded = Math.round((value + Number.EPSILON) * 100) / 100;
  return Object.is(rounded, -0) ? 0 : rounded;
}

/**
 * Whether a percent value is the contract's used-percentage integer 0–100.
 * @param {unknown} value - candidate.
 * @returns {value is number} validity.
 */
function isValidPercent(value) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 100;
}

/**
 * Whether a reset timestamp is an ISO 8601 UTC instant.
 * @param {unknown} value - candidate.
 * @returns {value is string} validity.
 */
function isValidIso(value) {
  return typeof value === 'string'
    && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value)
    && !Number.isNaN(Date.parse(value));
}

/**
 * Normalize one bucket; any invalid field turns the whole bucket into the
 * contract placeholder (`percent`/`resetsAt`/`remainingUsd` null, status unknown).
 * @param {'rolling' | 'weekly' | 'monthly'} id - bucket id.
 * @param {unknown} raw - upstream bucket.
 * @param {number} monthlyUsd - plan monthly allowance.
 * @returns {{ id: string, label: string, percent: number | null, status: string, resetsAt: string | null, remainingUsd: number | null }} bucket.
 */
function normalizeBucket(id, raw, monthlyUsd, shares = BUCKET_SHARES) {
  const percent = isValidPercent(raw?.percent) ? raw.percent : null;
  const status = raw?.status === 'ok' || raw?.status === 'rate-limited' ? raw.status : 'unknown';
  const resetsAt = isValidIso(raw?.resetsAt) ? raw.resetsAt : null;
  if (percent === null || status === 'unknown' || resetsAt === null) {
    return { id, label: BUCKET_LABELS[id], percent: null, status: 'unknown', resetsAt: null, remainingUsd: null };
  }
  const share = typeof shares[id] === 'number' ? shares[id] : 0;
  const remainingUsd = monthlyUsd > 0 && share > 0
    ? round2(monthlyUsd * share * (1 - percent / 100))
    : null;
  return { id, label: BUCKET_LABELS[id], percent, status, resetsAt, remainingUsd };
}

/**
 * Normalize an upstream 200 body into the contract snapshot, without an error.
 * `null` means the payload is unusable (`invalid-payload`): no `usage` object,
 * or all three buckets unparseable.
 * @param {unknown} raw - parsed upstream body.
 * @param {object} [options] - normalization context.
 * @param {unknown} [options.planTier] - configured plan tier.
 * @param {{ found: boolean, source: string | null }} [options.key] - key provenance.
 * @param {string} [options.fetchedAt] - success instant, ISO 8601 UTC.
 * @returns {object | null} normalized snapshot without `error`, or null.
 */
export function normalizeUsage(raw, { planTier = 'go', key = { found: true, source: null }, fetchedAt = new Date().toISOString(), provider = PROVIDERS[DEFAULT_PROVIDER] } = {}) {
  if (provider !== null && typeof provider === 'object' && provider.id === 'minimax') {
    return normalizeMinimaxUsage(raw, { planTier, key, fetchedAt, provider });
  }
  const usage = raw?.usage;
  if (usage === null || typeof usage !== 'object' || Array.isArray(usage)) return null;
  const plan = resolvePlan(planTier, provider);
  const shares = provider?.buckets === undefined
    ? BUCKET_SHARES
    : Object.fromEntries(provider.buckets.map((bucket) => [bucket.id, bucket.share]));
  const order = provider?.buckets === undefined ? BUCKET_ORDER : provider.buckets.map((bucket) => bucket.id);
  const buckets = order.map((id) => normalizeBucket(id, usage[id], plan.monthlyUsd, shares));
  if (buckets.every((bucket) => bucket.percent === null)) return null;
  const partial = buckets.some((bucket) => bucket.percent === null);
  return { ok: !partial, fetchedAt, stale: false, partial, key, plan, buckets, error: null };
}

/**
 * Convert an epoch-millisecond instant into the contract's ISO 8601 UTC form.
 * @param {unknown} value - upstream timestamp in milliseconds.
 * @returns {string | null} ISO instant, or null when unusable.
 */
function isoFromMs(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/**
 * One MiniMax window. Upstream reports what is LEFT; the contract reports what
 * was USED, so the value is inverted here and nowhere else.
 * @param {'rolling' | 'weekly'} id - bucket id.
 * @param {unknown} remainingPercent - upstream `current_*_remaining_percent`.
 * @param {unknown} endMs - upstream window end in epoch milliseconds.
 * @param {string} label - display label.
 * @returns {{ id: string, label: string, percent: number | null, status: string, resetsAt: string | null, remainingUsd: number | null }} bucket.
 */
function normalizeMinimaxBucket(id, remainingPercent, endMs, label) {
  const resetsAt = isoFromMs(endMs);
  if (!isValidPercent(remainingPercent) || resetsAt === null) {
    return { id, label, percent: null, status: 'unknown', resetsAt: null, remainingUsd: null };
  }
  return { id, label, percent: 100 - remainingPercent, status: 'ok', resetsAt, remainingUsd: null };
}

/**
 * Normalize a MiniMax M Plan `token_plan/remains` body.
 *
 * Only the `general` row is read: it carries the language-model quota, which is
 * the one an M Plan key spends. `video` is a separate row with its own schedule
 * and is deliberately out of scope for v0.2.
 *
 * @param {unknown} raw - parsed upstream body.
 * @param {object} [options] - normalization context.
 * @param {unknown} [options.planTier] - configured plan tier.
 * @param {{ found: boolean, source: string | null }} [options.key] - key provenance.
 * @param {string} [options.fetchedAt] - success instant, ISO 8601 UTC.
 * @param {object} [options.provider] - provider descriptor.
 * @returns {object | null} normalized snapshot without `error`, or null.
 */
export function normalizeMinimaxUsage(raw, { planTier = 'go', key = { found: true, source: null }, fetchedAt = new Date().toISOString(), provider = PROVIDERS.minimax } = {}) {
  const rows = raw?.model_remains;
  if (!Array.isArray(rows)) return null;
  const general = rows.find((row) => row !== null && typeof row === 'object' && row.model_name === 'general');
  if (general === undefined) return null;
  const plan = resolvePlan(planTier, provider);
  const buckets = [
    normalizeMinimaxBucket('rolling', general.current_interval_remaining_percent, general.end_time, '5 小时'),
    normalizeMinimaxBucket('weekly', general.current_weekly_remaining_percent, general.weekly_end_time, '本周'),
  ];
  if (buckets.every((bucket) => bucket.percent === null)) return null;
  const partial = buckets.some((bucket) => bucket.percent === null);
  return { ok: !partial, fetchedAt, stale: false, partial, key, plan, buckets, error: null };
}

/**
 * Compose the fixed message for one error code.
 * @param {string} code - error code.
 * @param {number | undefined} retryAfterSeconds - 429 wait, when known.
 * @returns {string} message.
 */
export function errorMessage(code, retryAfterSeconds) {
  const base = ERROR_MESSAGES[code] ?? ERROR_MESSAGES['upstream-error'];
  if (code === 'upstream-429' && Number.isFinite(retryAfterSeconds)) {
    return `${base}（约 ${retryAfterSeconds} 秒后重试）`;
  }
  return base;
}

/**
 * Build an error snapshot with the contract shape.
 * @param {string} code - error code.
 * @param {object} context - snapshot context.
 * @param {{ found: boolean, source: string | null }} context.key - key provenance.
 * @param {unknown} context.planTier - configured plan tier.
 * @param {string} context.fetchedAt - ISO 8601 UTC.
 * @param {number} [context.retryAfterSeconds] - 429 wait.
 * @returns {object} snapshot.
 */
function errorSnapshot(code, { key, planTier, fetchedAt, retryAfterSeconds, provider = PROVIDERS[DEFAULT_PROVIDER] }) {
  return {
    ok: false,
    fetchedAt,
    stale: false,
    partial: false,
    key,
    plan: resolvePlan(planTier, provider),
    buckets: [],
    error: { code, message: errorMessage(code, retryAfterSeconds) },
  };
}

/**
 * Copy a snapshot so callers cannot mutate the cache.
 * @param {object} snapshot - cached snapshot.
 * @returns {object} copy.
 */
function cloneSnapshot(snapshot) {
  return {
    ...snapshot,
    key: { ...snapshot.key },
    plan: { ...snapshot.plan },
    buckets: snapshot.buckets.map((bucket) => ({ ...bucket })),
    error: snapshot.error === null ? null : { ...snapshot.error },
  };
}

/**
 * Merge a current failure with the last successful cache (contract §5.2 stale).
 * @param {object} failure - error snapshot for this attempt.
 * @param {{ snapshot: object }} cache - last success.
 * @returns {object} stale snapshot.
 */
function staleFromCache(failure, cache) {
  return {
    ...failure,
    stale: true,
    partial: cache.snapshot.partial,
    fetchedAt: cache.snapshot.fetchedAt,
    buckets: cache.snapshot.buckets.map((bucket) => ({ ...bucket })),
  };
}

/**
 * Create the usage service: key chain, upstream call, normalization, TTL cache,
 * and shared in-flight calls.
 * @param {object} [options] - service options.
 * @param {object} [options.config] - bundle config row (`plan`, `refreshMs`, `apiKeyEnv`, `timeoutMs`, `endpoint`).
 * @param {Record<string, string | undefined>} [options.env] - environment.
 * @param {typeof fetch} [options.fetchImpl] - fetch implementation.
 * @param {(path: string) => string} [options.readFile] - file reader.
 * @param {() => number} [options.now] - clock.
 * @param {{ warn?: (message: string) => void }} [options.logger] - logger; never receives the key.
 * @param {string} [options.homeDir] - home directory override.
 * @param {string} [options.procEnvironPath] - PID 1 environ path.
 * @param {string} [options.authFilePath] - explicit auth.json path.
 * @returns {{ getUsage: (options?: { force?: boolean }) => Promise<object> }} service.
 */
export function createUsageService({
  config = {},
  env = process.env,
  fetchImpl = globalThis.fetch,
  readFile,
  now = () => Date.now(),
  logger = console,
  homeDir,
  procEnvironPath,
  authFilePath,
} = {}) {
  const provider = resolveProvider(config.provider);
  const refreshMs = Number.isFinite(config.refreshMs) && config.refreshMs >= 0 ? config.refreshMs : DEFAULT_REFRESH_MS;
  const timeoutMs = Number.isFinite(config.timeoutMs) && config.timeoutMs > 0 ? config.timeoutMs : DEFAULT_TIMEOUT_MS;
  const apiKeyEnv = typeof config.apiKeyEnv === 'string' && config.apiKeyEnv.trim() !== ''
    ? config.apiKeyEnv.trim()
    : provider.apiKeyEnv;
  const planTier = config.plan ?? provider.defaultPlan;
  const endpoint = resolveEndpoint(config.endpoint ?? provider.endpoint);

  /** Last successful snapshot plus its write instant. */
  let cache = null;
  /** Shared promise for one upstream attempt. */
  let inflight = null;

  /**
   * Log a failure without any secret material: code and upstream message only.
   * @param {{ code: string, detail?: string }} result - failed outcome.
   * @returns {void}
   */
  function logFailure(result) {
    const suffix = typeof result.detail === 'string' && result.detail !== '' ? `: ${result.detail}` : '';
    logger?.warn?.(`[usage-meter] upstream failure ${result.code}${suffix}`);
  }

  /**
   * Perform one key resolution + upstream attempt and update the cache.
   * @returns {Promise<object>} snapshot.
   */
  async function refresh() {
    try {
      const resolved = resolveKey({
        env,
        apiKeyEnv,
        providerId: provider.id,
        procEnvironPath,
        authFilePath,
        readFile,
        homeDir,
      });
      const key = resolved.missing === true
        ? { found: false, source: null }
        : { found: true, source: resolved.source };
      if (resolved.missing === true) {
        return errorSnapshot('no-key', { key, planTier, provider, fetchedAt: new Date(now()).toISOString() });
      }

      const result = await fetchUsage({ key: resolved.key, fetchImpl, timeoutMs, endpoint });
      if (result.ok !== true) {
        logFailure(result);
        const failure = errorSnapshot(result.code, {
          key,
          planTier,
          provider,
          fetchedAt: new Date(now()).toISOString(),
          retryAfterSeconds: result.retryAfterSeconds,
        });
        return cache === null ? failure : staleFromCache(failure, cache);
      }

      const fetchedAtMs = now();
      const snapshot = normalizeUsage(result.body, {
        planTier,
        key,
        provider,
        fetchedAt: new Date(fetchedAtMs).toISOString(),
      });
      if (snapshot === null) {
        logFailure({ code: 'invalid-payload', detail: 'usage payload unusable' });
        const failure = errorSnapshot('invalid-payload', { key, planTier, provider, fetchedAt: new Date(fetchedAtMs).toISOString() });
        return cache === null ? failure : staleFromCache(failure, cache);
      }
      cache = { snapshot, storedAt: fetchedAtMs };
      return cloneSnapshot(snapshot);
    } catch (error) {
      // Defensive: this module must always answer with the contract shape.
      logger?.warn?.(`[usage-meter] internal failure: ${error?.name ?? 'Error'}`);
      const failure = errorSnapshot('upstream-error', {
        key: { found: false, source: null },
        planTier,
        provider,
        fetchedAt: new Date(now()).toISOString(),
      });
      return cache === null ? failure : staleFromCache(failure, cache);
    }
  }

  /**
   * Return the current snapshot, reusing a fresh cache and joining any in-flight attempt.
   * @param {{ force?: boolean }} [options] - `force` bypasses the TTL reuse for a refresh request.
   * @returns {Promise<object>} snapshot.
   */
  function getUsage({ force = false } = {}) {
    const current = now();
    if (force !== true && cache !== null && current - cache.storedAt <= refreshMs) {
      return Promise.resolve(cloneSnapshot(cache.snapshot));
    }
    if (inflight !== null) return inflight;
    inflight = refresh().finally(() => {
      inflight = null;
    });
    return inflight;
  }

  return { getUsage };
}

/**
 * Create the multi-provider registry: one lazily-built service per implemented
 * provider, plus a key-presence probe the client uses to decide which pills to
 * render. Nothing here reads a key value outward — only whether one exists.
 *
 * @param {object} [options] - same seams as {@link createUsageService}.
 * @returns {{ ids: string[], defaultProvider: string, isAvailable: (id: string) => boolean, getUsage: (options?: { provider?: string, force?: boolean }) => Promise<object> }} registry.
 */
export function createUsageRegistry(options = {}) {
  const { config = {}, env = process.env, fetchImpl, readFile, now, logger, homeDir, procEnvironPath, authFilePath } = options;
  const pinned = typeof config.provider === 'string' && Object.hasOwn(PROVIDERS, config.provider) ? config.provider : null;
  const ids = Object.values(PROVIDERS)
    .filter((provider) => provider.implemented === true && (pinned === null || provider.id === pinned))
    .map((provider) => provider.id);
  const effective = ids.length > 0 ? ids : [DEFAULT_PROVIDER];
  const services = new Map();

  /**
   * Build (once) the single-provider service for one id.
   * @param {string} id - provider id.
   * @returns {{ getUsage: Function }} service.
   */
  function serviceFor(id) {
    let service = services.get(id);
    if (service === undefined) {
      service = createUsageService({
        config: { ...config, provider: id },
        env,
        fetchImpl,
        readFile,
        now,
        logger,
        homeDir,
        procEnvironPath,
        authFilePath,
      });
      services.set(id, service);
    }
    return service;
  }

  /**
   * Whether a key exists for one provider, without exposing it.
   * @param {string} id - provider id.
   * @returns {boolean} availability.
   */
  function isAvailable(id) {
    const provider = PROVIDERS[id];
    if (provider === undefined) return false;
    const resolved = resolveKey({
      env,
      apiKeyEnv: provider.apiKeyEnv,
      providerId: id,
      procEnvironPath,
      authFilePath,
      readFile,
      homeDir,
    });
    return resolved.missing !== true;
  }

  return {
    ids: effective,
    defaultProvider: effective[0],
    isAvailable,
    getUsage: ({ provider, force = false } = {}) => {
      const id = typeof provider === 'string' && effective.includes(provider) ? provider : effective[0];
      return serviceFor(id).getUsage({ force });
    },
  };
}

/**
 * Same-origin gate: a browser-supplied Origin must name the request host.
 * Missing/empty Origin means a non-browser client and is allowed.
 * @param {import('node:http').IncomingMessage} req - request.
 * @returns {boolean} whether the request may proceed.
 */
export function sameOrigin(req) {
  const origin = req.headers.origin;
  if (origin === undefined || origin === '') return true;
  try {
    return new URL(origin).host === req.headers.host;
  } catch {
    return false;
  }
}

/**
 * Write one JSON response with the fixed content type.
 * @param {import('node:http').ServerResponse} res - response.
 * @param {number} status - HTTP status.
 * @param {unknown} body - JSON body.
 * @param {Record<string, string>} [headers] - extra headers.
 * @returns {void}
 */
export function respond(res, status, body, headers) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store',
    ...headers,
  });
  res.end(payload);
}

/**
 * Drain a request body and report whether it stayed within the limit.
 * @param {import('node:http').IncomingMessage} req - request.
 * @param {number} limit - maximum accepted bytes.
 * @returns {Promise<boolean>} false when the body exceeded the limit.
 */
function drainBody(req, limit) {
  return new Promise((resolve) => {
    let bytes = 0;
    let tooLarge = false;
    req.on('data', (chunk) => {
      bytes += Buffer.byteLength(chunk);
      if (bytes > limit) tooLarge = true;
    });
    req.on('end', () => resolve(!tooLarge));
    req.on('error', () => resolve(false));
    if (req.readableEnded === true) resolve(!tooLarge);
  });
}

/**
 * Handle one route: method, same-origin, body budget, then the service snapshot.
 * @param {import('node:http').IncomingMessage} req - request.
 * @param {import('node:http').ServerResponse} res - response.
 * @param {{ getUsage: (options?: { force?: boolean }) => Promise<object> }} service - usage service.
 * @param {'GET' | 'POST'} method - required method.
 * @param {boolean} force - whether this route forces a refresh.
 * @returns {Promise<void>} completes after the response.
 */
function providerFromUrl(req) {
  try {
    const url = new URL(typeof req.url === 'string' ? req.url : '/', 'http://localhost');
    const value = url.searchParams.get('provider');
    return value === null || value.trim() === '' ? null : value.trim();
  } catch {
    return null;
  }
}

async function handleRoute(req, res, service, method, force) {
  if (req.method !== method) {
    respond(res, 405, { ok: false, error: { code: 'method-not-allowed', message: `${method} required` } }, { Allow: method });
    return;
  }
  if (!sameOrigin(req)) {
    respond(res, 403, {
      ok: false,
      error: { code: 'cross-origin', message: 'cross-origin request rejected: Origin host does not match the request host' },
    });
    return;
  }
  if (method === 'POST' && !(await drainBody(req, MAX_BODY_BYTES))) {
    respond(res, 413, {
      ok: false,
      error: { code: 'payload-too-large', message: `request body exceeds the ${MAX_BODY_BYTES}-byte limit` },
    });
    return;
  }

  const provider = providerFromUrl(req);
  if (provider !== null && Array.isArray(service.ids) && !service.ids.includes(provider)) {
    respond(res, 400, {
      ok: false,
      error: { code: 'unknown-provider', message: `unknown provider: ${provider}` },
    });
    return;
  }

  let snapshot;
  try {
    snapshot = await service.getUsage({ force, provider });
  } catch {
    snapshot = errorSnapshot('upstream-error', {
      key: { found: false, source: null },
      planTier: 'go',
      fetchedAt: new Date().toISOString(),
    });
  }
  const status = HTTP_STATUS_BY_CODE[snapshot.error?.code] ?? 200;
  respond(res, status, snapshot);
}

/**
 * Build the two exact-route handlers around one service.
 * @param {{ getUsage: (options?: { force?: boolean }) => Promise<object> }} service - usage service.
 * @returns {{ usage: Function, refresh: Function }} handlers.
 */
export function createRouteHandlers(service) {
  return {
    usage: (req, res) => handleRoute(req, res, service, 'GET', false),
    refresh: (req, res) => handleRoute(req, res, service, 'POST', true),
    providers: (req, res) => handleProvidersRoute(req, res, service),
  };
}

/**
 * Serve the provider registry: method and same-origin gates, then metadata.
 * No key material is ever included — only variable names and URLs.
 * @param {import('node:http').IncomingMessage} req - request.
 * @param {import('node:http').ServerResponse} res - response.
 * @returns {void}
 */
export function handleProvidersRoute(req, res, registry = null) {
  if (req.method !== 'GET') {
    respond(res, 405, { ok: false, error: { code: 'method-not-allowed', message: 'GET required' } }, { Allow: 'GET' });
    return;
  }
  if (!sameOrigin(req)) {
    respond(res, 403, {
      ok: false,
      error: { code: 'cross-origin', message: 'cross-origin request rejected: Origin host does not match the request host' },
    });
    return;
  }
  const providers = listProviders().map((provider) => {
    const icon = Object.prototype.hasOwnProperty.call(PROVIDERS, provider.id) ? PROVIDERS[provider.id].icon : undefined;
    return {
      ...provider,
      available: registry !== null && typeof registry.isAvailable === 'function'
        ? registry.isAvailable(provider.id)
        : false,
      icon: icon === undefined ? null : `${routes.icon}?provider=${encodeURIComponent(provider.id)}`,
      monoIcon: icon !== undefined && icon.mono === true,
    };
  });
  const fallback = registry !== null && typeof registry.defaultProvider === 'string' ? registry.defaultProvider : DEFAULT_PROVIDER;
  respond(res, 200, { ok: true, default: fallback, providers });
}

/** Bundled logo bytes, read once per provider and served from memory. */
const iconCache = new Map();

/**
 * Serve one provider logo as bundled bytes. The client renders a mono glyph as
 * a mask so it follows the text color, and everything else as an `<img>`.
 * @param {import('node:http').IncomingMessage} req - request carrying `?provider=`.
 * @param {import('node:http').ServerResponse} res - response sink.
 */
export function handleIconRoute(req, res) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    respond(res, 405, { ok: false, error: { code: 'method-not-allowed', message: 'GET required' } }, { Allow: 'GET' });
    return;
  }
  if (!sameOrigin(req)) {
    respond(res, 403, {
      ok: false,
      error: { code: 'cross-origin', message: 'cross-origin request rejected: Origin host does not match the request host' },
    });
    return;
  }
  const id = providerFromUrl(req);
  const provider = id !== null && Object.prototype.hasOwnProperty.call(PROVIDERS, id) ? PROVIDERS[id] : null;
  if (provider === null || provider.icon === undefined) {
    respond(res, 404, { ok: false, error: { code: 'unknown-provider', message: 'unknown provider' } });
    return;
  }
  let cached = iconCache.get(id);
  if (cached === undefined) {
    try {
      cached = readFileSync(new URL(`../${provider.icon.path}`, import.meta.url));
    } catch {
      respond(res, 404, { ok: false, error: { code: 'icon-unavailable', message: 'bundled icon is missing' } });
      return;
    }
    iconCache.set(id, cached);
  }
  res.writeHead(200, {
    'Content-Type': provider.icon.type,
    'Content-Length': cached.length,
    'Cache-Control': 'public, max-age=86400',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(req.method === 'HEAD' ? undefined : cached);
}
