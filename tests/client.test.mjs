/**
 * Tests for the client half of dsh-usage-meter.
 *
 * The module is a `window.__ModuleLoader__` factory, so the suite loads it
 * into a `node:vm` context with a fake module table, then exercises the pure
 * contract helpers, the poll store, the slot registration, and both rendered
 * halves. Rendered output is inspected as a plain tree because the stub
 * `createElement` records props and children instead of touching a DOM.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeEach, describe, it } from 'node:test';
import vm from 'node:vm';

const BUNDLE_ROOT = resolve(import.meta.dirname, '..');
const CLIENT_PATH = resolve(BUNDLE_ROOT, 'client.js');
const CLIENT_SOURCE = readFileSync(CLIENT_PATH, 'utf8');

/** Fixed clock used by the time-formatting and store tests. */
const NOW = Date.parse('2026-01-01T00:00:00.000Z');

/** Fixture-shaped usage object matching docs/providers/opencode-go.md. */
function usagePayload(overrides = {}) {
  return {
    ok: true,
    fetchedAt: new Date(NOW - 60_000).toISOString(),
    stale: false,
    partial: false,
    key: { found: true, source: 'process-environ' },
    plan: { tier: 'go', monthlyUsd: 10 },
    buckets: [
      {
        id: 'rolling',
        label: '5 hours',
        percent: 20,
        status: 'ok',
        resetsAt: new Date(NOW + 2 * 3_600_000).toISOString(),
        remainingUsd: 1.6,
      },
      {
        id: 'weekly',
        label: 'This week',
        percent: 50,
        status: 'ok',
        resetsAt: new Date(NOW + 3 * 86_400_000 + 4 * 3_600_000).toISOString(),
        remainingUsd: 2.5,
      },
      {
        id: 'monthly',
        label: 'This month',
        percent: 25,
        status: 'ok',
        resetsAt: new Date(NOW + 12 * 86_400_000).toISOString(),
        remainingUsd: 7.5,
      },
    ],
    error: null,
    ...overrides,
  };
}

const REACT_FRAGMENT = Symbol.for('test.react.fragment');

/** Tree element produced by the stub renderer. */
function element(type, props, children) {
  return { type, props: props === null || props === undefined ? {} : props, children: children.flat(Infinity) };
}

/** Minimal React stand-in: hooks are inert, elements stay inspectable. */
const ReactStub = {
  Fragment: REACT_FRAGMENT,
  createElement: (type, props, ...children) => element(type, props, children),
  useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
  useEffect: () => {},
  useRef: (initial) => ({ current: initial === undefined ? null : initial }),
  useMemo: (factory) => factory(),
  useCallback: (fn) => fn,
};

const ReactDomStub = {
  createPortal: (node, container) => ({ type: 'portal', props: { container }, children: [node] }),
};

/**
 * Load client.js into a sandbox and return the plugin it registers.
 * @param {{ fetch?: Function, intervals?: object }} [options] - sandbox seams.
 * @returns {{ plugin: object, sandbox: object }} loaded plugin and its realm.
 */
function loadPlugin(options = {}) {
  const intervals = options.intervals ?? { started: [], cleared: [] };
  const listeners = new Map();
  const sandbox = {
    console,
    Date,
    Math,
    Number,
    Set,
    Map,
    Promise,
    JSON,
    Object,
    Array,
    String,
    Error,
    Symbol,
    AbortController,
    setTimeout,
    clearTimeout,
    setInterval: (fn, ms) => {
      const id = intervals.started.length + 1;
      intervals.started.push({ id, fn, ms });
      return id;
    },
    clearInterval: (id) => { intervals.cleared.push(id); },
    fetch: options.fetch ?? (async () => ({ status: 200, ok: true, json: async () => usagePayload() })),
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
      load: (spec) => { sandbox.__spec = spec; },
    },
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(CLIENT_SOURCE, sandbox, { filename: 'client.js' });
  const spec = sandbox.__spec;
  const plugin = spec.factory((id) => {
    if (id === 'react') return ReactStub;
    if (id === 'react-dom') return ReactDomStub;
    throw new Error(`unexpected module request: ${id}`);
  });
  sandbox.__listeners = listeners;
  sandbox.__intervals = intervals;
  return { plugin, sandbox };
}

const { plugin } = loadPlugin();
const {
  dictionaries,
  pickPercent,
  toneFor,
  percentOf,
  normalizeCode,
  errorCodeForStatus,
  errorCodeForFailure,
  interpretPayload,
  formatCountdown,
  formatRelative,
  formatUsd,
  isStale,
  staleMinutes,
  bucketRows,
  placePanel,
  createUsageStore,
  UsageIndicator,
  UsagePanel,
  KNOWN_ERROR_CODES,
  REFRESH_MS,
  USAGE_PATH,
  REFRESH_PATH,
} = plugin.internals;

/**
 * Build a translate seat for one locale dictionary, mirroring the real
 * `ctx.locale` behaviour: `{name}` interpolation, key fallback when missing.
 * @param {'en' | 'zh'} locale - dictionary to read.
 * @returns {(key: string, params?: Record<string, unknown>) => string} seat.
 */
function makeT(locale) {
  const dictionary = dictionaries[locale];
  return (key, params) => {
    const template = Object.prototype.hasOwnProperty.call(dictionary, key) ? dictionary[key] : key;
    if (params === undefined || params === null) return template;
    return template.replace(/\{(\w+)\}/g, (match, name) => (
      Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : match
    ));
  };
}

