/**
 * Independent Host verification for dsh-usage-meter (task t5).
 *
 * This file is a verifier artifact: it drives the shipped Host half through its
 * public exports only (`index.js` / `lib/usage.mjs`) and deliberately does not
 * import helpers from `tests/host.test.mjs`. Nothing here changes the
 * implementation.
 *
 * Scope:
 *   1. real upstream: GET https://opencode.ai/zen/go/v1/usage with the key from
 *      /proc/1/environ, recording status + per-bucket status/percent/resetsAt;
 *   2. route behavior with fake req/res: success snapshot, cross-origin 403,
 *      PUT 405 + Allow, cleared-env no-key 200, oversize body 413;
 *   3. cache TTL and in-flight coalescing (fetchImpl call count);
 *   4. stale fallback semantics (cache + failure, failure without cache);
 *   5. key hygiene: no key material in any response body, none on disk.
 *
 * Run: cd dsh-usage-meter && node --test tests/verify-host.mjs
 *
 * The API key is never printed. Only its length and non-secret booleans are
 * reported; the 8-character prefix is used solely as an in-process grep needle.
 */

import { EventEmitter } from 'node:events';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  BUCKET_ORDER,
  MAX_BODY_BYTES,
  USAGE_URL,
  createRouteHandlers,
  createUsageService,
  normalizeUsage,
  resolveKey,
  routes,
} from '../lib/usage.mjs';

const BUNDLE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PROC1_ENVIRON = '/proc/1/environ';
const KEY_NAME = 'OPENCODE_GO_API_KEY';

// ---------------------------------------------------------------------------
// Helpers (independent of tests/host.test.mjs)
// ---------------------------------------------------------------------------

/**
 * Read the API key straight out of PID 1's environment, the same read-only
 * source the Host half uses as chain step 2. Parsing is deliberately
 * re-implemented here so the verification does not trust the code under test.
 * @returns {{ key: string, length: number } | { missing: true, reason: string }} probe.
 */
function readProc1Key() {
  let raw;
  try {
    raw = readFileSync(PROC1_ENVIRON, 'latin1');
  } catch (error) {
    return { missing: true, reason: `cannot read ${PROC1_ENVIRON}: ${error?.code ?? error?.name}` };
  }
  const prefix = `${KEY_NAME}=`;
  for (const entry of raw.split('\0')) {
    if (!entry.startsWith(prefix)) continue;
    const value = entry.slice(prefix.length).trim();
    if (value !== '') return { key: value, length: value.length };
  }
  return { missing: true, reason: `${KEY_NAME} is not present in ${PROC1_ENVIRON}` };
}

/** Build a fetch-Response stand-in with a real header reader. */
function jsonResponse(status, body, headers = {}) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return {
    status,
    headers: { get: (name) => headers[String(name).toLowerCase()] ?? null },
    text: async () => text,
  };
}

/** Fixture reader for offline route tests (real upstream body preferred). */
function fixture(name) {
  return JSON.parse(readFileSync(join(BUNDLE_ROOT, 'fixtures', name), 'utf8'));
}

/** File reader over an in-memory map; absent paths throw ENOENT. */
function memoryReader(files = {}) {
  return (path) => {
    if (!Object.hasOwn(files, path)) {
      const error = new Error(`ENOENT: ${path}`);
      error.code = 'ENOENT';
      throw error;
    }
    return files[path];
  };
}

/** Minimal ServerResponse capture. */
function fakeResponse() {
  const record = { status: 0, headers: {}, text: '', body: null };
  return {
    record,
    writeHead(status, headers = {}) {
      record.status = status;
      record.headers = { ...headers };
    },
    end(payload = '') {
      record.text = String(payload);
      try {
        record.body = JSON.parse(record.text);
      } catch {
        record.body = null;
      }
    },
  };
}

/**
 * Minimal IncomingMessage. Body events fire on the next macrotask so POST
 * handlers can attach listeners first; GET does not drain the body.
 */
function fakeRequest(method, { origin, host = 'dsh.cationapp.com', body } = {}) {
  const req = new EventEmitter();
  req.method = method;
  req.headers = { host };
  if (origin !== undefined) req.headers.origin = origin;
  req.readableEnded = false;
  setImmediate(() => {
    if (body !== undefined) req.emit('data', body);
    req.emit('end');
  });
  return req;
}

