/**
 * Host-side tests for dsh-usage-meter (contract: docs/providers/opencode-go.md v1).
 * Run with: node --test tests/host.test.mjs
 */

import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  BUCKET_LABELS,
  BUCKET_ORDER,
  BUCKET_SHARES,
  DEFAULT_API_KEY_ENV,
  HTTP_STATUS_BY_CODE,
  MAX_BODY_BYTES,
  PLAN_MONTHLY_USD,
  USAGE_URL,
  createRouteHandlers,
  handleIconRoute,
  createUsageService,
  errorMessage,
  fetchUsage,
  normalizeUsage,
  resolveEndpoint,
  resolveKey,
  resolvePlan,
  routes,
} from '../lib/usage.mjs';

/** Read one upstream-shaped fixture. */
function fixture(name) {
  return JSON.parse(readFileSync(new URL(`../fixtures/${name}`, import.meta.url), 'utf8'));
}

/** Build a fetch Response stand-in with a real `get` header reader. */
function response(status, body, headers = {}) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return {
    status,
    headers: { get: (name) => headers[String(name).toLowerCase()] ?? null },
    text: async () => text,
  };
}

/** File reader over an in-memory map; absent paths throw ENOENT. */
function reader(files) {
  return (path) => {
    if (!Object.hasOwn(files, path)) {
      const error = new Error(`ENOENT: ${path}`);
      error.code = 'ENOENT';
      throw error;
    }
    return files[path];
  };
}

/** Fetch stub that answers every call with one response. */
function fixedFetch(payload, counters = { calls: 0 }) {
  const stub = async (url, options) => {
    counters.calls += 1;
    counters.last = { url, options };
    return typeof payload === 'function' ? payload(url, options) : payload;
  };
  stub.counters = counters;
  return stub;
}

// ---------------------------------------------------------------------------
// 1. Key resolution chain
// ---------------------------------------------------------------------------

test('resolveKey: env wins over every later source', () => {
  const files = {
    '/proc/1/environ': 'OPENCODE_GO_API_KEY=proc-key',
    '/auth.json': JSON.stringify({ 'opencode-go': { key: 'file-key' } }),
  };
  assert.deepEqual(
    resolveKey({ env: { OPENCODE_GO_API_KEY: '  env-key  ' }, readFile: reader(files), authFilePath: '/auth.json' }),
    { key: 'env-key', source: 'env' },
  );
});

test('resolveKey: blank env falls through to /proc/1/environ', () => {
  const files = { '/proc/1/environ': 'A=1\0OPENCODE_GO_API_KEY=proc-key\0B=2' };
  assert.deepEqual(
    resolveKey({ env: { OPENCODE_GO_API_KEY: '   ' }, readFile: reader(files), authFilePath: '/auth.json' }),
    { key: 'proc-key', source: 'proc1-environ' },
  );
});

test('resolveKey: auth.json entry reads key → token → access_token, and string entries', () => {
  for (const [entry, expected] of [
    [{ key: 'from-key' }, 'from-key'],
    [{ token: 'from-token' }, 'from-token'],
    [{ access_token: 'from-access' }, 'from-access'],
    ['literal-entry', 'literal-entry'],
    [{ key: '', token: 'fallback-token' }, 'fallback-token'],
  ]) {
    const files = {
      '/proc/1/environ': 'PATH=/usr/bin',
      '/auth.json': JSON.stringify({ 'opencode-go': entry }),
    };
    assert.deepEqual(
      resolveKey({ env: {}, readFile: reader(files), authFilePath: '/auth.json' }),
      { key: expected, source: 'auth-file' },
    );
  }
});

test('resolveKey: unreadable auth.json falls through to OPENCODE_AUTH_CONTENT', () => {
  const env = { OPENCODE_AUTH_CONTENT: JSON.stringify({ 'opencode-go': { access_token: 'content-key' } }) };
  assert.deepEqual(
    resolveKey({ env, readFile: () => { throw new Error('ENOENT'); } }),
    { key: 'content-key', source: 'auth-content' },
  );
});

test('resolveKey: nothing configured → { missing: true }, never throws', () => {
  assert.deepEqual(
    resolveKey({ env: {}, readFile: () => { throw new Error('EPERM'); } }),
    { missing: true },
  );
});

