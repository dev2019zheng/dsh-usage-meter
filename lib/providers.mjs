/**
 * Provider registry for dsh-usage-meter.
 *
 * A "provider" is one upstream plan vendor (OpenCode Go today; MiniMax, Kimi,
 * ZCode and DeepSeek's own plans are the intended next entries). The registry
 * carries metadata only — no secrets, no fetch logic. Each implemented entry
 * must agree with the implementation in lib/usage.mjs; tests/host.test.mjs
 * enforces that agreement so the two cannot drift silently.
 *
 * Adding a vendor:
 *   1. add an entry here with `implemented: false` (metadata + docs first),
 *   2. implement its key chain + fetch + normalization in lib/usage.mjs,
 *   3. flip `implemented` to true and extend the drift-guard test,
 *   4. drop a docs/providers/<id>.md contract next to the OpenCode one.
 *
 * @module dsh-usage-meter/providers
 */

/**
 * @typedef {object} ProviderDescriptor
 * @property {string} id - stable route/config id, e.g. `opencode-go`.
 * @property {string} label - display name shown in the pill and panel.
 * @property {string} short - compact pill prefix, e.g. `Go` or `MM`.
 * @property {string} vendor - product family, for grouping future entries.
 * @property {boolean} implemented - whether lib/usage.mjs can serve this provider.
 * @property {string} endpoint - default upstream usage URL.
 * @property {string} apiKeyEnv - default environment variable carrying the key.
 * @property {string} defaultPlan - plan tier used when config omits `plan`.
 * @property {Record<string, { label: string, monthlyUsd: number }>} plans - plan tiers.
 * @property {Array<{ id: string, label: string, share: number }>} buckets - quota windows.
 * @property {string} docs - contract path, relative to the bundle root.
 * @property {{ path: string, type: string, mono: boolean }} [icon] - bundled logo; `mono` marks a mask-rendered glyph that follows the text color.
 */

/** @type {Record<string, ProviderDescriptor>} */
export const PROVIDERS = {
  'opencode-go': {
    id: 'opencode-go',
    label: 'OpenCode Go',
    short: 'Go',
    vendor: 'OpenCode',
    implemented: true,
    endpoint: 'https://opencode.ai/zen/go/v1/usage',
    apiKeyEnv: 'OPENCODE_GO_API_KEY',
    defaultPlan: 'go',
    plans: {
      go: { label: 'Go', monthlyUsd: 10 },
      'go-plus': { label: 'Go Plus', monthlyUsd: 40 },
      'go-teams': { label: 'Go Teams', monthlyUsd: 20 },
    },
    buckets: [
      { id: 'rolling', label: '5 小时', share: 0.2 },
      { id: 'weekly', label: '本周', share: 0.5 },
      { id: 'monthly', label: '本月', share: 1 },
    ],
    docs: 'docs/providers/opencode-go.md',
    icon: { path: 'icons/opencode-go.svg', type: 'image/svg+xml', mono: true },
  },
  minimax: {
    id: 'minimax',
    label: 'MiniMax M Plan',
    short: 'MM',
    vendor: 'MiniMax',
    implemented: true,
    endpoint: 'https://api.minimaxi.com/v1/token_plan/remains',
    apiKeyEnv: 'MINIMAX_API_KEY',
    defaultPlan: 'go',
    // M Plan tiers carry no public USD figure, so monthlyUsd stays 0 and the
    // client omits the currency line for this provider.
    plans: {
      go: { label: 'Go', monthlyUsd: 0 },
      explore: { label: 'Explore', monthlyUsd: 0 },
      build: { label: 'Build', monthlyUsd: 0 },
      scale: { label: 'Scale', monthlyUsd: 0 },
    },
    buckets: [
      { id: 'rolling', label: '5 小时', share: 0 },
      { id: 'weekly', label: '本周', share: 0 },
    ],
    docs: 'docs/providers/minimax.md',
    icon: { path: 'icons/minimax.png', type: 'image/png', mono: false },
  },
};

/** Provider used when config omits `provider`. */
export const DEFAULT_PROVIDER = 'opencode-go';

/**
 * Vendors on the roadmap. Metadata only: they are not selectable until an
 * implementation lands and they are moved into {@link PROVIDERS}.
 * @type {Array<{ id: string, label: string, vendor: string, note: string }>}
 */
export const PLANNED_PROVIDERS = [
  { id: 'kimi', label: 'Kimi', vendor: 'Moonshot', note: '按会员周期额度计' },
  { id: 'zcode', label: 'ZCode', vendor: 'Z.ai', note: '按 Coding Plan 额度计' },
  { id: 'deepseek', label: 'DeepSeek', vendor: 'DeepSeek', note: '官方余额/用量接口' },
];

/**
 * Resolve one provider descriptor, falling back to the default.
 * @param {unknown} id - configured or requested provider id.
 * @returns {ProviderDescriptor} descriptor, never null.
 */
export function resolveProvider(id) {
  if (typeof id === 'string' && Object.hasOwn(PROVIDERS, id)) {
    return PROVIDERS[id];
  }
  return PROVIDERS[DEFAULT_PROVIDER];
}

/**
 * Public provider list for `GET /api/dsh-usage-meter/providers`.
 * Never includes key material — only variable names and URLs.
 * @returns {Array<object>} serializable descriptors.
 */
export function listProviders() {
  return Object.values(PROVIDERS).map((provider) => ({
    id: provider.id,
    label: provider.label,
    short: provider.short,
    vendor: provider.vendor,
    implemented: provider.implemented,
    defaultPlan: provider.defaultPlan,
    plans: Object.fromEntries(
      Object.entries(provider.plans).map(([tier, plan]) => [tier, { label: plan.label, monthlyUsd: plan.monthlyUsd }]),
    ),
    buckets: provider.buckets.map((bucket) => ({ id: bucket.id, label: bucket.label, share: bucket.share })),
    apiKeyEnv: provider.apiKeyEnv,
    endpoint: provider.endpoint,
    docs: provider.docs,
  }));
}