/**
 * Resolve every function component in a stub tree, keeping host elements and
 * portals inspectable. Mirrors what the Harness renderer does for the halves
 * this suite calls directly.
 * @param {unknown} node - tree node, possibly a component element.
 * @returns {unknown} rendered tree of host elements only.
 */
function render(node) {
  if (node === null || typeof node !== 'object') return node;
  if (Array.isArray(node)) return node.map(render).flat();
  if (typeof node.type === 'function') return render(node.type(node.props));
  return { ...node, children: (node.children ?? []).map(render).flat() };
}

/**
 * Depth-first walk over a stub element tree.
 * @param {unknown} node - tree node.
 * @param {(node: object) => void} visit - called for every element.
 * @returns {void}
 */
function walk(node, visit) {
  if (node === null || node === undefined) return;
  if (Array.isArray(node)) {
    for (const child of node) walk(child, visit);
    return;
  }
  if (typeof node !== 'object') return;
  visit(node);
  for (const child of node.children ?? []) walk(child, visit);
}

/**
 * Collect every text leaf of a tree.
 * @param {unknown} node - tree node.
 * @returns {string[]} leaf strings.
 */
function textsOf(node) {
  const out = [];
  const visit = (current) => {
    if (typeof current === 'string' || typeof current === 'number') {
      out.push(String(current));
      return;
    }
    if (Array.isArray(current)) { current.forEach(visit); return; }
    if (current === null || typeof current !== 'object') return;
    (current.children ?? []).forEach(visit);
  };
  visit(render(node));
  return out;
}

/**
 * Collect elements matching a predicate.
 * @param {unknown} node - tree node.
 * @param {(node: object) => boolean} predicate - matcher.
 * @returns {object[]} matches.
 */
function findAll(node, predicate) {
  const out = [];
  walk(render(node), (candidate) => { if (predicate(candidate)) out.push(candidate); });
  return out;
}

/** @returns {RegExpMatchArray | null} Han characters anywhere in the text. */
const cjk = text => /\p{Script=Han}/u.test(text);

/**
 * Flatten a nested JSON object into dotted key paths.
 * @param {object} value - object to flatten.
 * @param {string} [prefix] - accumulated path.
 * @returns {string[]} sorted key paths.
 */
function flatKeys(value, prefix = '') {
  return Object.entries(value).flatMap(([key, child]) => {
    const path = prefix === '' ? key : `${prefix}.${key}`;
    if (child !== null && typeof child === 'object' && !Array.isArray(child)) return flatKeys(child, path);
    return [path];
  }).sort();
}

describe('locale catalog', () => {
  it('covers the three buckets and all seven error codes in en and zh', () => {
    for (const locale of ['en', 'zh']) {
      for (const id of ['rolling', 'weekly', 'monthly']) {
        assert.equal(typeof dictionaries[locale][`bucket.${id}`], 'string', `${locale} bucket.${id}`);
      }
      for (const code of KNOWN_ERROR_CODES) {
        assert.equal(typeof dictionaries[locale][`error.${code}`], 'string', `${locale} error.${code}`);
      }
    }
  });

  it('keeps en and zh key sets identical', () => {
    assert.deepEqual(flatKeys(dictionaries.en), flatKeys(dictionaries.zh));
    assert.equal(Object.keys(dictionaries.en).length, Object.keys(dictionaries.zh).length);
  });

  it('ships the same keys in locale/en.json and locale/zh.json', () => {
    const en = JSON.parse(readFileSync(resolve(BUNDLE_ROOT, 'locale/en.json'), 'utf8'));
    const zh = JSON.parse(readFileSync(resolve(BUNDLE_ROOT, 'locale/zh.json'), 'utf8'));
    assert.deepEqual(flatKeys(en), flatKeys(zh));
    assert.equal(typeof en.meta.title, 'string');
    assert.equal(typeof zh.meta.title, 'string');
  });

  it('exposes exactly the seven contract error codes', () => {
    assert.deepEqual([...KNOWN_ERROR_CODES].sort(), [
      'invalid-payload',
      'no-key',
      'timeout',
      'upstream-401',
      'upstream-403',
      'upstream-429',
      'upstream-error',
    ]);
  });
});