/** Await one route handler and return its captured response record. */
async function invoke(handler, req) {
  const res = fakeResponse();
  await handler(req, res);
  return res.record;
}

/** Service builder for route tests; `readFile` always reports absent files. */
function makeService({ fetchImpl, env, config = {}, now } = {}) {
  return createUsageService({
    config: { plan: 'go', refreshMs: 60_000, ...config },
    env: env ?? { [KEY_NAME]: 'verify-route-key-not-a-real-secret' },
    fetchImpl,
    readFile: memoryReader(),
    logger: { warn() {} },
    ...(now === undefined ? {} : { now }),
  });
}

/** Recursively list regular files under the bundle, skipping VCS/vendor trees. */
function walkFiles(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(path, out);
    else if (entry.isFile()) out.push(path);
  }
  return out;
}

/** Remaining USD per the contract formula, computed independently. */
function expectedRemaining(monthlyUsd, share, percent) {
  return Math.round(monthlyUsd * share * (1 - percent / 100) * 100) / 100;
}

// ---------------------------------------------------------------------------
// Shared real-upstream probe (runs at most once per test file)
// ---------------------------------------------------------------------------

let realUpstreamPromise = null;

/**
 * Perform the real upstream call once and keep the parsed body for later
 * route tests, so the handler path is exercised against today's real payload
 * without a second network call.
 * @returns {Promise<object>} probe result.
 */
function probeRealUpstream() {
  const found = readProc1Key();
  if (found.missing) return Promise.resolve({ missing: true, reason: found.reason });
  return (async () => {
    const startedAt = Date.now();
    let response;
    try {
      response = await fetch(USAGE_URL, {
        method: 'GET',
        headers: { authorization: `Bearer ${found.key}`, accept: 'application/json' },
        signal: AbortSignal.timeout(20_000),
      });
    } catch (error) {
      return {
        missing: false,
        key: found.key,
        keyLength: found.length,
        transportError: { name: error?.name, message: error?.message },
        elapsedMs: Date.now() - startedAt,
      };
    }
    const text = await response.text();
    const elapsedMs = Date.now() - startedAt;
    let body = null;
    try {
      body = JSON.parse(text);
    } catch {
      body = null;
    }
    return {
      missing: false,
      key: found.key,
      keyLength: found.length,
      status: response.status,
      elapsedMs,
      bytes: Buffer.byteLength(text),
      body,
      text,
      containsKey: text.includes(found.key),
    };
  })();
}

/** Lazily start the single real upstream probe. */
function getRealUpstream() {
  if (realUpstreamPromise === null) realUpstreamPromise = probeRealUpstream();
  return realUpstreamPromise;
}

/** Upstream-shaped payload for route tests: today's real body, else the fixture. */
async function routePayload() {
  const probe = await getRealUpstream();
  if (probe.missing !== true && probe.status === 200 && probe.body !== null) return probe.body;
  return fixture('usage-ok.json');
}

// ---------------------------------------------------------------------------
// 1. Real upstream
// ---------------------------------------------------------------------------