test('resolveKey: default auth path honors XDG_DATA_HOME and falls back to ~/.local/share', () => {
  const seen = [];
  const readFile = (path) => {
    seen.push(path);
    throw new Error('ENOENT');
  };
  resolveKey({ env: { XDG_DATA_HOME: '/xdg' }, readFile, homeDir: '/home/u' });
  resolveKey({ env: {}, readFile, homeDir: '/home/u' });
  assert.ok(seen.includes('/xdg/opencode/auth.json'));
  assert.ok(seen.includes('/home/u/.local/share/opencode/auth.json'));
});

// ---------------------------------------------------------------------------
// 2. Upstream call
// ---------------------------------------------------------------------------

test('fetchUsage: GET with bearer auth and accept header, parses JSON body', async () => {
  const fetchImpl = fixedFetch(response(200, fixture('usage-ok.json')));
  const result = await fetchUsage({ key: 'test-key', fetchImpl });
  assert.equal(result.ok, true);
  assert.equal(result.body.usage.weekly.percent, 12);
  assert.equal(fetchImpl.counters.last.url, 'https://opencode.ai/zen/go/v1/usage');
  assert.equal(fetchImpl.counters.last.options.method, 'GET');
  assert.equal(fetchImpl.counters.last.options.headers.authorization, 'Bearer test-key');
  assert.equal(fetchImpl.counters.last.options.headers.accept, 'application/json');
});

test('fetchUsage: status matrix maps 401/403/429/500 and never retries', async () => {
  const cases = [
    [401, fixture('error-401.json'), {}, 'upstream-401'],
    [403, fixture('error-403.json'), {}, 'upstream-403'],
    [429, { error: { message: 'slow down' } }, { 'retry-after': '7' }, 'upstream-429'],
    [500, { error: { message: 'boom' } }, {}, 'upstream-error'],
    [418, 'teapot', {}, 'upstream-error'],
  ];
  for (const [status, body, headers, code] of cases) {
    const fetchImpl = fixedFetch(response(status, body, headers));
    const result = await fetchUsage({ key: 'test-key', fetchImpl });
    assert.equal(result.ok, false, `status ${status}`);
    assert.equal(result.code, code, `status ${status}`);
    assert.equal(fetchImpl.counters.calls, 1, `status ${status} must not retry`);
    if (status === 429) assert.equal(result.retryAfterSeconds, 7);
  }
});

test('fetchUsage: network failure is upstream-error, non-JSON 200 is invalid-payload', async () => {
  const rejected = await fetchUsage({ key: 'k', fetchImpl: async () => { throw new Error('ECONNREFUSED'); } });
  assert.equal(rejected.code, 'upstream-error');
  assert.match(rejected.detail, /ECONNREFUSED/);

  const garbage = await fetchUsage({ key: 'k', fetchImpl: fixedFetch(response(200, 'not-json')) });
  assert.equal(garbage.code, 'invalid-payload');
});

test('fetchUsage: an 8s-class timeout aborts into the timeout code', async () => {
  const fetchImpl = (url, options) => new Promise((resolve, reject) => {
    options.signal.addEventListener('abort', () => {
      reject(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }));
    });
  });
  const result = await fetchUsage({ key: 'k', fetchImpl, timeoutMs: 15 });
  assert.equal(result.code, 'timeout');
});

// ---------------------------------------------------------------------------
// 3. Normalization and plan tiers
// ---------------------------------------------------------------------------

test('resolveEndpoint: official URL by default, http(s) overrides only', () => {
  assert.equal(resolveEndpoint(undefined), 'https://opencode.ai/zen/go/v1/usage');
  assert.equal(resolveEndpoint('   '), 'https://opencode.ai/zen/go/v1/usage');
  assert.equal(resolveEndpoint('ftp://example.test/usage'), 'https://opencode.ai/zen/go/v1/usage');
  assert.equal(resolveEndpoint('not a url'), 'https://opencode.ai/zen/go/v1/usage');
  assert.equal(resolveEndpoint('http://127.0.0.1:9999/usage'), 'http://127.0.0.1:9999/usage');
  assert.equal(resolveEndpoint(' https://proxy.example.test/usage '), 'https://proxy.example.test/usage');
});

test('fetchUsage: a configured endpoint replaces the official URL', async () => {
  const seen = [];
  const fetchImpl = async (url) => {
    seen.push(String(url));
    return response(200, fixture('usage-ok.json'));
  };
  await fetchUsage({ key: 'k', fetchImpl, endpoint: 'http://127.0.0.1:9999/usage' });
  assert.deepEqual(seen, ['http://127.0.0.1:9999/usage']);
});