describe('contract helpers', () => {
  it('reads percentages only as 0–100 numbers', () => {
    assert.equal(percentOf({ percent: 42 }), 42);
    assert.equal(percentOf({ percent: 42.6 }), 43);
    assert.equal(percentOf({ percent: 0 }), 0);
    assert.equal(percentOf({ percent: 100 }), 100);
    assert.equal(percentOf({ percent: 101 }), null);
    assert.equal(percentOf({ percent: -1 }), null);
    assert.equal(percentOf({ percent: '42' }), null);
    assert.equal(percentOf(null), null);
    assert.equal(percentOf(undefined), null);
  });

  it('prefers monthly, then weekly, then rolling for the pill', () => {
    const buckets = [
      { id: 'rolling', percent: 11 },
      { id: 'weekly', percent: 22 },
      { id: 'monthly', percent: 33 },
    ];
    assert.equal(pickPercent(buckets), 33);
    assert.equal(pickPercent(buckets.filter(bucket => bucket.id !== 'monthly')), 22);
    assert.equal(pickPercent(buckets.filter(bucket => bucket.id === 'rolling')), 11);
    assert.equal(pickPercent([]), null);
    assert.equal(pickPercent(null), null);
    assert.equal(pickPercent([{ id: 'monthly', percent: null }]), null);
  });

  it('maps tones at 60 and 85', () => {
    assert.equal(toneFor(0), 'normal');
    assert.equal(toneFor(59), 'normal');
    assert.equal(toneFor(60), 'warn');
    assert.equal(toneFor(84), 'warn');
    assert.equal(toneFor(85), 'danger');
    assert.equal(toneFor(100), 'danger');
    assert.equal(toneFor(null), 'muted');
  });

  it('normalizes unknown codes to upstream-error', () => {
    assert.equal(normalizeCode('no-key'), 'no-key');
    assert.equal(normalizeCode('teapot'), 'upstream-error');
    assert.equal(normalizeCode(undefined), 'upstream-error');
    assert.equal(normalizeCode(429), 'upstream-error');
  });

  it('maps HTTP statuses onto the seven codes', () => {
    assert.equal(errorCodeForStatus(401), 'upstream-401');
    assert.equal(errorCodeForStatus(403), 'upstream-403');
    assert.equal(errorCodeForStatus(429), 'upstream-429');
    assert.equal(errorCodeForStatus(504), 'timeout');
    assert.equal(errorCodeForStatus(502), 'upstream-error');
    assert.equal(errorCodeForStatus(200), 'invalid-payload');
    assert.equal(errorCodeForStatus(500), 'upstream-error');
  });

  it('maps request failures onto timeout or upstream-error', () => {
    assert.equal(errorCodeForFailure({ name: 'AbortError' }), 'timeout');
    assert.equal(errorCodeForFailure({ code: 'ABORT_ERR' }), 'timeout');
    assert.equal(errorCodeForFailure({ code: 'ETIMEDOUT' }), 'timeout');
    assert.equal(errorCodeForFailure({ name: 'TypeError' }), 'upstream-error');
    assert.equal(errorCodeForFailure(null), 'upstream-error');
  });

  it('folds a response into ready or a coded error', () => {
    const ready = interpretPayload({ status: 200, ok: true, body: usagePayload() });
    assert.equal(ready.phase, 'ready');
    assert.equal(ready.usage.buckets.length, 3);
    assert.equal(ready.code, null);

    const noKey = interpretPayload({
      status: 200,
      ok: true,
      body: usagePayload({ ok: false, buckets: [], error: { code: 'no-key', message: 'x' } }),
    });
    assert.equal(noKey.phase, 'error');
    assert.equal(noKey.code, 'no-key');

    const invalid = interpretPayload({ status: 200, ok: true, body: { ok: true } });
    assert.equal(invalid.phase, 'error');
    assert.equal(invalid.code, 'invalid-payload');

    const unauthorized = interpretPayload({ status: 401, ok: false, body: null });
    assert.equal(unauthorized.phase, 'error');
    assert.equal(unauthorized.code, 'upstream-401');
  });

  it('formats countdowns in the coarsest useful unit', () => {
    const t = makeT('en');
    const iso = ms => new Date(NOW + ms).toISOString();
    assert.equal(formatCountdown(iso(2 * 3_600_000), NOW, t), '2h');
    assert.equal(formatCountdown(iso(3 * 86_400_000 + 4 * 3_600_000), NOW, t), '3d 4h');
    assert.equal(formatCountdown(iso(12 * 86_400_000), NOW, t), '12d');
    assert.equal(formatCountdown(iso(90 * 60_000), NOW, t), '1h 30m');
    assert.equal(formatCountdown(iso(5 * 60_000), NOW, t), '5m');
    assert.equal(formatCountdown(iso(30_000), NOW, t), 'less than a minute');
    assert.equal(formatCountdown(iso(-1), NOW, t), null);
    assert.equal(formatCountdown(null, NOW, t), null);
    assert.equal(formatCountdown('not-a-date', NOW, t), null);
    assert.equal(formatCountdown(iso(3 * 86_400_000), NOW, makeT('zh')), '3 天');
  });

  it('formats relative ages', () => {
    const t = makeT('en');
    const ago = ms => new Date(NOW - ms).toISOString();
    assert.equal(formatRelative(ago(2_000), NOW, t), 'just now');
    assert.equal(formatRelative(ago(30_000), NOW, t), '30s ago');
    assert.equal(formatRelative(ago(5 * 60_000), NOW, t), '5m ago');
    assert.equal(formatRelative(ago(3 * 3_600_000), NOW, t), '3h ago');
    assert.equal(formatRelative(ago(2 * 86_400_000), NOW, t), '2d ago');
    assert.equal(formatRelative(null, NOW, t), null);
  });

  it('formats USD estimates to two decimals', () => {
    assert.equal(formatUsd(7.5), '$7.50');
    assert.equal(formatUsd(0), '$0.00');
    assert.equal(formatUsd(null), null);
    assert.equal(formatUsd(Number.NaN), null);
    assert.equal(formatUsd('7.5'), null);
  });

  it('marks a snapshot stale past two poll intervals or when the Host says so', () => {
    const usage = usagePayload({ fetchedAt: new Date(NOW - REFRESH_MS * 2 - 1_000).toISOString() });
    assert.equal(isStale(usage, NOW, REFRESH_MS), true);
    assert.equal(isStale(usagePayload(), NOW, REFRESH_MS), false);
    assert.equal(isStale(usagePayload({ stale: true }), NOW, REFRESH_MS), true);
    assert.equal(isStale(null, NOW, REFRESH_MS), false);
    assert.equal(staleMinutes(usage, NOW), 2);
    assert.equal(staleMinutes(null, NOW), 1);
  });

  it('projects the fixed three buckets in contract order with placeholders', () => {
    const t = makeT('en');
    const rows = bucketRows(usagePayload(), t);
    assert.deepEqual([...rows.map(row => row.id)], ['rolling', 'weekly', 'monthly']);
    assert.deepEqual([...rows.map(row => row.percent)], [20, 50, 25]);
    assert.deepEqual([...rows.map(row => row.label)], ['5 hours', 'This week', 'This month']);

    const partial = bucketRows({ buckets: [{ id: 'rolling', percent: 20, status: 'ok' }] }, t);
    assert.equal(partial[1].percent, null);
    assert.equal(partial[1].status, 'unknown');
    assert.equal(partial[1].resetsAt, null);

    const exhausted = bucketRows({ buckets: [{ id: 'monthly', percent: 100, status: 'rate-limited' }] }, t);
    assert.equal(exhausted[2].status, 'rate-limited');
  });

  it('places the panel under the pill, flipping above and clamping', () => {
    const viewport = { width: 1_000, height: 800 };
    const below = placePanel({ top: 10, bottom: 30, right: 980 }, viewport);
    assert.equal(below.left, 660);
    assert.equal(below.top, 38);
    assert.equal(below.width, 320);
    assert.equal(below.maxHeight, 800 - 30 - 16);

    const flipped = placePanel({ top: 700, bottom: 720, right: 980 }, viewport);
    assert.equal(flipped.bottom, 108);
    assert.equal(flipped.top, undefined);
    assert.equal(flipped.maxHeight, 700 - 16);

    const clamped = placePanel({ top: 10, bottom: 30, right: 100 }, viewport);
    assert.equal(clamped.left, 8);

    const narrow = placePanel({ top: 10, bottom: 30, right: 300 }, { width: 200, height: 400 });
    assert.equal(narrow.width, 184);
    assert.equal(narrow.left, 8);
  });
});