test('1. real upstream: PID 1 key reaches /zen/go/v1/usage and three buckets are recorded', async (t) => {
  const probe = await getRealUpstream();
  if (probe.missing === true) {
    t.skip(`real upstream not exercised: ${probe.reason}`);
    return;
  }

  assert.equal(probe.keyLength > 0, true, 'key is non-empty');
  if (probe.transportError !== undefined) {
    console.log(`[REAL-UPSTREAM] transport error name=${probe.transportError.name} message=${probe.transportError.message} elapsedMs=${probe.elapsedMs}`);
    assert.fail(`real upstream transport failure: ${probe.transportError.name}`);
  }

  console.log(`[REAL-UPSTREAM] url=${USAGE_URL} status=${probe.status} elapsedMs=${probe.elapsedMs} bytes=${probe.bytes} keyLength=${probe.keyLength} keyInBody=${probe.containsKey}`);
  assert.equal(probe.containsKey, false, 'upstream body must not echo the key');

  if (probe.status !== 200) {
    // A non-200 is a recorded fact, not a silent pass: keep the raw status and
    // any sanitized error text in the log, then fail so the deviation is visible.
    const excerpt = (probe.text ?? '').slice(0, 400).replace(/\s+/g, ' ');
    console.log(`[REAL-UPSTREAM] non-200 body(head)=${excerpt}`);
    assert.equal(typeof probe.status, 'number', 'status recorded for a non-200 answer');
    assert.fail(`real upstream answered HTTP ${probe.status}`);
  }

  const usage = probe.body?.usage;
  assert.ok(usage !== null && typeof usage === 'object', 'response carries a usage object');

  const recorded = {};
  for (const id of BUCKET_ORDER) {
    const bucket = usage[id];
    assert.ok(bucket !== null && typeof bucket === 'object', `${id} bucket present`);
    assert.ok(Number.isInteger(bucket.percent) && bucket.percent >= 0 && bucket.percent <= 100, `${id}.percent is an integer 0-100`);
    assert.match(String(bucket.resetsAt), /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/, `${id}.resetsAt is ISO 8601 UTC`);
    assert.ok(!Number.isNaN(Date.parse(bucket.resetsAt)), `${id}.resetsAt parses`);
    recorded[id] = { status: bucket.status, percent: bucket.percent, resetsAt: bucket.resetsAt };
  }
  console.log(`[REAL-UPSTREAM] buckets=${JSON.stringify(recorded)}`);

  // Normalization agrees with the raw payload and the plan table.
  const snapshot = normalizeUsage(probe.body, {
    planTier: 'go',
    key: { found: true, source: 'proc1-environ' },
    fetchedAt: new Date().toISOString(),
  });
  assert.ok(snapshot !== null, 'normalizeUsage accepts the real body');
  assert.equal(snapshot.ok, true);
  assert.equal(snapshot.partial, false);
  assert.deepEqual(snapshot.plan, { tier: 'go', monthlyUsd: 10 });
  const shares = { rolling: 0.2, weekly: 0.5, monthly: 1 };
  for (const bucket of snapshot.buckets) {
    assert.equal(bucket.percent, usage[bucket.id].percent, `${bucket.id}.percent preserved`);
    assert.equal(bucket.resetsAt, usage[bucket.id].resetsAt, `${bucket.id}.resetsAt preserved`);
    assert.equal(bucket.remainingUsd, expectedRemaining(10, shares[bucket.id], bucket.percent), `${bucket.id}.remainingUsd matches the formula`);
  }
  console.log(`[REAL-UPSTREAM] normalized=${JSON.stringify(snapshot.buckets.map(({ id, percent, remainingUsd }) => ({ id, percent, remainingUsd })))}`);

  // Chain step 2 independently confirmed: the same PID 1 value is what resolveKey finds.
  const resolved = resolveKey({
    env: {},
    readFile: (path) => readFileSync(path, 'utf8'),
    procEnvironPath: PROC1_ENVIRON,
    authFilePath: '/nonexistent/verify/auth.json',
  });
  assert.equal(resolved.missing, undefined, 'resolveKey finds a key');
  assert.equal(resolved.source, 'proc1-environ', 'resolveKey uses the PID 1 environ step');
  assert.equal(resolved.key === probe.key, true, 'resolveKey returns the same key bytes');
});

// ---------------------------------------------------------------------------
// 2. Route behavior with fake req/res
// ---------------------------------------------------------------------------

test('2a. route success: 200 snapshot with three buckets, no key in the JSON', async () => {
  const payload = await routePayload();
  const key = 'verify-route-key-not-a-real-secret';
  let calls = 0;
  const service = makeService({
    env: { [KEY_NAME]: key },
    fetchImpl: async () => { calls += 1; return jsonResponse(200, payload); },
  });
  const handlers = createRouteHandlers(service);
  const out = await invoke(handlers.usage, fakeRequest('GET'));

  assert.equal(out.status, 200);
  assert.equal(out.body.ok, true);
  assert.equal(out.body.stale, false);
  assert.equal(out.body.error, null);
  assert.deepEqual(out.body.buckets.map((bucket) => bucket.id), BUCKET_ORDER);
  assert.deepEqual(out.body.buckets.map((bucket) => bucket.percent), BUCKET_ORDER.map((id) => payload.usage[id].percent));
  assert.deepEqual(out.body.key, { found: true, source: 'env' });
  assert.deepEqual(out.body.plan, { tier: 'go', monthlyUsd: 10 });
  assert.equal(out.headers['Content-Type'], 'application/json; charset=utf-8');
  assert.equal(out.headers['Cache-Control'], 'no-store');
  assert.equal(out.text.includes(key), false, 'response JSON must not contain the key');
  assert.equal(calls, 1);
  console.log(`[ROUTE-SUCCESS] status=${out.status} buckets=${JSON.stringify(out.body.buckets.map(({ id, percent, remainingUsd }) => ({ id, percent, remainingUsd })))} keyInBody=${out.text.includes(key)}`);
});