test('service: config.endpoint reaches the single upstream call', async () => {
  const seen = [];
  const service = createUsageService({
    config: { endpoint: 'http://127.0.0.1:9999/custom', plan: 'go' },
    env: { OPENCODE_GO_API_KEY: 'sk-test-endpoint' },
    readFile: () => { throw new Error('ENOENT'); },
    fetchImpl: async (url) => {
      seen.push(String(url));
      return response(200, fixture('usage-ok.json'));
    },
  });
  const snapshot = await service.getUsage();
  assert.equal(snapshot.ok, true);
  assert.deepEqual(seen, ['http://127.0.0.1:9999/custom']);
});

test('normalizeUsage: fixture usage-ok yields 2 / 4.4 / 7.5 USD for plan go', () => {
  const snapshot = normalizeUsage(fixture('usage-ok.json'), {
    planTier: 'go',
    key: { found: true, source: 'proc1-environ' },
    fetchedAt: '2026-12-11T13:30:44.000Z',
  });
  assert.equal(snapshot.ok, true);
  assert.equal(snapshot.partial, false);
  assert.equal(snapshot.stale, false);
  assert.equal(snapshot.error, null);
  assert.deepEqual(snapshot.plan, { tier: 'go', monthlyUsd: 10 });
  assert.deepEqual(snapshot.buckets.map((bucket) => bucket.id), BUCKET_ORDER);
  assert.deepEqual(snapshot.buckets.map((bucket) => bucket.percent), [0, 12, 25]);
  assert.deepEqual(snapshot.buckets.map((bucket) => bucket.remainingUsd), [2, 4.4, 7.5]);
  assert.deepEqual(snapshot.buckets.map((bucket) => bucket.label), ['5 小时', '本周', '本月']);
  assert.deepEqual(snapshot.key, { found: true, source: 'proc1-environ' });
  assert.equal(snapshot.fetchedAt, '2026-12-11T13:30:44.000Z');
});

test('normalizeUsage: plan tiers come from the table, never from config overrides', () => {
  const plus = normalizeUsage(fixture('usage-ok.json'), { planTier: 'go-plus', monthlyUsd: 999 });
  assert.deepEqual(plus.plan, { tier: 'go-plus', monthlyUsd: 40 });
  assert.deepEqual(plus.buckets.map((bucket) => bucket.remainingUsd), [8, 17.6, 30]);

  const teams = normalizeUsage(fixture('usage-ok.json'), { planTier: 'go-teams' });
  assert.deepEqual(teams.plan, { tier: 'go-teams', monthlyUsd: 20 });
  assert.deepEqual(teams.buckets.map((bucket) => bucket.remainingUsd), [4, 8.8, 15]);

  assert.deepEqual(normalizeUsage(fixture('usage-ok.json'), { planTier: 'nope' }).plan, { tier: 'go', monthlyUsd: 10 });
});

test('normalizeUsage: partial payload keeps placeholders and rate-limited state', () => {
  const snapshot = normalizeUsage(fixture('usage-partial.json'), {
    planTier: 'go',
    key: { found: true, source: 'auth-file' },
    fetchedAt: '2026-12-11T13:30:44.000Z',
  });
  assert.equal(snapshot.ok, false);
  assert.equal(snapshot.partial, true);
  assert.equal(snapshot.buckets[0].percent, 45);
  assert.equal(snapshot.buckets[0].remainingUsd, 1.1);
  assert.equal(snapshot.buckets[1].status, 'rate-limited');
  assert.equal(snapshot.buckets[1].remainingUsd, 0);
  assert.deepEqual(snapshot.buckets[2], {
    id: 'monthly',
    label: '本月',
    percent: null,
    status: 'unknown',
    resetsAt: null,
    remainingUsd: null,
  });
});

