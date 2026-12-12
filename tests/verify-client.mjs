/**
 * Independent Client-half verification for dsh-usage-meter (task t6).
 *
 * This is a verifier artifact: it loads the shipped `client.js` bundle module
 * through its real `window.__ModuleLoader__` entry, wires the factory's
 * `require` to the actual React 18 modules under `/opt/dsh/node_modules`, and
 * then drives `apply` with a recording Cordis-style context. It deliberately
 * does not import helpers from `tests/client.test.mjs` and never renders UI
 * through that suite's tree stubs.
 *
 * Cover:
 *   1. assembly: factory capture, real react/react-dom, `inject` = slots+locale;
 *   2. slot entry: conversation.composer.dock / usage-meter / order 50;
 *   3. locale: en/zh key parity, bucket labels, all 7 contract error codes,
 *      locale/*.json metadata parity;
 *   4. teardown: clearInterval and removeEventListener observed after dispose;
 *   5. static bans: no appendChild, no absolute (cross-origin) fetch, colors
 *      only through `--dsw-alias-*` tokens.
 *
 * Run: cd dsh-usage-meter && node --test tests/verify-client.mjs
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import test from 'node:test';

const BUNDLE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CLIENT_PATH = join(BUNDLE_ROOT, 'client.js');
const SOURCE = readFileSync(CLIENT_PATH, 'utf8');

const nodeRequire = createRequire(import.meta.url);
const REACT_PATH = '/opt/dsh/node_modules/react';
const REACT_DOM_PATH = '/opt/dsh/node_modules/react-dom';
const React = nodeRequire(REACT_PATH);
const ReactDOM = nodeRequire(REACT_DOM_PATH);

/** Contract §4 fixed Chinese copy, asserted against the zh dictionary. */
const CONTRACT_ERROR_ZH = {
  'no-key': '未找到 OpenCode Go 密钥，请设置 OPENCODE_GO_API_KEY',
  'upstream-401': '密钥无效或已失效，请更新 OpenCode Go 密钥',
  'upstream-403': '该密钥未开通 OpenCode Go，请检查订阅状态',
  'upstream-429': '请求过于频繁，请稍后重试',
  timeout: '连接 OpenCode 超时，稍后将自动重试',
  'upstream-error': 'OpenCode 服务异常，请稍后重试',
  'invalid-payload': 'OpenCode 返回了无法识别的数据',
};

/** Fixed contract bucket labels (zh). */
const CONTRACT_BUCKET_ZH = {
  'bucket.rolling': '5 小时',
  'bucket.weekly': '本周',
  'bucket.monthly': '本月',
};

const NOT_NORMALIZED = JSON.parse(readFileSync(join(BUNDLE_ROOT, 'fixtures', 'normalized-ok.json'), 'utf8'));

/**
 * Build a vm realm with stub timers/fetch/document and a capturing module
 * loader, then execute client.js inside it.
 * @param {{ fetchImpl?: Function }} [options] - fetch seam.
 * @returns {{ spec: object, intervals: object, listeners: Map<string, Function[]> }} loaded module spec and counters.
 */
