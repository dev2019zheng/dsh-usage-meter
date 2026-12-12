/**
 * MiniMax provider tests: payload normalization, the keys-file step, and the
 * provider-aware registry used by the Host routes.
 * Run with: node --test tests/minimax.test.mjs
 */

import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createRouteHandlers,
  createUsageRegistry,
  handleProvidersRoute,
  normalizeMinimaxUsage,
  resolveKey,
  routes,
} from '../lib/usage.mjs';
import { PROVIDERS } from '../lib/providers.mjs';

/** Read one upstream-shaped fixture. */
function fixture(name) {
  return JSON.parse(readFileSync(new URL(`../fixtures/${name}`, import.meta.url), 'utf8'));
}

const REMAINS = fixture('minimax-ok.json');

function response(status, body) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return {
    status,
    headers: { get: () => null },
    text: async () => text,
  };
}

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

function fakeRes() {
  const out = { status: 0, body: null };
  return {
    out,
    writeHead(status) { out.status = status; },
    end(payload) { out.body = JSON.parse(payload); },
  };
}

function fakeReq(method, url = routes.usage) {
  const req = new EventEmitter();
  req.method = method;
  req.url = url;
  req.headers = { host: 'dsh.cationapp.com' };
  req.readableEnded = false;
  queueMicrotask(() => req.emit('end'));
  return req;
}

async function invoke(handler, req) {
  const res = fakeRes();
  await handler(req, res);
  return res.out;
}

test('normalize: upstream leftovers are inverted into used percent', () => {
  const snapshot = normalizeMinimaxUsage(REMAINS, { fetchedAt: '2026-01-01T00:00:00.000Z' });
  assert.equal(snapshot.ok, true);
  assert.deepEqual(snapshot.buckets.map((bucket) => [bucket.id, bucket.percent]), [
    ['rolling', 1],
    ['weekly', 0],
  ]);
  assert.equal(snapshot.buckets[0].resetsAt, new Date(1797076800000).toISOString());
  assert.equal(snapshot.buckets[0].remainingUsd, null, 'M Plan carries no USD figure');
  assert.equal(snapshot.plan.monthlyUsd, 0);
});

test('normalize: a missing window stays a placeholder, a missing general row is unusable', () => {
  const partial = normalizeMinimaxUsage(fixture('minimax-partial.json'));
  assert.equal(partial.ok, false);
  assert.equal(partial.partial, true);
  assert.equal(partial.buckets[0].percent, null);
  assert.equal(partial.buckets[1].percent, 60);

  assert.equal(normalizeMinimaxUsage({ model_remains: [{ model_name: 'video' }] }), null);
  assert.equal(normalizeMinimaxUsage({}), null);
  assert.equal(normalizeMinimaxUsage(null), null);
});

test('keys file: provider id wins over the env name, malformed JSON is ignored', () => {
  const keysPath = '/home/u/.dsh/usage-meter/keys.json';
  const found = resolveKey({
    env: {},
    apiKeyEnv: 'MINIMAX_API_KEY',
    providerId: 'minimax',
    keysFilePath: keysPath,
    procEnvironPath: '/nope',
    authFilePath: '/nope',
    homeDir: '/home/u',
    readFile: reader({ [keysPath]: JSON.stringify({ minimax: '  sk-cp-file-test  ' }) }),
  });
  assert.deepEqual(found, { key: 'sk-cp-file-test', source: 'keys-file' });

  const missing = resolveKey({
    env: {},
    providerId: 'minimax',
    keysFilePath: keysPath,
    procEnvironPath: '/nope',
    authFilePath: '/nope',
    homeDir: '/home/u',
    readFile: reader({ [keysPath]: '{not json' }),
  });
  assert.deepEqual(missing, { missing: true });
});

test('registry: only providers with a key report available, and each is served separately', async () => {
  const calls = [];
  const registry = createUsageRegistry({
    env: {},
    homeDir: '/home/u',
    procEnvironPath: '/nope',
    authFilePath: '/nope',
    readFile: reader({
      '/home/u/.dsh/usage-meter/keys.json': JSON.stringify({ minimax: 'sk-cp-registry-test' }),
    }),
    logger: { warn() {} },
    fetchImpl: async (url, options) => {
      calls.push({ url, auth: options.headers.authorization });
      return response(200, REMAINS);
    },
  });

  assert.deepEqual(registry.ids, ['opencode-go', 'minimax']);
  assert.equal(registry.isAvailable('minimax'), true);
  assert.equal(registry.isAvailable('opencode-go'), false);

  const snapshot = await registry.getUsage({ provider: 'minimax' });
  assert.equal(snapshot.ok, true);
  assert.equal(snapshot.buckets[0].percent, 1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, PROVIDERS.minimax.endpoint);
  assert.equal(calls[0].auth, 'Bearer sk-cp-registry-test');
});

test('routes: availability is reported, and an unknown provider is a 400', async () => {
  const registry = createUsageRegistry({
    env: { MINIMAX_API_KEY: 'sk-cp-route-test' },
    procEnvironPath: '/nope',
    authFilePath: '/nope',
    homeDir: '/home/u',
    readFile: () => { throw new Error('ENOENT'); },
    logger: { warn() {} },
    fetchImpl: async () => response(200, REMAINS),
  });
  const handlers = createRouteHandlers(registry);

  const providers = await invoke(handlers.providers, fakeReq('GET', routes.providers));
  const minimax = providers.body.providers.find((entry) => entry.id === 'minimax');
  assert.equal(minimax.available, true);
  assert.equal(minimax.short, 'MM');
  assert.equal(JSON.stringify(providers.body).includes('sk-cp-route-test'), false, 'no key material');

  const rejected = await invoke(handlers.usage, fakeReq('GET', `${routes.usage}?provider=nope`));
  assert.equal(rejected.status, 400);
  assert.equal(rejected.body.error.code, 'unknown-provider');

  const served = await invoke(handlers.usage, fakeReq('GET', `${routes.usage}?provider=minimax`));
  assert.equal(served.body.buckets[0].percent, 1);
});

test('legacy: the single-provider service still serves the default provider', async () => {
  const { createUsageService } = await import('../lib/usage.mjs');
  const service = createUsageService({
    env: { OPENCODE_GO_API_KEY: 'sk-live-UNIQUE' },
    procEnvironPath: '/nope',
    authFilePath: '/nope',
    homeDir: '/home/u',
    readFile: () => { throw new Error('ENOENT'); },
    logger: { warn() {} },
    fetchImpl: async () => response(200, { usage: {} }),
  });
  const snapshot = await service.getUsage({});
  assert.equal(snapshot.error.code, 'invalid-payload');
});