test('normalizeUsage: unusable payloads return null, partially bad buckets become placeholders', () => {
  assert.equal(normalizeUsage(null), null);
  assert.equal(normalizeUsage({}), null);
  assert.equal(normalizeUsage({ usage: {} }), null);
  assert.equal(normalizeUsage({ usage: 'nope' }), null);
  assert.equal(normalizeUsage({
    usage: {
      rolling: { status: 'ok', percent: 'zero', resetsAt: '2026-12-11T18:30:00.000Z' },
      weekly: { status: 'ok', percent: 101, resetsAt: '2026-12-14T00:00:00.000Z' },
      monthly: { status: 'weird', percent: 50, resetsAt: '2027-01-01T00:00:00.000Z' },
    },
  }), null, 'all three unparseable → invalid payload');

  const oneBad = normalizeUsage({
    usage: {
      rolling: { status: 'ok', percent: 12.5, resetsAt: '2026-12-11T18:30:00.000Z' },
      weekly: { status: 'ok', percent: 12, resetsAt: 'not-a-date' },
      monthly: { status: 'ok', percent: 25, resetsAt: '2027-01-01T00:00:00.000Z' },
    },
  });
  assert.equal(oneBad.partial, true);
  assert.equal(oneBad.ok, false);
  assert.deepEqual(oneBad.buckets[0].percent, null);
  assert.deepEqual(oneBad.buckets[1].resetsAt, null);
  assert.equal(oneBad.buckets[2].percent, 25);
  assert.equal(oneBad.buckets[2].remainingUsd, 7.5);
});

test('errorMessage: fixed copy plus the 429 retry suffix', () => {
  assert.equal(errorMessage('no-key'), '未找到 OpenCode Go 密钥，请设置 OPENCODE_GO_API_KEY');
  assert.equal(errorMessage('upstream-429'), '请求过于频繁，请稍后重试');
  assert.equal(errorMessage('upstream-429', 12), '请求过于频繁，请稍后重试（约 12 秒后重试）');
  assert.deepEqual(HTTP_STATUS_BY_CODE, {
    'no-key': 200,
    'upstream-401': 401,
    'upstream-403': 403,
    'upstream-429': 429,
    timeout: 504,
    'upstream-error': 502,
    'invalid-payload': 502,
  });
});

// ---------------------------------------------------------------------------
// 4. Service: cache, in-flight sharing, stale fallback, key hygiene
// ---------------------------------------------------------------------------

/** Build a service over a controllable clock and fetch counter. */
function serviceWith(payload, { config = {}, env = { OPENCODE_GO_API_KEY: 'sk-live-UNIQUE-TEST-9f3a' }, readFile, logger } = {}) {
  const clock = { now: 1_000_000 };
  const fetchImpl = typeof payload === 'function'
    ? payload
    : fixedFetch(typeof payload === 'function' ? payload : response(200, payload));
  const service = createUsageService({
    config: { plan: 'go', refreshMs: 60_000, ...config },
    env,
    fetchImpl,
    readFile: readFile ?? (() => { throw new Error('ENOENT'); }),
    now: () => clock.now,
    logger: logger ?? { warn() {} },
  });
  return { service, clock, fetchImpl };
}

test('service: one upstream call inside the TTL, a new call after it expires', async () => {
  const { service, clock, fetchImpl } = serviceWith(fixture('usage-ok.json'));
  const first = await service.getUsage();
  const second = await service.getUsage();
  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  assert.equal(fetchImpl.counters.calls, 1);
  clock.now += 30_000;
  await service.getUsage();
  assert.equal(fetchImpl.counters.calls, 1);
  clock.now += 31_000;
  await service.getUsage();
  assert.equal(fetchImpl.counters.calls, 2);
});

test('service: concurrent requests share one in-flight call', async () => {
  const { service, fetchImpl } = serviceWith(fixture('usage-ok.json'));
  const [a, b] = await Promise.all([service.getUsage(), service.getUsage()]);
  assert.equal(fetchImpl.counters.calls, 1);
  assert.equal(a.ok, true);
  assert.deepEqual(a, b);
});

test('service: refresh forces an upstream call despite a fresh cache', async () => {
  const { service, fetchImpl } = serviceWith(fixture('usage-ok.json'));
  await service.getUsage();
  await service.getUsage({ force: true });
  assert.equal(fetchImpl.counters.calls, 2);
});