describe('usage store', () => {
  /** Build a store over recorded timers, listeners and requests. */
  function harness(responseFor, overrides = {}) {
    const timers = new Map();
    const listeners = new Map();
    const calls = [];
    let nextTimer = 1;
    const target = {
      visibilityState: 'visible',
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
    };
    const store = createUsageStore({
      request: async (path, init) => {
        calls.push({ path, method: init?.method });
        return responseFor(path, calls.length);
      },
      intervalMs: REFRESH_MS,
      now: () => NOW,
      setTimer: (fn, ms) => {
        const id = nextTimer++;
        timers.set(id, { fn, ms });
        return id;
      },
      clearTimer: (id) => { timers.delete(id); },
      target,
      ...overrides,
    });
    return { store, timers, listeners, calls, target };
  }

  const ok = () => ({ status: 200, ok: true, body: usagePayload() });
  const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

  it('loads once, then polls on the interval and on tab return', async () => {
    const { store, timers, listeners, calls } = harness(ok);
    store.start();
    await tick();

    assert.deepEqual(calls, [{ path: USAGE_PATH, method: 'GET' }]);
    const snapshot = store.getSnapshot();
    assert.equal(snapshot.phase, 'ready');
    assert.equal(snapshot.errorCode, null);
    assert.equal(snapshot.usage.plan.tier, 'go');
    assert.equal(timers.size, 1);
    assert.equal([...timers.values()][0].ms, REFRESH_MS);

    [...timers.values()][0].fn();
    await tick();
    assert.equal(calls.length, 2);

    assert.equal((listeners.get('visibilitychange') ?? []).length, 1);
    for (const fn of listeners.get('visibilitychange') ?? []) fn();
    await tick();
    assert.equal(calls.length, 3);
  });

  it('stops polling and unsubscribes the visibility listener', async () => {
    const { store, timers, listeners } = harness(ok);
    const stop = store.start();
    await tick();
    assert.equal(timers.size, 1);

    stop();
    assert.equal(timers.size, 0);
    assert.equal(listeners.has('visibilitychange'), false);
    stop();
    assert.equal(timers.size, 0);
  });

  it('reports a coded error when nothing was loaded yet', async () => {
    const { store } = harness(() => ({ status: 200, ok: true, body: usagePayload({ ok: false, buckets: [], error: { code: 'no-key' } }) }));
    store.start();
    await tick();
    const snapshot = store.getSnapshot();
    assert.equal(snapshot.phase, 'error');
    assert.equal(snapshot.errorCode, 'no-key');
    assert.equal(snapshot.usage, null);
  });

  it('keeps the last values when a later poll fails', async () => {
    const { store } = harness((path, count) => {
      if (count === 1) return ok();
      throw Object.assign(new Error('aborted'), { name: 'AbortError' });
    });
    store.start();
    await tick();
    assert.equal(store.getSnapshot().phase, 'ready');

    await store.load();
    const snapshot = store.getSnapshot();
    assert.equal(snapshot.phase, 'ready');
    assert.equal(snapshot.errorCode, 'timeout');
    assert.equal(snapshot.usage.buckets.length, 3);
  });

  it('refreshes through POST then re-reads', async () => {
    const { store, calls } = harness(ok);
    store.start();
    await tick();
    calls.length = 0;

    await store.refresh();
    assert.deepEqual(calls, [
      { path: REFRESH_PATH, method: 'POST' },
      { path: USAGE_PATH, method: 'GET' },
    ]);
    assert.equal(store.getSnapshot().refreshing, false);
  });

  it('keeps polling when the refresh verb fails', async () => {
    const { store, calls } = harness((path) => {
      if (path === REFRESH_PATH) throw new Error('boom');
      return ok();
    });
    store.start();
    await tick();
    await store.refresh();
    assert.equal(calls.filter(call => call.path === USAGE_PATH).length >= 2, true);
    assert.equal(store.getSnapshot().phase, 'ready');
  });

  it('notifies subscribers and allows unsubscribe', async () => {
    const { store } = harness(ok);
    const seen = [];
    const unsubscribe = store.subscribe((snapshot) => { seen.push(snapshot.phase); });
    store.start();
    await tick();
    assert.deepEqual(seen, ['ready']);
    unsubscribe();
    await store.load();
    assert.deepEqual(seen, ['ready']);
  });

  it('survives a subscriber that throws', async () => {
    const { store } = harness(ok);
    store.subscribe(() => { throw new Error('listener fault'); });
    store.start();
    await tick();
    assert.equal(store.getSnapshot().phase, 'ready');
  });

  it('reports invalid-payload for a body it cannot read', async () => {
    const { store } = harness(() => ({ status: 200, ok: true, body: { ok: true, buckets: 'nope' } }));
    store.start();
    await tick();
    assert.equal(store.getSnapshot().errorCode, 'invalid-payload');
  });
});