test('2b. cross-origin Origin is 403 cross-origin; missing Origin is allowed', async () => {
  const payload = await routePayload();
  let calls = 0;
  const handlers = createRouteHandlers(makeService({
    fetchImpl: async () => { calls += 1; return jsonResponse(200, payload); },
  }));

  for (const [method, handler] of [['GET', handlers.usage], ['POST', handlers.refresh]]) {
    const rejected = await invoke(handler, fakeRequest(method, { origin: 'https://evil.example', body: method === 'POST' ? '{}' : undefined }));
    assert.equal(rejected.status, 403, `${method} cross-origin status`);
    assert.equal(rejected.body.ok, false);
    assert.equal(rejected.body.error.code, 'cross-origin');
  }
  assert.equal(calls, 0, 'a rejected cross-origin request never calls upstream');

  const sameOrigin = await invoke(handlers.usage, fakeRequest('GET', { origin: 'https://dsh.cationapp.com' }));
  assert.equal(sameOrigin.status, 200, 'same-origin browser request passes');
  const noOrigin = await invoke(handlers.usage, fakeRequest('GET'));
  assert.equal(noOrigin.status, 200, 'non-browser request without Origin passes');
  assert.equal(calls, 1, 'the two allowed reads share one upstream call');
  console.log(`[ROUTE-ORIGIN] evil GET=403 evil POST=403 same-origin=200 no-origin=200 fetchCalls=${calls}`);
});

test('2c. PUT is 405 with the contract Allow header; oversize POST is 413', async () => {
  const payload = await routePayload();
  let calls = 0;
  const handlers = createRouteHandlers(makeService({
    fetchImpl: async () => { calls += 1; return jsonResponse(200, payload); },
  }));

  const putUsage = await invoke(handlers.usage, fakeRequest('PUT'));
  assert.equal(putUsage.status, 405);
  assert.equal(putUsage.headers.Allow, 'GET');
  assert.equal(putUsage.body.error.code, 'method-not-allowed');

  const putRefresh = await invoke(handlers.refresh, fakeRequest('PUT'));
  assert.equal(putRefresh.status, 405);
  assert.equal(putRefresh.headers.Allow, 'POST');
  assert.equal(calls, 0, 'method rejections never call upstream');

  const tooLarge = await invoke(handlers.refresh, fakeRequest('POST', { body: 'x'.repeat(MAX_BODY_BYTES + 1) }));
  assert.equal(tooLarge.status, 413);
  assert.equal(tooLarge.body.error.code, 'payload-too-large');
  assert.equal(calls, 0, 'an oversize body is rejected before the upstream call');

  const accepted = await invoke(handlers.refresh, fakeRequest('POST', { body: '{}' }));
  assert.equal(accepted.status, 200);
  assert.equal(calls, 1);
  console.log(`[ROUTE-ERRORS] PUT-usage=${putUsage.status}/Allow:${putUsage.headers.Allow} PUT-refresh=${putRefresh.status}/Allow:${putRefresh.headers.Allow} oversize=${tooLarge.status}/${tooLarge.body.error.code} refresh-ok=${accepted.status} fetchCallsBeforeAccepted=0`);
});