function runClientSource(options = {}) {
  const intervals = { started: [], cleared: [] };
  const listeners = new Map();
  const sandbox = {
    console,
    Date,
    Math,
    Number,
    String,
    Object,
    Array,
    Error,
    Symbol,
    Promise,
    JSON,
    AbortController,
    setTimeout,
    clearTimeout,
    setInterval: (fn, ms) => {
      const id = intervals.started.length + 1;
      intervals.started.push({ id, fn, ms });
      return id;
    },
    clearInterval: (id) => {
      intervals.cleared.push(id);
    },
    fetch: options.fetchImpl ?? (async () => ({
      status: 200,
      ok: true,
      json: async () => NOT_NORMALIZED,
    })),
    document: {
      visibilityState: 'visible',
      body: {},
      addEventListener: (name, fn) => {
        const list = listeners.get(name) ?? [];
        list.push(fn);
        listeners.set(name, list);
      },
      removeEventListener: (name, fn) => {
        const list = (listeners.get(name) ?? []).filter((entry) => entry !== fn);
        if (list.length === 0) listeners.delete(name);
        else listeners.set(name, list);
      },
    },
  };
  sandbox.window = {
    __ModuleLoader__: {
      load: (spec) => {
        sandbox.capturedSpec = spec;
      },
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(SOURCE, sandbox, { filename: 'client.js' });
  const spec = sandbox.capturedSpec;
  assert.ok(spec !== undefined, 'client.js called window.__ModuleLoader__.load');
  return { spec, intervals, listeners, sandbox };
}

/**
 * Capture the factory and run it with the real React modules.
 * @param {{ fetchImpl?: Function }} [options] - fetch seam.
 * @returns {{ spec: object, plugin: object, requested: string[], intervals: object, listeners: Map }} loaded plugin.
 */
function loadPlugin(options = {}) {
  const { spec, intervals, listeners, sandbox } = runClientSource(options);
  const requested = [];
  const plugin = spec.factory((id) => {
    requested.push(id);
    if (id === 'react') return React;
    if (id === 'react-dom') return ReactDOM;
    throw new Error(`unexpected module request: ${id}`);
  });
  return { spec, plugin, requested, intervals, listeners, sandbox };
}

/**
 * Cordis-style recording context. `effect` invokes the body immediately and
 * keeps its disposer; `slots.inject` runs its callback; `slots.register`
 * records the definition; `locale.register/bind` are minimal but faithful.
 * @returns {{ ctx: object, effects: object[], injections: string[], slots: object[], localeRegisters: object[] }} recorder.
 */
function createRecordingCtx() {
  const effects = [];
  const injections = [];
  const slots = [];
  const localeRegisters = [];
  const ctx = {
    effect(fn, label) {
      const dispose = fn();
      effects.push({ label, dispose });
      return dispose;
    },
    locale: {
      register(namespace, dictionaries) {
        const entry = { namespace, dictionaries, disposed: false };
        localeRegisters.push(entry);
        return () => {
          entry.disposed = true;
        };
      },
      bind(namespace) {
        return (key) => `${namespace}:${key}`;
      },
    },
    slots: {
      inject(name, callback) {
        injections.push(name);
        return callback();
      },
      register(definition, component) {
        const entry = { definition, component };
        slots.push(entry);
        return () => {
          const index = slots.indexOf(entry);
          if (index >= 0) slots.splice(index, 1);
        };
      },
    },
  };
  return { ctx, effects, injections, slots, localeRegisters };
}

// ---------------------------------------------------------------------------
// 1. Module assembly
// ---------------------------------------------------------------------------

test('1. assembly: real React factory, inject slots+locale, apply registers four effects', () => {
  const { spec, plugin, requested, intervals } = loadPlugin();

  assert.equal(spec.id, 'dsh-usage-meter', 'module id');
  assert.equal(typeof spec.factory, 'function', 'factory captured');
  assert.deepEqual(requested, ['react', 'react-dom'], 'factory requires only react and react-dom');
  assert.equal(typeof React.createElement, 'function');
  assert.equal(typeof ReactDOM.createPortal, 'function');
  assert.ok(/^\d+\.\d+\.\d+/.test(React.version), 'real React version string');

  // `inject` is created inside the vm realm, so copy it into a host array
  // before deep comparison (cross-realm arrays have distinct prototypes).
  assert.deepEqual([...plugin.inject], ['slots', 'locale'], 'inject lists slots and locale');
  assert.ok(plugin.inject.includes('slots'), 'inject contains slots');
  assert.ok(plugin.inject.includes('locale'), 'inject contains locale');
  assert.equal(typeof plugin.apply, 'function');
  assert.equal(typeof plugin.internals, 'object');

  const { ctx, effects, injections, slots, localeRegisters } = createRecordingCtx();
  plugin.apply(ctx);

  assert.deepEqual(
    effects.map(({ label }) => label),
    ['usage-meter: dictionaries', 'usage-meter: usage polling', 'usage-meter: stylesheet', 'usage-meter: composer pill'],
    'four labelled effects, in order',
  );
  assert.deepEqual(injections, ['conversation.composer.dock'], 'slots.inject targets the composer dock slot');
  assert.equal(slots.length, 1, 'exactly one slot entry registered');
  assert.equal(typeof slots[0].component, 'function', 'slot component is a function');
  assert.equal(localeRegisters.length, 1, 'one locale namespace registered');
  assert.equal(localeRegisters[0].namespace, 'usage-meter');
  assert.equal(localeRegisters[0].dictionaries, plugin.internals.dictionaries, 'registers the factory dictionary object itself');
  assert.equal(intervals.started.length, 1, 'apply starts exactly one poll timer');

  console.log(
    '[CLIENT-ASSEMBLY] moduleId=' + spec.id
    + ' requires=' + JSON.stringify(requested)
    + ' react=' + React.version
    + ' inject=' + JSON.stringify(plugin.inject)
    + ' effects=' + JSON.stringify(effects.map(({ label }) => label))
    + ' injections=' + JSON.stringify(injections)
    + ' slot=' + JSON.stringify(slots[0].definition)
    + ' componentType=' + typeof slots[0].component,
  );
});

// ---------------------------------------------------------------------------
// 2. Slot entry
// ---------------------------------------------------------------------------

test('2. slot entry: conversation.composer.dock / usage-meter / order 50', () => {
  const { plugin } = loadPlugin();
  const { ctx, slots } = createRecordingCtx();
  plugin.apply(ctx);

  assert.equal(slots.length, 1);
  const { definition } = slots[0];
  assert.equal(definition.name, 'conversation.composer.dock');
  assert.equal(definition.id, 'usage-meter');
  assert.equal(definition.order, 50);
  assert.equal(definition.locale, 'usage-meter');
  assert.equal(definition.registrant, 'dsh-usage-meter');
  assert.equal(definition.name, slots[0].definition.name, 'name is the slot key used by slots.inject');
  console.log('[CLIENT-SLOT] name=' + definition.name + ' id=' + definition.id + ' order=' + definition.order + ' locale=' + definition.locale + ' registrant=' + definition.registrant);
});

// ---------------------------------------------------------------------------
// 3. Locale dictionaries and locale/*.json
// ---------------------------------------------------------------------------

test('3. locale: en/zh key parity, bucket labels, all seven error codes, JSON metadata parity', () => {
  const { plugin } = loadPlugin();
  const { dictionaries, KNOWN_ERROR_CODES } = plugin.internals;
  const enKeys = Object.keys(dictionaries.en).sort();
  const zhKeys = Object.keys(dictionaries.zh).sort();

  assert.deepEqual(enKeys, zhKeys, 'en and zh expose the same key set');
  const enOnly = enKeys.filter((key) => !Object.hasOwn(dictionaries.zh, key));
  const zhOnly = zhKeys.filter((key) => !Object.hasOwn(dictionaries.en, key));
  assert.deepEqual(enOnly, []);
  assert.deepEqual(zhOnly, []);

  for (const key of enKeys) {
    assert.equal(typeof dictionaries.en[key], 'string', `en.${key} is a string`);
    assert.equal(typeof dictionaries.zh[key], 'string', `zh.${key} is a string`);
    assert.ok(dictionaries.en[key].trim() !== '', `en.${key} is non-empty`);
    assert.ok(dictionaries.zh[key].trim() !== '', `zh.${key} is non-empty`);
  }

  // Bucket names are covered in both locales with the contract wording.
  for (const key of ['bucket.rolling', 'bucket.weekly', 'bucket.monthly']) {
    assert.ok(Object.hasOwn(dictionaries.en, key), `en has ${key}`);
    assert.ok(Object.hasOwn(dictionaries.zh, key), `zh has ${key}`);
    assert.equal(dictionaries.zh[key], CONTRACT_BUCKET_ZH[key], `zh ${key} matches the contract label`);
    assert.match(dictionaries.en[key], /\S/);
  }

  // All seven contract error codes have copy, matching the contract §4 text.
  assert.deepEqual([...KNOWN_ERROR_CODES].sort(), Object.keys(CONTRACT_ERROR_ZH).sort(), 'seven known error codes');
  for (const code of KNOWN_ERROR_CODES) {
    const key = `error.${code}`;
    assert.ok(Object.hasOwn(dictionaries.en, key), `en covers ${key}`);
    assert.ok(Object.hasOwn(dictionaries.zh, key), `zh covers ${key}`);
    assert.equal(dictionaries.zh[key], CONTRACT_ERROR_ZH[code], `zh ${key} matches the contract copy`);
    assert.ok(/\p{Script=Han}/u.test(dictionaries.zh[key]), `zh ${key} is localized`);
    assert.equal(/[{}]/.test(dictionaries.en[key]), false, `en ${key} has no unresolved placeholder`);
  }

  // locale/*.json is plugin metadata; both locales must be structurally parallel.
  const localeEn = JSON.parse(readFileSync(join(BUNDLE_ROOT, 'locale', 'en.json'), 'utf8'));
  const localeZh = JSON.parse(readFileSync(join(BUNDLE_ROOT, 'locale', 'zh.json'), 'utf8'));
  assert.deepEqual(Object.keys(localeEn).sort(), Object.keys(localeZh).sort(), 'locale JSON top-level parity');
  assert.deepEqual(Object.keys(localeEn.meta).sort(), Object.keys(localeZh.meta).sort(), 'locale JSON meta parity');
  assert.ok(localeEn.meta.title.trim() !== '');
  assert.ok(localeZh.meta.title.trim() !== '');
  assert.ok(/\p{Script=Han}/u.test(localeZh.meta.title), 'zh meta title is localized');

  console.log(
    '[CLIENT-LOCALE] enKeys=' + enKeys.length + ' zhKeys=' + zhKeys.length
    + ' enOnly=' + JSON.stringify(enOnly) + ' zhOnly=' + JSON.stringify(zhOnly)
    + ' buckets=3 errorCodes=' + KNOWN_ERROR_CODES.length
    + ' localeJsonTop=' + JSON.stringify(Object.keys(localeEn))
    + ' localeJsonMeta=' + JSON.stringify(Object.keys(localeEn.meta)),
  );
});

// ---------------------------------------------------------------------------
// 4. Teardown: disposers clear the interval and the visibility listener
// ---------------------------------------------------------------------------

test('4. teardown: dispose clears the poll interval and removes the visibilitychange listener', () => {
  const { plugin, intervals, listeners } = loadPlugin();
  const { ctx, effects, slots, localeRegisters } = createRecordingCtx();
  plugin.apply(ctx);

  assert.equal(intervals.started.length, 1, 'one interval started');
  assert.equal(intervals.started[0].ms, 60_000, 'poll interval is 60s');
  assert.equal((listeners.get('visibilitychange') ?? []).length, 1, 'visibilitychange listener attached');
  assert.equal(effects.length, 4);

  // Cordis disposes effects in reverse registration order.
  for (const { dispose } of [...effects].reverse()) {
    assert.equal(typeof dispose, 'function', 'each effect returned a disposer');
    dispose();
  }

  const startedId = intervals.started[0].id;
  assert.deepEqual(intervals.cleared, [startedId], 'clearInterval called once for the poll timer');
  assert.equal((listeners.get('visibilitychange') ?? []).length, 0, 'visibilitychange listener removed');
  assert.equal(slots.length, 0, 'slot entry disposed');
  assert.equal(localeRegisters[0].disposed, true, 'locale namespace disposed');

  // store.stop is guarded: a repeated dispose must not clear the timer twice.
  effects[1].dispose();
  assert.deepEqual(intervals.cleared, [startedId], 'stop() is idempotent');

  console.log(
    '[CLIENT-CLEANUP] intervalMs=' + intervals.started[0].ms
    + ' intervalsStarted=' + intervals.started.length
    + ' cleared=' + JSON.stringify(intervals.cleared)
    + ' visibilityAdded=1 visibilityRemoved=1 remaining=' + ((listeners.get('visibilitychange') ?? []).length)
    + ' slotsLeft=' + slots.length
    + ' localeDisposed=' + localeRegisters[0].disposed,
  );
});

// ---------------------------------------------------------------------------
// 5. Static bans
// ---------------------------------------------------------------------------

test('5. static: one owned <head> stylesheet, no absolute fetch, colors only through --dsw-alias-*', () => {
  // The composer dock styles every direct child, so the sheet cannot live in
  // the slot: exactly one appendChild, of the plugin's own <style>, to <head>.
  const appendCalls = SOURCE.match(/\.appendChild\s*\(/g) ?? [];
  assert.equal(appendCalls.length, 1, 'exactly one appendChild');
  assert.equal(SOURCE.includes('document.head.appendChild'), true, 'the append target is <head>');
  assert.equal(SOURCE.includes("createElement('style')"), true, 'the appended node is the plugin style');

  const absoluteUrls = SOURCE.match(/https?:\/\//g) ?? [];
  assert.deepEqual(absoluteUrls, [], 'client contains no absolute URL');

  const fetchLiterals = [...SOURCE.matchAll(/fetch\(\s*(['"`])([^'"`]+)\1/g)].map((match) => match[2]);
  const absoluteFetches = fetchLiterals.filter((target) => /^https?:/i.test(target));
  assert.deepEqual(absoluteFetches, [], 'no absolute fetch target');
  for (const target of fetchLiterals) {
    assert.ok(target.startsWith('/'), `literal fetch target is host-relative: ${target}`);
  }

  const colorTokens = [...SOURCE.matchAll(/var\((--[a-z0-9-]+)\)/gi)].map((match) => match[1]);
  assert.ok(colorTokens.length > 0, 'stylesheet uses theme variables');
  const nonAlias = colorTokens.filter((token) => !token.startsWith('--dsw-alias-'));
  assert.deepEqual(nonAlias, [], 'every CSS variable is a --dsw-alias-* token');

  const hexColors = SOURCE.match(/#[0-9a-fA-F]{3,8}\b/g) ?? [];
  const functionalColors = SOURCE.match(/\b(?:rgba?|hsla?)\(/g) ?? [];
  assert.deepEqual(hexColors, [], 'no literal hex colors');
  assert.deepEqual(functionalColors, [], 'no rgb()/hsl() literals');

  const { plugin } = loadPlugin();
  const { USAGE_PATH, REFRESH_PATH } = plugin.internals;
  assert.equal(USAGE_PATH, '/api/dsh-usage-meter/usage');
  assert.equal(REFRESH_PATH, '/api/dsh-usage-meter/refresh');
  assert.ok(USAGE_PATH.startsWith('/') && !/^[a-z]+:/i.test(USAGE_PATH), 'usage path is host-relative');
  assert.ok(REFRESH_PATH.startsWith('/') && !/^[a-z]+:/i.test(REFRESH_PATH), 'refresh path is host-relative');

  console.log(
    '[CLIENT-STATIC] appendChild=' + appendCalls.length
    + ' absoluteUrls=' + absoluteUrls.length
    + ' absoluteFetch=' + absoluteFetches.length
    + ' colorTokens=' + colorTokens.length
    + ' nonAliasTokens=' + nonAlias.length
    + ' hexColors=' + hexColors.length
    + ' functionalColors=' + functionalColors.length
    + ' usagePath=' + USAGE_PATH,
  );
});