describe('apply', () => {
  /** Fake client context capturing effects, locale seats and slot entries. */
  function makeCtx() {
    const effects = [];
    const localeRegistrations = [];
    const registrations = [];
    return {
      effects,
      localeRegistrations,
      registrations,
      ctx: {
        effect(fn, label) {
          const dispose = fn();
          effects.push({ label, dispose });
          return dispose;
        },
        locale: {
          register(ns, catalog) {
            localeRegistrations.push({ ns, catalog });
            return () => {};
          },
          bind() {
            return makeT('en');
          },
        },
        slots: {
          inject(name, factory) {
            return factory(name);
          },
          register(options, component) {
            registrations.push({ options, component });
            return () => {};
          },
        },
      },
    };
  }

  it('registers dictionaries, stylesheet, polling and the composer entry', () => {
    const { plugin: fresh, sandbox } = loadPlugin();
    const { ctx, effects, localeRegistrations, registrations } = makeCtx();

    fresh.apply(ctx);

    assert.equal(localeRegistrations.length, 1);
    assert.equal(localeRegistrations[0].ns, 'usage-meter');
    assert.equal(typeof localeRegistrations[0].catalog.en, 'object');
    assert.equal(typeof localeRegistrations[0].catalog.zh, 'object');

    assert.equal(effects.length, 3);
    for (const effect of effects) {
      assert.equal(effect.label.startsWith('usage-meter:'), true, effect.label);
      assert.equal(typeof effect.dispose, 'function');
    }

    // Polling now belongs to the mounted cluster (one store per provider), so
    // apply() itself starts no timer; a dock render does.
    assert.equal(sandbox.__intervals.started.length, 0);

    assert.equal(registrations.length, 1);
    const { options, component } = registrations[0];
    assert.equal(options.name, 'conversation.composer.dock');
    assert.equal(options.id, 'usage-meter');
    assert.equal(options.order, 50);
    assert.equal(options.locale, 'usage-meter');
    assert.equal(options.registrant, 'dsh-usage-meter');
    assert.equal(typeof component, 'function');
    const store = {};
    ctx.modelDirectories = { directoryFor(id) { assert.equal(id, 'session-b'); return { store }; } };
    assert.equal(options.inject('session-b').meterDirectory, store);

    // Disposers are safe to run twice.
    for (const effect of effects) effect.dispose();
    for (const effect of effects) effect.dispose();
    assert.equal(sandbox.__intervals.cleared.length, 0, 'nothing to clear before a dock renders');
  });

  it('renders one dock button', () => {
    const { plugin: fresh } = loadPlugin();
    const { UsageIndicator } = fresh.internals;
    const snapshot = { phase: 'ready', usage: usagePayload(), errorCode: null, refreshing: false };
    const store = {
      getSnapshot: () => snapshot,
      subscribe: () => () => {},
      refresh: () => {},
      start: () => () => {},
    };
    const tree = UsageIndicator({ t: makeT('en'), store, meta: { id: 'minimax', short: 'MM', label: 'MiniMax M Plan' } });
    const pills = findAll(tree, node => node.props['data-usage-meter'] === 'pill');
    assert.equal(pills.length, 1);
    assert.equal(pills[0].props.type, 'button');
    assert.equal(pills[0].props['aria-haspopup'], 'dialog');
    assert.equal(pills[0].props['aria-expanded'], false);
    const text = textsOf(tree).join(' ');
    assert.match(text, /MM/);
    assert.equal(cjk(text), false);
  });

  it('shows the provider logo instead of the short name', () => {
    const { plugin: fresh } = loadPlugin();
    const { UsageIndicator } = fresh.internals;
    const snapshot = { phase: 'ready', usage: usagePayload(), errorCode: null, refreshing: false };
    const store = {
      getSnapshot: () => snapshot,
      subscribe: () => () => {},
      refresh: () => {},
      start: () => () => {},
    };
    const tree = UsageIndicator({
      t: makeT('en'),
      store,
      meta: {
        id: 'minimax',
        short: 'MM',
        label: 'MiniMax M Plan',
        icon: '/api/dsh-usage-meter/icon?provider=minimax',
        monoIcon: false,
      },
    });
    const pill = findAll(tree, node => node.props['data-usage-meter'] === 'pill')[0];
    const icons = findAll(pill, node => node.props['data-usage-meter'] === 'icon');
    assert.equal(icons.length, 1);
    assert.equal(icons[0].type, 'img');
    assert.equal(icons[0].props.src, '/api/dsh-usage-meter/icon?provider=minimax');
    assert.equal(icons[0].props.alt, '');
    assert.equal(textsOf(pill).join(''), '25%');
    assert.match(pill.props['aria-label'], /MiniMax M Plan/);
  });

  it('requires both an enabled model group and an available usage provider', () => {
    const groups = ['opencode-go', 'minimax', 'empty'].map(id => ({ id, models: id === 'empty' ? [] : [{}] }));
    const entries = ['opencode-go', 'minimax', 'empty', 'absent'].map(id => ({ id, implemented: true, available: id !== 'minimax' }));
    const filter = plugin.internals.connectedPlans;
    assert.deepEqual(Array.from(filter(entries, groups), entry => entry.id), ['opencode-go']);
    assert.equal(filter(entries, []).length, 0);
    assert.equal(filter([{ id: 'minimax', implemented: false, available: true }], groups).length, 0);
    assert.equal(filter([{ id: 'minimax', available: true }], groups).length, 0);
  });

  it('follows the billing provider unless explicitly pinned, without guessing another plan', () => {
    const { selectPlan } = plugin.internals;
    const entries = [{ id: 'opencode-go' }, { id: 'minimax' }];
    assert.equal(selectPlan(entries, 'opencode-go', null), entries[0]);
    assert.equal(selectPlan(entries, 'minimax', null), entries[1]);
    assert.equal(selectPlan(entries, 'minimax', 'opencode-go'), entries[0]);
    assert.equal(selectPlan(entries, 'minimax', 'gone'), entries[1]);
    assert.equal(selectPlan(entries, 'other', null), null);
  });

  it('shows the official OpenCode logo, extra count and no dot, with a neutral unmatched state', () => {
    const store = { getSnapshot: () => ({ usage: usagePayload(), errorCode: null }), subscribe: () => () => {} };
    const props = { store, t: makeT('en'), entries: [{ id: 'opencode-go' }, { id: 'minimax' }] };
    const tree = UsageIndicator({ ...props, meta: { id: 'opencode-go', label: 'OpenCode Go', icon: '/api/dsh-usage-meter/icon?provider=opencode-go', monoIcon: true } });
    assert.equal(textsOf(tree).join(''), '25%+1');
    const logo = findAll(tree, n => n.props['data-mono'] === 'mask')[0];
    assert.match(logo.props.style.maskImage, /icon\?provider=opencode-go&v=/);
    assert.equal(findAll(tree, n => n.props['data-usage-meter'] === 'dot').length, 0);
    const neutral = UsageIndicator({ ...props, meta: null });
    assert.equal(textsOf(neutral).join(''), 'Plans2');
    const button = findAll(neutral, n => n.props['data-usage-meter'] === 'pill')[0];
    assert.match(button.props.title, /No quota data/);
  });

  it('renders a mono logo as a theme-aware mask', () => {
    const { plugin: fresh } = loadPlugin();
    const { UsageIndicator } = fresh.internals;
    const snapshot = { phase: 'loading', usage: null, errorCode: null, refreshing: false };
    const store = {
      getSnapshot: () => snapshot,
      subscribe: () => () => {},
      refresh: () => {},
      start: () => () => {},
    };
    const tree = UsageIndicator({
      t: makeT('en'),
      store,
      meta: {
        id: 'other-mono',
        short: 'Go',
        label: 'OpenCode Go',
        icon: '/api/dsh-usage-meter/icon?provider=opencode-go',
        monoIcon: true,
      },
    });
    const pill = findAll(tree, node => node.props['data-usage-meter'] === 'pill')[0];
    const mask = findAll(pill, node => node.props['data-mono'] === 'mask')[0];
    assert.equal(mask.type, 'span');
    assert.match(mask.props.style.maskImage, /icon\?provider=opencode-go/);
    assert.equal(textsOf(pill).join(''), '…');
  });

  it('asks the host for the provider named on the store', async () => {
    const { plugin: fresh } = loadPlugin();
    const { createUsageStore } = fresh.internals;
    const calls = [];
    const store = createUsageStore({
      provider: 'minimax',
      request: async (path) => {
        calls.push(path);
        return { status: 200, ok: true, body: usagePayload() };
      },
      setTimer: () => 1,
      clearTimer: () => {},
      target: null,
    });
    await store.load();
    assert.deepEqual(calls, ['/api/dsh-usage-meter/usage?provider=minimax']);
    store.stop();
  });

  it('declares the slot, directory and locale services', () => {
    assert.deepEqual([...plugin.inject].sort(), ['locale', 'modelDirectories', 'slots']);
    assert.equal(typeof plugin.apply, 'function');
  });
});