test('2d. cleared environment: no key → 200 no-key, zero upstream calls', async () => {
  let calls = 0;
  const service = createUsageService({
    config: { plan: 'go' },
    env: {},
    fetchImpl: async () => { calls += 1; return jsonResponse(200, fixture('usage-ok.json')); },
    readFile: memoryReader(),
    logger: { warn() {} },
  });
  const out = await invoke(createRouteHandlers(service).usage, fakeRequest('GET'));

  assert.equal(out.status, 200, 'no-key stays on HTTP 200');
  assert.equal(out.body.ok, false);
  assert.equal(out.body.error.code, 'no-key');
  assert.equal(out.body.error.message, '未找到 OpenCode Go 密钥，请设置 OPENCODE_GO_API_KEY');
  assert.deepEqual(out.body.key, { found: false, source: null });
  assert.deepEqual(out.body.buckets, []);
  assert.equal(calls, 0, 'no key means no upstream call');
  console.log(`[ROUTE-NO-KEY] status=${out.status} code=${out.body.error.code} fetchCalls=${calls}`);
});

// ---------------------------------------------------------------------------
// 3. Cache TTL and in-flight coalescing
// ---------------------------------------------------------------------------

test('3a. one upstream call inside the TTL, a second only after it expires', async () => {
  const payload = await routePayload();
  let calls = 0;
  let clock = 1_000_000;
  const service = makeService({
    fetchImpl: async () => { calls += 1; return jsonResponse(200, payload); },
    now: () => clock,
  });

  const first = await service.getUsage();
  const second = await service.getUsage();
  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  assert.equal(calls, 1, 'two reads inside one TTL share one upstream call');

  clock += 30_000;
  await service.getUsage();
  assert.equal(calls, 1, 'still one call at TTL/2');

  clock += 31_000;
  await service.getUsage();
  assert.equal(calls, 2, 'a call after TTL expiry refreshes');
  console.log(`[CACHE] sequentialCalls=1 ttlHalfCalls=1 expiredCalls=${calls}`);
});

test('3b. two concurrent route requests coalesce into one upstream call', async () => {
  const payload = await routePayload();
  let calls = 0;
  let release;
  const gate = new Promise((resolveGate) => { release = resolveGate; });
  const fetchImpl = async () => {
    calls += 1;
    await gate;
    return jsonResponse(200, payload);
  };
  const handlers = createRouteHandlers(makeService({ fetchImpl }));

  const first = invoke(handlers.usage, fakeRequest('GET'));
  const second = invoke(handlers.usage, fakeRequest('GET'));
  // Let both invocations reach service.getUsage() before the upstream resolves.
  await new Promise((next) => setImmediate(next));
  release();
  const [a, b] = await Promise.all([first, second]);

  assert.equal(calls, 1, 'concurrent requests must share one in-flight upstream call');
  assert.equal(a.status, 200);
  assert.equal(b.status, 200);
  assert.deepEqual(a.body.buckets, b.body.buckets);
  console.log(`[CACHE] concurrentFetchCalls=${calls} bothStatus=${a.status}/${b.status}`);
});

// ---------------------------------------------------------------------------
// 4. Stale fallback semantics (captain ruling: existing cache + failure = stale)
// ---------------------------------------------------------------------------

test('4a. cache + upstream failure → stale=true and buckets come from the cache', async () => {
  const payload = await routePayload();
  let fail = false;
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    return fail ? jsonResponse(500, { error: { message: 'boom' } }) : jsonResponse(200, payload);
  };
  const handlers = createRouteHandlers(makeService({ fetchImpl }));

  const healthy = await invoke(handlers.usage, fakeRequest('GET'));
  assert.equal(healthy.status, 200);
  assert.equal(healthy.body.ok, true);

  fail = true;
  const stale = await invoke(handlers.refresh, fakeRequest('POST', { body: '{}' }));
  assert.equal(stale.status, 502, 'upstream-error maps to 502');
  assert.equal(stale.body.ok, false);
  assert.equal(stale.body.stale, true);
  assert.equal(stale.body.error.code, 'upstream-error');
  assert.equal(stale.body.fetchedAt, healthy.body.fetchedAt, 'cache timestamp is preserved');
  assert.deepEqual(stale.body.buckets, healthy.body.buckets, 'cached buckets are served');
  assert.equal(stale.text.includes('verify-route-key'), false);
  assert.equal(calls, 2);
  console.log(`[STALE] withCache status=${stale.status} stale=${stale.body.stale} code=${stale.body.error.code} buckets=${stale.body.buckets.length} fetchedAtPreserved=${stale.body.fetchedAt === healthy.body.fetchedAt}`);
});