test('service: failure with a cache returns stale buckets; failure without one returns none', async () => {
  let fail = false;
  const fetchImpl = async () => (fail ? response(500, { error: { message: 'boom' } }) : response(200, fixture('usage-ok.json')));
  const { service } = serviceWith(fetchImpl);
  const healthy = await service.getUsage();
  fail = true;
  const stale = await service.getUsage({ force: true });
  assert.equal(stale.ok, false);
  assert.equal(stale.stale, true);
  assert.equal(stale.error.code, 'upstream-error');
  assert.equal(stale.fetchedAt, healthy.fetchedAt);
  assert.deepEqual(stale.buckets, healthy.buckets);

  const empty = serviceWith(async () => response(503, 'down'));
  const noCache = await empty.service.getUsage();
  assert.equal(noCache.stale, false);
  assert.deepEqual(noCache.buckets, []);
  assert.equal(noCache.error.code, 'upstream-error');
});

test('service: no key means no upstream call and a 200-class error snapshot', async () => {
  const { service, fetchImpl } = serviceWith(fixture('usage-ok.json'), { env: {} });
  const snapshot = await service.getUsage();
  assert.equal(fetchImpl.counters.calls, 0);
  assert.equal(snapshot.error.code, 'no-key');
  assert.deepEqual(snapshot.key, { found: false, source: null });
  assert.deepEqual(snapshot.buckets, []);
  assert.ok(!Number.isNaN(Date.parse(snapshot.fetchedAt)));
});

test('service: the key never appears in snapshots or logs', async () => {
  const logs = [];
  const key = 'sk-live-UNIQUE-TEST-9f3a';
  for (const payload of [
    async () => response(200, fixture('usage-ok.json')),
    async () => response(401, fixture('error-401.json')),
    async () => response(500, { error: { message: 'boom' } }),
  ]) {
    const { service } = serviceWith(payload, { logger: { warn: (line) => logs.push(line) } });
    const snapshot = await service.getUsage();
    assert.ok(!JSON.stringify(snapshot).includes(key));
    assert.ok(!JSON.stringify(logs).includes(key));
  }
});

// ---------------------------------------------------------------------------
// 5. Route glue: method, origin, body budget, HTTP matrix
// ---------------------------------------------------------------------------

/** Collect a binary response without decoding it as JSON. */
function binaryRes() {
  const out = { status: 0, headers: null, raw: null };
  return {
    out,
    writeHead(status, headers) { out.status = status; out.headers = headers; },
    end(payload) { out.raw = payload; },
  };
}

/** Build a GET request for the icon route. */
function iconReq(query, { method = 'GET', origin } = {}) {
  return { method, url: `/api/dsh-usage-meter/icon${query}`, headers: { host: 'dsh.cationapp.com', ...(origin === undefined ? {} : { origin }) } };
}