describe('rendering', () => {
  /** Store stub whose snapshot never changes. */
  function staticStore(snapshot) {
    return { getSnapshot: () => snapshot, subscribe: () => () => {}, refresh: () => {}, load: () => {} };
  }

  const ready = {
    phase: 'ready',
    usage: usagePayload(),
    errorCode: null,
    refreshing: false,
  };

  it('shows the monthly percent on the pill', () => {
    const tree = UsageIndicator({ t: makeT('en'), store: staticStore(ready) });
    const pills = findAll(tree, node => node.props['data-usage-meter'] === 'pill');
    assert.equal(textsOf(pills[0]).join(''), 'Go 25%');
    assert.equal(pills[0].props['data-tone'], 'normal');
  });

  it('moves the pill tone with the percent', () => {
    const warn = { ...ready, usage: usagePayload({ buckets: [
      { id: 'monthly', percent: 72, status: 'ok', resetsAt: null, remainingUsd: 2.8 },
    ] }) };
    const danger = { ...ready, usage: usagePayload({ buckets: [
      { id: 'monthly', percent: 91, status: 'ok', resetsAt: null, remainingUsd: 0.9 },
    ] }) };
    const warnTree = UsageIndicator({ t: makeT('en'), store: staticStore(warn) });
    const dangerTree = UsageIndicator({ t: makeT('en'), store: staticStore(danger) });
    assert.equal(findAll(warnTree, n => n.props['data-usage-meter'] === 'pill')[0].props['data-tone'], 'warn');
    assert.equal(findAll(dangerTree, n => n.props['data-usage-meter'] === 'pill')[0].props['data-tone'], 'danger');
  });

  it('falls back to an em dash while loading or without data', () => {
    const loading = UsageIndicator({
      t: makeT('en'),
      store: staticStore({ phase: 'loading', usage: null, errorCode: null, refreshing: false }),
    });
    assert.equal(textsOf(findAll(loading, n => n.props['data-usage-meter'] === 'pill')[0]).join(''), 'Go …');

    const empty = UsageIndicator({
      t: makeT('en'),
      store: staticStore({ phase: 'ready', usage: usagePayload({ buckets: [] }), errorCode: null, refreshing: false }),
    });
    assert.equal(textsOf(findAll(empty, n => n.props['data-usage-meter'] === 'pill')[0]).join(''), 'Go —');
  });

  it('renders three buckets with percent, countdown, remaining and refresh', () => {
    const position = placePanel({ top: 10, bottom: 30, right: 900 }, { width: 1_000, height: 800 });
    const tree = UsagePanel({
      t: makeT('en'),
      snapshot: ready,
      position,
      nowMs: NOW,
      panelRef: { current: null },
      onRefresh: () => {},
    });

    const rows = findAll(tree, node => typeof node.props['data-bucket'] === 'string');
    assert.deepEqual([...rows.map(row => row.props['data-bucket'])], ['rolling', 'weekly', 'monthly']);

    const text = textsOf(tree).join(' ');
    assert.equal(text.includes('OpenCode Go usage'), true);
    assert.equal(text.includes('Plan: Go'), true);
    assert.equal(text.includes('5 hours'), true);
    assert.equal(text.includes('This week'), true);
    assert.equal(text.includes('This month'), true);
    assert.equal(text.includes("25% used"), true);
    assert.equal(text.includes('Resets in 2h'), true);
    assert.equal(text.includes('Resets in 3d 4h'), true);
    assert.equal(text.includes('≈ $7.50 left'), true);
    assert.equal(text.includes('Plan price') || text.includes('estimated from the plan price'), true);
    assert.equal(text.includes('Refresh'), true);
    assert.equal(text.includes('$10.00/month'), true);

    const bars = findAll(tree, node => node.props.role === 'progressbar');
    assert.equal(bars.length, 3);
    assert.deepEqual([...bars.map(bar => bar.props['aria-valuenow'])], [20, 50, 25]);

    const dialog = findAll(tree, node => node.props.role === 'dialog');
    assert.equal(dialog.length, 1);
    assert.equal(dialog[0].props['data-usage-meter'], 'panel');
    assert.equal(cjk(text), false);
  });

  it('renders localized zh copy without falling back to keys', () => {
    const tree = UsagePanel({
      t: makeT('zh'),
      snapshot: ready,
      position: placePanel({ top: 10, bottom: 30, right: 900 }, { width: 1_000, height: 800 }),
      nowMs: NOW,
      panelRef: { current: null },
      onRefresh: () => {},
    });
    const text = textsOf(tree).join(' ');
    assert.equal(text.includes('OpenCode Go 用量'), true);
    assert.equal(text.includes('5 小时'), true);
    assert.equal(text.includes('本周'), true);
    assert.equal(text.includes('本月'), true);
    assert.equal(text.includes('已用 25%'), true);
    assert.equal(text.includes('2 小时后重置'), true);
    assert.equal(text.includes('剩余约 $7.50'), true);
    assert.equal(text.includes('刷新'), true);
    assert.equal(cjk(text), true);
    assert.equal(/\b(?:panel|bucket|time|relative|refresh|error|pill|plan)\.[a-z-]+/i.test(text), false);
  });

  it('renders a skeleton while loading', () => {
    const tree = UsagePanel({
      t: makeT('en'),
      snapshot: { phase: 'loading', usage: null, errorCode: null, refreshing: false },
      position: null,
      nowMs: NOW,
      panelRef: { current: null },
      onRefresh: () => {},
    });
    const status = findAll(tree, node => node.props.role === 'status');
    assert.equal(status.length, 1);
    assert.equal(status[0].props['aria-label'], 'Loading usage');
    assert.equal(findAll(tree, node => node.props['data-bucket'] !== undefined).length, 0);
  });

  it('renders the contract copy for every error code plus a retry verb', () => {
    for (const code of KNOWN_ERROR_CODES) {
      const tree = UsagePanel({
        t: makeT('zh'),
        snapshot: { phase: 'error', usage: null, errorCode: code, refreshing: false },
        position: null,
        nowMs: NOW,
        panelRef: { current: null },
        onRefresh: () => {},
      });
      const alerts = findAll(tree, node => node.props.role === 'alert');
      assert.equal(alerts.length, 1, code);
      assert.equal(alerts[0].props['data-error-code'], code);
      const text = textsOf(tree).join(' ');
      assert.equal(text.includes(dictionaries.zh[`error.${code}`]), true, code);
      assert.equal(text.includes('读取 OpenCode Go 用量失败'), true, code);
    }
  });

  it('marks a stale snapshot with the reminder and the fetch time', () => {
    const old = usagePayload({ fetchedAt: new Date(NOW - 3 * REFRESH_MS).toISOString() });
    const tree = UsagePanel({
      t: makeT('en'),
      snapshot: { phase: 'ready', usage: old, errorCode: null, refreshing: false },
      position: null,
      nowMs: NOW,
      panelRef: { current: null },
      onRefresh: () => {},
    });
    const stale = findAll(tree, node => node.props['data-usage-meter'] === 'stale');
    assert.equal(stale.length, 1);
    assert.equal(textsOf(stale[0]).join(' ').includes('Not refreshed for over'), true);

    const flagged = usagePayload({ stale: true, fetchedAt: new Date(NOW - 120_000).toISOString() });
    const kept = UsagePanel({
      t: makeT('en'),
      snapshot: { phase: 'ready', usage: flagged, errorCode: null, refreshing: false },
      position: null,
      nowMs: NOW,
      panelRef: { current: null },
      onRefresh: () => {},
    });
    const keptStale = findAll(kept, node => node.props['data-usage-meter'] === 'stale');
    assert.equal(textsOf(keptStale[0]).join(' ').includes('Showing the last values saved'), true);
  });

  it('disables the refresh verb while refreshing', () => {
    const tree = UsagePanel({
      t: makeT('en'),
      snapshot: { ...ready, refreshing: true },
      position: null,
      nowMs: NOW,
      panelRef: { current: null },
      onRefresh: () => {},
    });
    const buttons = findAll(tree, node => node.props.className === 'dsgo-button');
    assert.equal(buttons.length, 1);
    assert.equal(buttons[0].props.disabled, true);
    assert.equal(textsOf(buttons[0]).join(''), 'Refreshing…');
  });
});