test('4b. failure without any cache → stale=false and no buckets', async () => {
  const handlers = createRouteHandlers(makeService({ fetchImpl: async () => jsonResponse(503, 'down') }));
  const out = await invoke(handlers.usage, fakeRequest('GET'));
  assert.equal(out.status, 502);
  assert.equal(out.body.ok, false);
  assert.equal(out.body.stale, false);
  assert.equal(out.body.error.code, 'upstream-error');
  assert.deepEqual(out.body.buckets, []);
  console.log(`[STALE] noCache status=${out.status} stale=${out.body.stale} buckets=${out.body.buckets.length}`);
});

// ---------------------------------------------------------------------------
// 5. Key hygiene: no plaintext key in responses or on disk
// ---------------------------------------------------------------------------

test('5a. response JSON never contains the key across success and error paths', async () => {
  const payload = await routePayload();
  const key = 'verify-route-key-not-a-real-secret';
  const cases = [
    ['success', async () => jsonResponse(200, payload), 200],
    ['401', async () => jsonResponse(401, { error: { message: 'invalid api key' } }), 401],
    ['500', async () => jsonResponse(500, { error: { message: 'boom' } }), 502],
    ['invalid-payload', async () => jsonResponse(200, 'not-json'), 502],
  ];
  for (const [name, fetchImpl, expectedStatus] of cases) {
    const out = await invoke(createRouteHandlers(makeService({ env: { [KEY_NAME]: key }, fetchImpl })).usage, fakeRequest('GET'));
    assert.equal(out.status, expectedStatus, name);
    assert.equal(out.text.includes(key), false, `${name} body must not contain the key`);
  }
  console.log('[KEY-HYGIENE] responseBodiesChecked=4 keyOccurrences=0');
});

test('5b. the real key (and its 8-char prefix) appears in no file in the bundle', (t) => {
  const found = readProc1Key();
  if (found.missing === true) {
    t.skip(`key scan skipped: ${found.reason}`);
    return;
  }
  const needle = Buffer.from(found.key, 'utf8');
  const prefixNeedle = Buffer.from(found.key.slice(0, 8), 'utf8');
  const files = walkFiles(BUNDLE_ROOT);
  const fullHits = [];
  const prefixHits = [];
  for (const path of files) {
    const bytes = readFileSync(path);
    if (bytes.includes(needle)) fullHits.push(relative(BUNDLE_ROOT, path));
    else if (bytes.includes(prefixNeedle)) prefixHits.push(relative(BUNDLE_ROOT, path));
  }
  console.log(`[KEY-SCAN] root=${BUNDLE_ROOT} files=${files.length} fullKeyHits=${fullHits.length} prefix8Hits=${prefixHits.length}`);
  assert.deepEqual(fullHits, [], `files containing the key: ${JSON.stringify(fullHits)}`);
  assert.deepEqual(prefixHits, [], `files containing the 8-char prefix: ${JSON.stringify(prefixHits)}`);

  // The real key is only ever read from PID 1, never copied into the bundle.
  assert.equal(files.some((path) => path.endsWith('verify-host.mjs')), true, 'scan covers this verifier');
});

// ---------------------------------------------------------------------------
// 6. Route surface sanity (registration is t2's contract, re-asserted here)
// ---------------------------------------------------------------------------

test('6. exported routes are the exact contract paths', async () => {
  assert.deepEqual(routes, {
    usage: '/api/dsh-usage-meter/usage',
    refresh: '/api/dsh-usage-meter/refresh',
    providers: '/api/dsh-usage-meter/providers',
    icon: '/api/dsh-usage-meter/icon',
  });
  assert.equal(USAGE_URL, 'https://opencode.ai/zen/go/v1/usage');

  const { PROVIDERS } = await import('../lib/providers.mjs');
  assert.equal(PROVIDERS['opencode-go'].endpoint, USAGE_URL);
  console.log(`[ROUTES] usage=${routes.usage} refresh=${routes.refresh} providers=${routes.providers} upstream=${USAGE_URL}`);
});