test('icon route: serves each bundled logo with its own content type', () => {
  const png = binaryRes();
  handleIconRoute(iconReq('?provider=minimax'), png);
  assert.equal(png.out.status, 200);
  assert.equal(png.out.headers['Content-Type'], 'image/png');
  assert.ok(png.out.raw.length > 500);
  assert.deepEqual([...png.out.raw.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

  const svg = binaryRes();
  handleIconRoute(iconReq('?provider=opencode-go'), svg);
  assert.equal(svg.out.status, 200);
  assert.equal(svg.out.headers['Content-Type'], 'image/svg+xml');
  assert.match(svg.out.raw.toString('utf8'), /<svg/);
});

test('icon route: rejects unknown providers, wrong methods, and cross-origin calls', () => {
  const unknown = binaryRes();
  handleIconRoute(iconReq('?provider=nope'), unknown);
  assert.equal(unknown.out.status, 404);

  const missing = binaryRes();
  handleIconRoute(iconReq(''), missing);
  assert.equal(missing.out.status, 404);

  const post = binaryRes();
  handleIconRoute(iconReq('?provider=minimax', { method: 'POST' }), post);
  assert.equal(post.out.status, 405);

  const cross = binaryRes();
  handleIconRoute(iconReq('?provider=minimax', { origin: 'https://evil.example' }), cross);
  assert.equal(cross.out.status, 403);

  const head = binaryRes();
  handleIconRoute(iconReq('?provider=minimax', { method: 'HEAD' }), head);
  assert.equal(head.out.status, 200);
  assert.equal(head.out.raw, undefined);
});

/** Collect one fake ServerResponse. */
function fakeRes() {
  const out = { status: 0, headers: null, body: null, raw: null };
  return {
    out,
    writeHead(status, headers) {
      out.status = status;
      out.headers = headers;
    },
    end(payload) {
      out.raw = payload;
      out.body = JSON.parse(payload);
    },
  };
}

/** Build a fake IncomingMessage that ends on the next microtask. */
function fakeReq(method, { origin, host = 'dsh.cationapp.com', body } = {}) {
  const req = new EventEmitter();
  req.method = method;
  req.headers = { host };
  if (origin !== undefined) req.headers.origin = origin;
  req.readableEnded = false;
  queueMicrotask(() => {
    if (body !== undefined) req.emit('data', body);
    req.emit('end');
  });
  return req;
}

/** Await one handler and return its captured response. */
async function invoke(handler, req) {
  const res = fakeRes();
  await handler(req, res);
  return res.out;
}

/** Build a service whose upstream behaves per the given status. */
function routeService({ status = 200, body = fixture('usage-ok.json'), headers = {}, env = { OPENCODE_GO_API_KEY: 'sk-live-UNIQUE-TEST-9f3a' }, config = {} } = {}) {
  const fetchImpl = async () => response(status, body, headers);
  return createUsageService({
    config: { plan: 'go', ...config },
    env,
    fetchImpl,
    readFile: () => { throw new Error('ENOENT'); },
    logger: { warn() {} },
  });
}

test('routes: fixed paths and one exact registration each', async () => {
  assert.deepEqual(routes, {
    usage: '/api/dsh-usage-meter/usage',
    refresh: '/api/dsh-usage-meter/refresh',
    providers: '/api/dsh-usage-meter/providers',
    icon: '/api/dsh-usage-meter/icon',
  });

  const plugin = await import('../index.js');
  assert.equal(plugin.name, 'usage-meter');
  const registered = [];
  const webCtx = {
    webServer: { register: (row) => { registered.push(row); return () => {}; } },
    effect: (fn) => fn(),
  };
  const ctx = {
    inject: (services, fn) => { assert.deepEqual(services, ['webServer']); return fn(webCtx); },
  };
  plugin.apply(ctx, {});
  assert.deepEqual(registered.map((row) => row.path), [routes.usage, routes.refresh, routes.providers, routes.icon]);
  assert.ok(registered.every((row) => row.kind === 'exact' && typeof row.handler === 'function'));
});

test('routes: each error code carries its contract HTTP status', async () => {
  const handlers = (options) => createRouteHandlers(routeService(options));
  const cases = [
    [{ env: {} }, 200, 'no-key'],
    [{ status: 401, body: fixture('error-401.json') }, 401, 'upstream-401'],
    [{ status: 403, body: fixture('error-403.json') }, 403, 'upstream-403'],
    [{ status: 429, body: { error: { message: 'slow' } }, headers: { 'retry-after': '9' } }, 429, 'upstream-429'],
    [{ status: 500, body: 'down' }, 502, 'upstream-error'],
    [{ status: 200, body: 'not-json' }, 502, 'invalid-payload'],
    [{ status: 200, body: { usage: {} } }, 502, 'invalid-payload'],
  ];
  for (const [options, status, code] of cases) {
    const out = await invoke(handlers(options).usage, fakeReq('GET'));
    assert.equal(out.status, status, code);
    assert.equal(out.body.ok, false, code);
    assert.equal(out.body.error.code, code);
    assert.equal(out.headers['Cache-Control'], 'no-store');
    assert.match(out.headers['Content-Type'], /^application\/json/);
  }

  const timedOut = createRouteHandlers(createUsageService({
    config: { timeoutMs: 15 },
    env: { OPENCODE_GO_API_KEY: 'k' },
    fetchImpl: (url, options) => new Promise((resolve, reject) => {
      options.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
    }),
    readFile: () => { throw new Error('ENOENT'); },
    logger: { warn() {} },
  }));
  const out = await invoke(timedOut.usage, fakeReq('GET'));
  assert.equal(out.status, 504);
  assert.equal(out.body.error.code, 'timeout');
});

test('routes: method mismatch is 405 with an Allow header', async () => {
  const handlers = createRouteHandlers(routeService());
  const usagePost = await invoke(handlers.usage, fakeReq('POST'));
  assert.equal(usagePost.status, 405);
  assert.equal(usagePost.headers.Allow, 'GET');
  const refreshGet = await invoke(handlers.refresh, fakeReq('GET'));
  assert.equal(refreshGet.status, 405);
  assert.equal(refreshGet.headers.Allow, 'POST');
});

test('routes: a cross-origin Origin is rejected with 403', async () => {
  const handlers = createRouteHandlers(routeService());
  for (const method of ['GET', 'POST']) {
    const out = await invoke(method === 'GET' ? handlers.usage : handlers.refresh, fakeReq(method, { origin: 'https://evil.example' }));
    assert.equal(out.status, 403);
    assert.equal(out.body.error.code, 'cross-origin');
  }
  const allowed = await invoke(handlers.usage, fakeReq('GET', { origin: 'https://dsh.cationapp.com' }));
  assert.equal(allowed.status, 200);
});

test('routes: refresh accepts a small body and rejects one over the 4 KB budget', async () => {
  const handlers = createRouteHandlers(routeService());
  const ok = await invoke(handlers.refresh, fakeReq('POST', { body: '{}' }));
  assert.equal(ok.status, 200);
  assert.equal(ok.body.ok, true);

  const big = await invoke(handlers.refresh, fakeReq('POST', { body: 'x'.repeat(MAX_BODY_BYTES + 1) }));
  assert.equal(big.status, 413);
  assert.equal(big.body.error.code, 'payload-too-large');
});

test('routes: success body matches the contract snapshot and never leaks the key', async () => {
  const out = await invoke(createRouteHandlers(routeService()).usage, fakeReq('GET'));
  assert.equal(out.status, 200);
  assert.equal(out.body.ok, true);
  assert.deepEqual(out.body.buckets.map((bucket) => bucket.remainingUsd), [2, 4.4, 7.5]);
  assert.equal(out.body.key.source, 'env');
  assert.ok(!out.raw.includes('sk-live-UNIQUE-TEST-9f3a'));
});

test('providers: registry route serves metadata, gates method and origin', async () => {
  const handlers = createRouteHandlers(routeService());
  const out = await invoke(handlers.providers, fakeReq('GET'));
  assert.equal(out.status, 200);
  assert.equal(out.body.ok, true);
  assert.equal(out.body.default, 'opencode-go');
  const [provider] = out.body.providers;
  assert.equal(provider.id, 'opencode-go');
  assert.equal(provider.label, 'OpenCode Go');
  assert.equal(provider.implemented, true);
  assert.deepEqual(Object.keys(provider.plans), ['go', 'go-plus', 'go-teams']);
  assert.deepEqual(provider.buckets.map((bucket) => bucket.id), ['rolling', 'weekly', 'monthly']);
  assert.ok(!out.raw.includes('sk-live-UNIQUE-TEST-9f3a'));

  const post = await invoke(handlers.providers, fakeReq('POST'));
  assert.equal(post.status, 405);
  assert.equal(post.headers.Allow, 'GET');
  const cross = await invoke(handlers.providers, fakeReq('GET', { origin: 'https://evil.example' }));
  assert.equal(cross.status, 403);
  assert.equal(cross.body.error.code, 'cross-origin');
});

test('providers: registry metadata agrees with the implementation', async () => {
  const { PROVIDERS } = await import('../lib/providers.mjs');
  const provider = PROVIDERS['opencode-go'];
  assert.equal(provider.endpoint, USAGE_URL);
  assert.equal(provider.apiKeyEnv, DEFAULT_API_KEY_ENV);
  assert.deepEqual(provider.buckets.map((bucket) => bucket.id), BUCKET_ORDER);
  assert.deepEqual(Object.fromEntries(provider.buckets.map((bucket) => [bucket.id, bucket.label])), BUCKET_LABELS);
  assert.deepEqual(Object.fromEntries(provider.buckets.map((bucket) => [bucket.id, bucket.share])), BUCKET_SHARES);
  assert.deepEqual(
    Object.fromEntries(Object.entries(provider.plans).map(([tier, plan]) => [tier, plan.monthlyUsd])),
    PLAN_MONTHLY_USD,
  );
  assert.deepEqual(resolvePlan(undefined), {
    tier: provider.defaultPlan,
    monthlyUsd: provider.plans[provider.defaultPlan].monthlyUsd,
  });
});

test('config: an unknown provider id falls back to the default provider', async () => {
  const out = await invoke(createRouteHandlers(routeService({ config: { provider: 'nope' } })).usage, fakeReq('GET'));
  assert.equal(out.status, 200);
  assert.equal(out.body.ok, true);
  assert.equal(out.body.plan.tier, 'go');
});