describe('source constraints', () => {
  it('touches the host DOM only through its own stylesheet', () => {
    // The composer dock styles every direct child, so an inline <style> shows
    // up as text; the sheet lives in <head> and is removed by its effect.
    assert.equal(CLIENT_SOURCE.split('document.head.appendChild').length - 1, 1);
    assert.equal(CLIENT_SOURCE.split('document.createElement').length - 1, 1);
    assert.equal(CLIENT_SOURCE.includes("createElement('style')"), true);
    assert.equal(CLIENT_SOURCE.includes('insertBefore'), false);
    assert.equal(CLIENT_SOURCE.includes('innerHTML'), false);
    assert.equal(/querySelector|getElementById|classList|setAttribute\('style'/.test(CLIENT_SOURCE), false);
  });

  it('requests only same-origin relative paths', () => {
    assert.equal(/fetch\(\s*['"`]https?:/.test(CLIENT_SOURCE), false);
    assert.equal(/fetch\(\s*['"`]\/\//.test(CLIENT_SOURCE), false);
    assert.equal(CLIENT_SOURCE.includes(`'${USAGE_PATH}'`), true);
    assert.equal(CLIENT_SOURCE.includes(`'${REFRESH_PATH}'`), true);
    assert.equal(CLIENT_SOURCE.includes('location.origin'), false);
  });

  it('uses only --dsw-alias-* theme variables', () => {
    const names = [...CLIENT_SOURCE.matchAll(/var\((--[a-z0-9-]+)/g)].map(match => match[1]);
    assert.equal(names.length > 0, true);
    for (const name of names) assert.equal(name.startsWith('--dsw-alias-'), true, name);
  });

  it('does not require a Harness Client package', () => {
    assert.equal(CLIENT_SOURCE.includes('@deepseek-ai/dsh-client'), false);
    assert.equal(CLIENT_SOURCE.includes('@deepseek-ai/cordis'), false);
  });

  it('keeps Chinese strings inside the dictionaries only', () => {
    const withoutDictionaries = CLIENT_SOURCE.replace(/const dictionaries = \{[\s\S]*?\n    \};/, '');
    assert.equal(withoutDictionaries.length < CLIENT_SOURCE.length, true);
    assert.equal(cjk(withoutDictionaries), false);
  });

  it('declares its slot entry with the contract identity', () => {
    assert.equal(CLIENT_SOURCE.includes("'conversation.composer.dock'"), true);
    assert.equal(CLIENT_SOURCE.includes("id: 'usage-meter'"), true);
    assert.equal(CLIENT_SOURCE.includes('order: 50'), true);
  });
});
