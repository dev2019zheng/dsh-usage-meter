/**
 * Client half of dsh-usage-meter.
 *
 * Renders the OpenCode Go quota chip in the composer dock
 * (`conversation.composer.dock`, id `usage-meter`, order 50) — the row that
 * also carries the context meter, so the chip is visible on desktop and on
 * the mobile layout where the session header utilities are hidden — and a
 * three-bucket popover portaled to `document.body`.
 *
 * Contract: docs/providers/opencode-go.md (v1). The Host answers
 * `GET /api/dsh-usage-meter/usage` with the normalized object; the
 * refresh verb is `POST /api/dsh-usage-meter/refresh`. Both are
 * same-origin, relative paths — this module never builds an absolute URL and
 * never writes configuration.
 *
 * The factory stays side-effect free: dictionaries, the poll store, and the
 * slot entry are registered inside `apply`, each through `ctx.effect`, so
 * unload/reload removes the timer, the visibility listener, and the entry.
 */
window.__ModuleLoader__.load({
  id: 'dsh-usage-meter',
  factory(require) {
    const React = require('react');
    const { createPortal } = require('react-dom');
    const h = React.createElement;

    /** Client locale namespace owned by this plugin. */
    const NS = 'usage-meter';

    /** Same-origin, host-relative routes from contract §4. */
    const USAGE_PATH = '/api/dsh-usage-meter/usage';
    const REFRESH_PATH = '/api/dsh-usage-meter/refresh';
    const PROVIDERS_PATH = '/api/dsh-usage-meter/providers';

    /** Poll cadence; §5 sets the Host cache TTL to the same 60s. */
    const REFRESH_MS = 60_000;
    /** A snapshot older than two polls is highlighted as stale (UI rule). */
    const STALE_FACTOR = 2;
    /** Per-request ceiling; the Host bounds the upstream at 8s. */
    const REQUEST_TIMEOUT_MS = 8_000;
    /** Countdown/relative-time refresh while the popover is open. */
    const TICK_MS = 30_000;
    /** Popover width in CSS pixels. */
    const PANEL_WIDTH = 320;

    /** Fixed contract order and the locale label key of each bucket. */
    const BUCKET_IDS = ['rolling', 'weekly', 'monthly'];
    const BUCKET_LABEL_KEY = {
      rolling: 'bucket.rolling',
      weekly: 'bucket.weekly',
      monthly: 'bucket.monthly',
    };

    /** §4 error codes; anything else degrades to `upstream-error`. */
    const KNOWN_ERROR_CODES = [
      'no-key',
      'upstream-401',
      'upstream-403',
      'upstream-429',
      'timeout',
      'upstream-error',
      'invalid-payload',
    ];
    const KNOWN_ERROR_SET = new Set(KNOWN_ERROR_CODES);

    /** Pill tone thresholds (used percent): <60 normal, 60–84 warn, ≥85 danger. */
    const WARN_PERCENT = 60;
    const DANGER_PERCENT = 85;

    /**
     * Copy for every visible string, keyed once and translated through
     * `ctx.locale`. `placeholder` + `glossary` reject missing keys at load.
     */
    const dictionaries = {
      en: {
        'pill.value': '{name} {percent}%',
        'pill.unknown': '{name} —',
        'pill.loading': '{name} …',
        'pill.title': '{name} usage: {percent}% of the quota used',
        'pill.titleLoading': 'OpenCode Go usage: loading',
        'pill.titleUnavailable': 'OpenCode Go usage: unavailable',
        'pill.icon.value': '{percent}%',
        'pill.icon.unknown': '—',
        'pill.icon.loading': '…',

        'panel.title': '{name} usage',
        'panel.plan': 'Plan: {plan}',
        'panel.updated': 'Updated {time}',
        'panel.stale': 'Showing the last values saved {time}',
        'panel.staleHint': 'Not refreshed for over {minutes} minutes',
        'panel.estimate': 'Amounts are estimated from the plan price ({price}/month).',

        'bucket.rolling': '5 hours',
        'bucket.weekly': 'This week',
        'bucket.monthly': 'This month',
        'bucket.percent': '{percent}% used',
        'bucket.unknown': 'No data',
        'bucket.rateLimited': 'Limit reached',
        'bucket.resetsIn': 'Resets in {time}',
        'bucket.resetsSoon': 'Resetting any moment',
        'bucket.remaining': '≈ {amount} left',

        'plan.go': 'Go',
        'plan.go-plus': 'Go Plus',
        'plan.go-teams': 'Go Teams',

        'time.days': '{value}d',
        'time.daysHours': '{days}d {hours}h',
        'time.hours': '{value}h',
        'time.hoursMinutes': '{hours}h {minutes}m',
        'time.minutes': '{value}m',
        'time.lessThanMinute': 'less than a minute',

        'relative.justNow': 'just now',
        'relative.seconds': '{value}s ago',
        'relative.minutes': '{value}m ago',
        'relative.hours': '{value}h ago',
        'relative.days': '{value}d ago',

        'refresh.action': 'Refresh',
        'refresh.busy': 'Refreshing…',
        'loading.label': 'Loading usage',

        'error.title': 'Failed to read OpenCode Go usage',
        'error.retry': 'Retry',
        'error.no-key': 'No OpenCode Go key found. Set OPENCODE_GO_API_KEY.',
        'error.upstream-401': 'The key is invalid or expired. Update your OpenCode Go key.',
        'error.upstream-403': 'This key does not include OpenCode Go. Check the subscription.',
        'error.upstream-429': 'Too many requests. Try again shortly.',
        'error.timeout': 'Connecting to OpenCode timed out. It will retry automatically.',
        'error.upstream-error': 'OpenCode is having trouble. Try again later.',
        'error.invalid-payload': 'OpenCode returned data this plugin could not read.',
      },
      zh: {
        'pill.value': '{name} {percent}%',
        'pill.unknown': '{name} —',
        'pill.loading': '{name} …',
        'pill.title': '{name} 用量：额度已用 {percent}%',
        'pill.titleLoading': 'OpenCode Go 用量：读取中',
        'pill.titleUnavailable': 'OpenCode Go 用量：暂无数据',
        'pill.icon.value': '{percent}%',
        'pill.icon.unknown': '—',
        'pill.icon.loading': '…',

        'panel.title': '{name} 用量',
        'panel.plan': '套餐：{plan}',
        'panel.updated': '更新于 {time}',
        'panel.stale': '当前显示 {time} 保存的上次数据',
        'panel.staleHint': '已超过 {minutes} 分钟未刷新',
        'panel.estimate': '金额按套餐月价（{price}/月）估算。',

        'bucket.rolling': '5 小时',
        'bucket.weekly': '本周',
        'bucket.monthly': '本月',
        'bucket.percent': '已用 {percent}%',
        'bucket.unknown': '暂无数据',
        'bucket.rateLimited': '额度已用尽',
        'bucket.resetsIn': '{time}后重置',
        'bucket.resetsSoon': '即将重置',
        'bucket.remaining': '剩余约 {amount}',

        'plan.go': 'Go',
        'plan.go-plus': 'Go Plus',
        'plan.go-teams': 'Go Teams',

        'time.days': '{value} 天',
        'time.daysHours': '{days} 天 {hours} 小时',
        'time.hours': '{value} 小时',
        'time.hoursMinutes': '{hours} 小时 {minutes} 分钟',
        'time.minutes': '{value} 分钟',
        'time.lessThanMinute': '不到 1 分钟',

        'relative.justNow': '刚刚',
        'relative.seconds': '{value} 秒前',
        'relative.minutes': '{value} 分钟前',
        'relative.hours': '{value} 小时前',
        'relative.days': '{value} 天前',

        'refresh.action': '刷新',
        'refresh.busy': '刷新中…',
        'loading.label': '正在读取用量',

        'error.title': '读取 OpenCode Go 用量失败',
        'error.retry': '重试',
        'error.no-key': '未找到 OpenCode Go 密钥，请设置 OPENCODE_GO_API_KEY',
        'error.upstream-401': '密钥无效或已失效，请更新 OpenCode Go 密钥',
        'error.upstream-403': '该密钥未开通 OpenCode Go，请检查订阅状态',
        'error.upstream-429': '请求过于频繁，请稍后重试',
        'error.timeout': '连接 OpenCode 超时，稍后将自动重试',
        'error.upstream-error': 'OpenCode 服务异常，请稍后重试',
        'error.invalid-payload': 'OpenCode 返回了无法识别的数据',
      },
    };

    /**
     * Component-local stylesheet, rendered once with the pill so unmounting
     * removes it. Every color and surface is an inherited `--dsw-alias-*`
     * theme token; no literal palette values and no host DOM mutation.
     */
    const CSS_TEXT = `
[data-usage-meter="root"] { position: relative; display: inline-flex; flex: none; align-self: center; }
[data-usage-meter="pill"] {
  display: inline-flex; align-items: center; gap: 6px; flex: none;
  margin: 0; padding: 1px 8px;
  border: 1px solid var(--dsw-alias-border-l1); border-radius: 999px;
  background: transparent; color: var(--dsw-alias-label-secondary);
  font: inherit; font-variant-numeric: tabular-nums;
  white-space: nowrap; cursor: pointer;
}
[data-usage-meter="pill"]:hover { background: var(--dsw-alias-interactive-bg-hover); }
[data-usage-meter="icon"] {
  display: block; flex: none; width: 14px; height: 14px; border-radius: 4px;
}
[data-usage-meter="icon"][data-mono="mask"] {
  background-color: currentColor;
  -webkit-mask-repeat: no-repeat; mask-repeat: no-repeat;
  -webkit-mask-position: center; mask-position: center;
  -webkit-mask-size: contain; mask-size: contain;
}
[data-usage-meter="pill"]:focus-visible {
  outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 2px;
}
[data-usage-meter="pill"][data-tone="warn"] {
  color: var(--dsw-alias-state-warn-label);
  border-color: var(--dsw-alias-state-warn-primary);
}
[data-usage-meter="pill"][data-tone="danger"] {
  color: var(--dsw-alias-state-error-primary);
  border-color: var(--dsw-alias-state-error-primary);
}
[data-usage-meter="dot"] {
  width: 6px; height: 6px; border-radius: 50%;
  background: currentColor; opacity: 0.55; flex: none;
}
[data-usage-meter="panel"] {
  position: fixed; z-index: 1000; box-sizing: border-box;
  display: flex; flex-direction: column; gap: 10px;
  padding: 12px; overflow: auto;
  border: 1px solid var(--dsw-alias-border-l2); border-radius: 12px;
  background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary);
  font-size: 13px; line-height: 18px;
  box-shadow: 0 10px 30px var(--dsw-alias-bg-mask-1);
}
.dsgo-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.dsgo-title { font-weight: 600; }
.dsgo-meta { display: flex; flex-wrap: wrap; gap: 2px 10px; color: var(--dsw-alias-label-tertiary); font-size: 12px; }
.dsgo-button {
  flex: none; margin: 0; padding: 2px 8px;
  border: 1px solid var(--dsw-alias-border-l1); border-radius: 6px;
  background: transparent; color: var(--dsw-alias-label-secondary);
  font: inherit; font-size: 12px; cursor: pointer;
}
.dsgo-button:hover { background: var(--dsw-alias-interactive-bg-hover); }
.dsgo-button:disabled { color: var(--dsw-alias-label-dimmed); cursor: default; }
.dsgo-buckets { display: flex; flex-direction: column; gap: 10px; margin: 0; padding: 0; list-style: none; }
.dsgo-bucket { display: flex; flex-direction: column; gap: 4px; }
.dsgo-row { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; }
.dsgo-label { color: var(--dsw-alias-label-secondary); }
.dsgo-percent { font-variant-numeric: tabular-nums; }
.dsgo-track { height: 6px; border-radius: 999px; background: var(--dsw-alias-bg-skeleton); overflow: hidden; }
.dsgo-fill { height: 100%; border-radius: 999px; background: var(--dsw-alias-brand-primary); }
.dsgo-bucket[data-tone="warn"] .dsgo-fill { background: var(--dsw-alias-state-warn-primary); }
.dsgo-bucket[data-tone="danger"] .dsgo-fill { background: var(--dsw-alias-state-error-primary); }
.dsgo-foot { display: flex; flex-wrap: wrap; gap: 2px 10px; color: var(--dsw-alias-label-tertiary); font-size: 12px; }
.dsgo-badge { color: var(--dsw-alias-state-error-primary); }
.dsgo-hint { color: var(--dsw-alias-label-tertiary); font-size: 12px; }
.dsgo-error {
  display: flex; flex-direction: column; align-items: flex-start; gap: 6px;
  padding: 8px 10px;
  border: 1px solid var(--dsw-alias-border-l2); border-radius: 8px;
  background: var(--dsw-alias-bg-layer-3);
}
.dsgo-error-title { color: var(--dsw-alias-state-error-primary); font-weight: 600; }
.dsgo-error-message { color: var(--dsw-alias-label-secondary); }
.dsgo-skeleton { height: 6px; border-radius: 999px; background: var(--dsw-alias-bg-skeleton); }
.dsgo-skeleton-row { display: flex; flex-direction: column; gap: 6px; }
.dsgo-skeleton-title { width: 40%; height: 10px; }
.dsgo-skeleton-bar { width: 100%; }
@keyframes dsgo-pulse { 0%, 100% { opacity: 0.55; } 50% { opacity: 1; } }
.dsgo-skeleton { animation: dsgo-pulse 1.4s ease-in-out infinite; }
@media (prefers-reduced-motion: reduce) { .dsgo-skeleton { animation: none; } }
`;

    /**
     * Clamp one coordinate into a viewport range.
     * @param {number} value - requested coordinate.
     * @param {number} min - lowest allowed value.
     * @param {number} max - highest allowed value.
     * @returns {number} the clamped coordinate.
     */
    function clamp(value, min, max) {
      return Math.min(Math.max(value, min), Math.max(min, max));
    }

    /**
     * Read a bucket's used percent, accepting only the contract's 0–100 number.
     * @param {{ percent?: unknown } | null | undefined} bucket - normalized bucket.
     * @returns {number | null} integer percent, or null when unknown.
     */
    function percentOf(bucket) {
      const value = bucket === null || bucket === undefined ? undefined : bucket.percent;
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 100) return null;
      return Math.round(value);
    }

    /**
     * Pill reading: the monthly bucket first, then weekly, then rolling.
     * @param {Array<{ id?: string, percent?: unknown }> | null | undefined} buckets - normalized buckets.
     * @returns {number | null} percent to show on the pill.
     */
    function pickPercent(buckets) {
      if (!Array.isArray(buckets)) return null;
      const order = ['monthly', 'weekly', 'rolling'];
      for (const id of order) {
        const match = buckets.find(bucket => bucket !== null && typeof bucket === 'object' && bucket.id === id);
        const percent = percentOf(match);
        if (percent !== null) return percent;
      }
      return null;
    }

    /**
     * Tone for a used percent, matching the pill and the bar thresholds.
     * @param {number | null} percent - used percent.
     * @returns {'normal' | 'warn' | 'danger' | 'muted'} tone name.
     */
    function toneFor(percent) {
      if (percent === null || percent === undefined) return 'muted';
      if (percent >= DANGER_PERCENT) return 'danger';
      if (percent >= WARN_PERCENT) return 'warn';
      return 'normal';
    }

    /**
     * Normalize one Host error code into the seven-code set.
     * @param {unknown} code - code reported by the Host.
     * @returns {string} a code the dictionaries cover.
     */
    function normalizeCode(code) {
      return typeof code === 'string' && KNOWN_ERROR_SET.has(code) ? code : 'upstream-error';
    }

    /**
     * Map a bare HTTP status onto a contract error code.
     * @param {number} status - response status.
     * @returns {string} contract error code.
     */
    function errorCodeForStatus(status) {
      if (status === 401) return 'upstream-401';
      if (status === 403) return 'upstream-403';
      if (status === 429) return 'upstream-429';
      if (status === 504) return 'timeout';
      if (status === 502) return 'upstream-error';
      if (typeof status === 'number' && status >= 200 && status < 300) return 'invalid-payload';
      return 'upstream-error';
    }

    /**
     * Map a thrown request failure onto a contract error code.
     * @param {unknown} error - thrown value.
     * @returns {string} contract error code.
     */
    function errorCodeForFailure(error) {
      const name = error !== null && typeof error === 'object' ? error.name : undefined;
      const code = error !== null && typeof error === 'object' ? error.code : undefined;
      if (name === 'AbortError' || code === 'ABORT_ERR' || code === 'ETIMEDOUT') return 'timeout';
      return 'upstream-error';
    }

    /**
     * Fold one HTTP answer into the snapshot shape the components read.
     * @param {{ status: number, ok: boolean, body: unknown }} response - parsed answer.
     * @returns {{ phase: 'ready' | 'error', usage?: object, code: string | null }} decision.
     */
    function interpretPayload(response) {
      const status = response === null || response === undefined ? 0 : response.status;
      const ok = response !== null && response !== undefined && response.ok === true;
      const body = response === null || response === undefined ? null : response.body;
      const buckets = body !== null && typeof body === 'object' && Array.isArray(body.buckets) ? body.buckets : [];
      const reported = body !== null && typeof body === 'object' && body.error !== null && typeof body.error === 'object'
        ? body.error.code
        : undefined;
      if (buckets.length > 0) {
        return { phase: 'ready', usage: body, code: typeof reported === 'string' ? normalizeCode(reported) : null };
      }
      if (typeof reported === 'string') return { phase: 'error', code: normalizeCode(reported) };
      if (ok) return { phase: 'error', code: 'invalid-payload' };
      return { phase: 'error', code: errorCodeForStatus(status) };
    }

    /**
     * Human-readable countdown to a reset instant, in the coarsest useful unit.
     * @param {string | null} iso - `resetsAt` from the contract.
     * @param {number} nowMs - current epoch milliseconds.
     * @param {(key: string, params?: Record<string, unknown>) => string} t - locale seat.
     * @returns {string | null} duration phrase, or null when unparseable or already due.
     */
    function formatCountdown(iso, nowMs, t) {
      const target = typeof iso === 'string' ? Date.parse(iso) : Number.NaN;
      if (!Number.isFinite(target)) return null;
      const remaining = target - nowMs;
      if (remaining <= 0) return null;
      const totalMinutes = Math.floor(remaining / 60_000);
      const days = Math.floor(totalMinutes / 1_440);
      const hours = Math.floor((totalMinutes % 1_440) / 60);
      const minutes = totalMinutes % 60;
      if (days > 0) return hours > 0 ? t('time.daysHours', { days, hours }) : t('time.days', { value: days });
      if (hours > 0) return minutes > 0 ? t('time.hoursMinutes', { hours, minutes }) : t('time.hours', { value: hours });
      if (totalMinutes >= 1) return t('time.minutes', { value: totalMinutes });
      return t('time.lessThanMinute');
    }

    /**
     * Relative age phrase for `fetchedAt`.
     * @param {string | null} iso - ISO instant.
     * @param {number} nowMs - current epoch milliseconds.
     * @param {(key: string, params?: Record<string, unknown>) => string} t - locale seat.
     * @returns {string | null} phrase, or null when unparseable.
     */
    function formatRelative(iso, nowMs, t) {
      const at = typeof iso === 'string' ? Date.parse(iso) : Number.NaN;
      if (!Number.isFinite(at)) return null;
      const seconds = Math.max(0, Math.round((nowMs - at) / 1_000));
      if (seconds < 10) return t('relative.justNow');
      if (seconds < 60) return t('relative.seconds', { value: seconds });
      const minutes = Math.floor(seconds / 60);
      if (minutes < 60) return t('relative.minutes', { value: minutes });
      const hours = Math.floor(minutes / 60);
      if (hours < 24) return t('relative.hours', { value: hours });
      return t('relative.days', { value: Math.floor(hours / 24) });
    }

    /**
     * Format an estimated amount the way the contract's 2-decimal figure reads.
     * @param {number | null} value - USD amount.
     * @returns {string | null} `$7.50`-style text, or null when not estimable.
     */
    function formatUsd(value) {
      if (typeof value !== 'number' || !Number.isFinite(value)) return null;
      return `$${value.toFixed(2)}`;
    }

    /**
     * Whether a snapshot should read as stale: the Host marked it, or it is
     * older than two poll intervals.
     * @param {{ stale?: boolean, fetchedAt?: string } | null} usage - normalized usage.
     * @param {number} nowMs - current epoch milliseconds.
     * @param {number} intervalMs - poll interval.
     * @returns {boolean} whether to show the stale hint.
     */
    function isStale(usage, nowMs, intervalMs) {
      if (usage === null || usage === undefined || typeof usage !== 'object') return false;
      if (usage.stale === true) return true;
      const at = typeof usage.fetchedAt === 'string' ? Date.parse(usage.fetchedAt) : Number.NaN;
      if (!Number.isFinite(at)) return false;
      return nowMs - at > intervalMs * STALE_FACTOR;
    }

    /**
     * Whole minutes since `fetchedAt`, for the stale hint.
     * @param {{ fetchedAt?: string } | null} usage - normalized usage.
     * @param {number} nowMs - current epoch milliseconds.
     * @returns {number} minutes, at least 1.
     */
    function staleMinutes(usage, nowMs) {
      const at = usage !== null && usage !== undefined && typeof usage.fetchedAt === 'string'
        ? Date.parse(usage.fetchedAt)
        : Number.NaN;
      if (!Number.isFinite(at)) return 1;
      return Math.max(1, Math.round((nowMs - at) / 60_000));
    }

    /**
     * Project the fixed three buckets, keeping contract order and filling
     * unknown buckets with the §5.2 placeholder.
     * @param {{ buckets?: unknown } | null} usage - normalized usage.
     * @param {(key: string, params?: Record<string, unknown>) => string} t - locale seat.
     * @returns {Array<{ id: string, label: string, percent: number | null, status: string, resetsAt: string | null, remainingUsd: number | null }>} rows.
     */
    function bucketRows(usage, t) {
      const list = usage !== null && usage !== undefined && Array.isArray(usage.buckets) ? usage.buckets : [];
      return BUCKET_IDS.map((id) => {
        const match = list.find(bucket => bucket !== null && typeof bucket === 'object' && bucket.id === id);
        const percent = percentOf(match);
        const status = match !== undefined && match.status === 'rate-limited'
          ? 'rate-limited'
          : percent === null ? 'unknown' : 'ok';
        return {
          id,
          label: t(BUCKET_LABEL_KEY[id]),
          percent,
          status,
          resetsAt: match !== undefined && typeof match.resetsAt === 'string' ? match.resetsAt : null,
          remainingUsd: match !== undefined && typeof match.remainingUsd === 'number' && Number.isFinite(match.remainingUsd)
            ? match.remainingUsd
            : null,
        };
      });
    }

    /**
     * Place the portaled popover under the pill, right-aligned, flipped above
     * when the space below is thin, and clamped inside the viewport.
     * @param {{ top: number, bottom: number, right: number }} anchor - pill rect.
     * @param {{ width: number, height: number }} viewport - window size.
     * @param {{ width?: number, margin?: number, minSpace?: number }} [options] - sizing overrides.
     * @returns {{ left: number, width: number, top?: number, bottom?: number, maxHeight: number }} fixed-position style.
     */
    function placePanel(anchor, viewport, options) {
      const settings = options === undefined ? {} : options;
      const margin = typeof settings.margin === 'number' ? settings.margin : 8;
      const minSpace = typeof settings.minSpace === 'number' ? settings.minSpace : 200;
      const width = Math.min(
        typeof settings.width === 'number' ? settings.width : PANEL_WIDTH,
        Math.max(120, viewport.width - margin * 2),
      );
      const anchorRight = Number.isFinite(anchor === null || anchor === undefined ? undefined : anchor.right)
        ? anchor.right
        : viewport.width - margin;
      const left = clamp(anchorRight - width, margin, viewport.width - width - margin);
      const anchorTop = Number.isFinite(anchor === null || anchor === undefined ? undefined : anchor.top) ? anchor.top : 0;
      const anchorBottom = Number.isFinite(anchor === null || anchor === undefined ? undefined : anchor.bottom)
        ? anchor.bottom
        : 0;
      const spaceBelow = viewport.height - anchorBottom - margin - margin;
      const spaceAbove = anchorTop - margin - margin;
      if (spaceBelow >= minSpace || spaceBelow >= spaceAbove) {
        return { left, width, top: anchorBottom + margin, maxHeight: Math.max(120, spaceBelow) };
      }
      return {
        left,
        width,
        bottom: viewport.height - anchorTop + margin,
        maxHeight: Math.max(120, spaceAbove),
      };
    }

    /**
     * Fetch one same-origin JSON resource with a hard client-side deadline.
     * @param {string} path - host-relative path; absolute URLs are never built here.
     * @param {{ method: 'GET' | 'POST' }} init - request method.
     * @returns {Promise<{ status: number, ok: boolean, body: unknown }>} parsed answer.
     */
    async function requestJson(path, init) {
      if (typeof fetch !== 'function') {
        const missing = new Error('fetch is unavailable');
        missing.name = 'RequestError';
        throw missing;
      }
      const controller = typeof AbortController === 'function' ? new AbortController() : null;
      const timer = controller === null ? null : setTimeout(() => { controller.abort(); }, REQUEST_TIMEOUT_MS);
      try {
        const response = await fetch(path, {
          method: init === undefined ? 'GET' : init.method,
          headers: { accept: 'application/json' },
          credentials: 'same-origin',
          cache: 'no-store',
          ...(controller === null ? {} : { signal: controller.signal }),
        });
        let body = null;
        try {
          body = await response.json();
        } catch {
          body = null;
        }
        return { status: response.status, ok: response.ok === true, body };
      } finally {
        if (timer !== null) clearTimeout(timer);
      }
    }

    /**
     * Usage store shared by every header instance: one poll, one visibility
     * listener, one snapshot feed. The component subscribes; `apply` owns the
     * lifecycle through `ctx.effect`.
     * @param {{ request?: Function, intervalMs?: number, now?: Function, setTimer?: Function, clearTimer?: Function, target?: unknown }} [options] - test seams.
     * @returns {object} store handle.
     */
    function createUsageStore(options) {
      const settings = options === undefined ? {} : options;
      const request = typeof settings.request === 'function' ? settings.request : requestJson;
      const intervalMs = typeof settings.intervalMs === 'number' ? settings.intervalMs : REFRESH_MS;
      const now = typeof settings.now === 'function' ? settings.now : () => Date.now();
      const setTimer = typeof settings.setTimer === 'function'
        ? settings.setTimer
        : (fn, ms) => setInterval(fn, ms);
      const clearTimer = typeof settings.clearTimer === 'function'
        ? settings.clearTimer
        : id => { clearInterval(id); };
      const provider = typeof settings.provider === 'string' && settings.provider !== '' ? settings.provider : null;
      const usagePath = provider === null ? USAGE_PATH : `${USAGE_PATH}?provider=${encodeURIComponent(provider)}`;
      const refreshPath = provider === null ? REFRESH_PATH : `${REFRESH_PATH}?provider=${encodeURIComponent(provider)}`;
      const target = settings.target !== undefined
        ? settings.target
        : (typeof document === 'undefined' ? null : document);

      let snapshot = { phase: 'loading', usage: null, errorCode: null, refreshing: false };
      const listeners = new Set();
      let timer = null;
      let started = false;
      let inflight = null;

      /**
       * Publish one snapshot to every mounted subscriber.
       * @param {object} next - next snapshot.
       * @returns {void}
       */
      function emit(next) {
        snapshot = next;
        for (const listener of listeners) {
          try {
            listener(snapshot);
          } catch {
            // A subscriber that throws must not break the poll loop.
          }
        }
      }

      /**
       * @returns {object} current snapshot (stable until the next change).
       */
      function getSnapshot() {
        return snapshot;
      }

      /**
       * @param {(snapshot: object) => void} listener - subscriber.
       * @returns {() => void} unsubscribe.
       */
      function subscribe(listener) {
        listeners.add(listener);
        return () => { listeners.delete(listener); };
      }

      /**
       * Request the normalized usage once and fold it into the snapshot.
       * Concurrent callers share the in-flight request.
       * @returns {Promise<void>} settles when the snapshot is updated.
       */
      function load() {
        if (inflight !== null) return inflight;
        inflight = (async () => {
          try {
            const response = await request(usagePath, { method: 'GET' });
            const decision = interpretPayload(response);
            if (decision.phase === 'error') {
              emit({
                phase: snapshot.usage === null ? 'error' : 'ready',
                usage: snapshot.usage,
                errorCode: decision.code,
                refreshing: false,
              });
            } else {
              emit({ phase: 'ready', usage: decision.usage, errorCode: decision.code, refreshing: false });
            }
          } catch (error) {
            emit({
              phase: snapshot.usage === null ? 'error' : 'ready',
              usage: snapshot.usage,
              errorCode: errorCodeForFailure(error),
              refreshing: false,
            });
          } finally {
            inflight = null;
          }
        })();
        return inflight;
      }

      /**
       * Trigger a Host-side refresh, then re-read the normalized snapshot.
       * @returns {Promise<void>} settles when the snapshot is updated.
       */
      async function refresh() {
        if (snapshot.refreshing) return;
        emit({ ...snapshot, refreshing: true });
        try {
          await request(refreshPath, { method: 'POST' });
        } catch {
          // The GET below reports the authoritative state; a failed POST is not fatal.
        }
        await load();
        if (snapshot.refreshing) emit({ ...snapshot, refreshing: false });
      }

      /**
       * Immediate read, then one poll per interval, plus a read whenever the
       * tab becomes visible again.
       * @returns {() => void} stop function.
       */
      function start() {
        if (started) return stop;
        started = true;
        void load();
        timer = setTimer(() => { void load(); }, intervalMs);
        if (target !== null && typeof target.addEventListener === 'function') {
          target.addEventListener('visibilitychange', onVisibilityChange);
        }
        return stop;
      }

      /**
       * Count a tab return as a poll so the chip is fresh when it is looked at.
       * @returns {void}
       */
      function onVisibilityChange() {
        if (target !== null && target.visibilityState === 'visible') void load();
      }

      /**
       * Clear the poll timer and the visibility listener.
       * @returns {void}
       */
      function stop() {
        if (!started) return;
        started = false;
        if (timer !== null) {
          clearTimer(timer);
          timer = null;
        }
        if (target !== null && typeof target.removeEventListener === 'function') {
          target.removeEventListener('visibilitychange', onVisibilityChange);
        }
      }

      return { getSnapshot, subscribe, load, refresh, start, stop };
    }

    /**
     * Subscribe a component to the shared store snapshot.
     * @param {{ getSnapshot: Function, subscribe: Function }} store - usage store.
     * @returns {object} current snapshot.
     */
    function useUsageSnapshot(store) {
      const [snapshot, setSnapshot] = React.useState(() => store.getSnapshot());
      React.useEffect(() => {
        setSnapshot(store.getSnapshot());
        return store.subscribe(setSnapshot);
      }, [store]);
      return snapshot;
    }

    /**
     * One bucket row: label, used percent, progress bar, reset countdown and
     * the plan-price estimate of what is left.
     * @param {{ t: Function, row: object, nowMs: number }} props - row inputs.
     * @returns {import('react').ReactElement} list item.
     */
    function BucketRow(props) {
      const { t, row, nowMs } = props;
      const tone = toneFor(row.percent);
      const countdown = formatCountdown(row.resetsAt, nowMs, t);
      const remaining = formatUsd(row.remainingUsd);
      return h(
        'li',
        { className: 'dsgo-bucket', 'data-bucket': row.id, 'data-tone': tone },
        h(
          'div',
          { className: 'dsgo-row' },
          h('span', { className: 'dsgo-label' }, row.label),
          h(
            'span',
            { className: 'dsgo-percent' },
            row.percent === null ? t('bucket.unknown') : t('bucket.percent', { percent: row.percent }),
          ),
        ),
        h(
          'div',
          {
            className: 'dsgo-track',
            role: 'progressbar',
            'aria-label': row.label,
            'aria-valuemin': 0,
            'aria-valuemax': 100,
            'aria-valuenow': row.percent === null ? undefined : row.percent,
          },
          h('div', { className: 'dsgo-fill', style: { width: `${row.percent === null ? 0 : row.percent}%` } }),
        ),
        h(
          'div',
          { className: 'dsgo-foot' },
          row.status === 'rate-limited' ? h('span', { className: 'dsgo-badge' }, t('bucket.rateLimited')) : null,
          row.resetsAt === null
            ? null
            : h(
              'span',
              { className: 'dsgo-hint' },
              countdown === null ? t('bucket.resetsSoon') : t('bucket.resetsIn', { time: countdown }),
            ),
          remaining === null ? null : h('span', { className: 'dsgo-hint' }, t('bucket.remaining', { amount: remaining })),
        ),
      );
    }

    /**
     * Loading skeleton: one title bar plus one bar per bucket.
     * @param {{ t: Function }} props - locale seat.
     * @returns {import('react').ReactElement} status block.
     */
    function LoadingBlock(props) {
      const { t } = props;
      return h(
        'div',
        { className: 'dsgo-skeleton-row', role: 'status', 'aria-label': t('loading.label') },
        BUCKET_IDS.map(id => h(
          'div',
          { key: id, className: 'dsgo-skeleton-row' },
          h('div', { className: 'dsgo-skeleton dsgo-skeleton-title' }),
          h('div', { className: 'dsgo-skeleton dsgo-skeleton-bar' }),
        )),
      );
    }

    /**
     * Error block: localized contract copy for the seven codes plus a retry
     * verb that re-reads through the Host.
     * @param {{ t: Function, code: string, refreshing: boolean, onRetry: Function }} props - error inputs.
     * @returns {import('react').ReactElement} alert block.
     */
    function ErrorBlock(props) {
      const { t, code, refreshing, onRetry } = props;
      return h(
        'div',
        { className: 'dsgo-error', role: 'alert', 'data-error-code': code },
        h('div', { className: 'dsgo-error-title' }, t('error.title')),
        h('div', { className: 'dsgo-error-message' }, t(`error.${normalizeCode(code)}`)),
        h(
          'button',
          { type: 'button', className: 'dsgo-button', onClick: onRetry, disabled: refreshing },
          refreshing ? t('refresh.busy') : t('error.retry'),
        ),
      );
    }

    /**
     * The portaled popover. Pure props: all clock and locale values arrive from
     * the subscribing indicator, so this half is directly testable.
     * @param {{ t: Function, snapshot: object, position: object | null, nowMs: number, panelRef: object, onRefresh: Function }} props - panel inputs.
     * @returns {import('react').ReactElement} dialog.
     */
    function UsagePanel(props) {
      const { t, snapshot, position, nowMs, panelRef, onRefresh, meta } = props;
      const name = meta !== undefined && meta !== null && typeof meta.label === 'string' && meta.label !== ''
        ? meta.label
        : 'OpenCode Go';
      const usage = snapshot.usage;
      const stale = isStale(usage, nowMs, REFRESH_MS);
      const rows = usage === null ? null : bucketRows(usage, t);
      const planName = usage !== null && usage.plan !== null && typeof usage.plan === 'object'
        && typeof usage.plan.tier === 'string'
        ? t(`plan.${usage.plan.tier}`)
        : null;
      const updated = usage === null ? null : formatRelative(usage.fetchedAt, nowMs, t);
      const price = usage !== null && usage.plan !== null && typeof usage.plan === 'object'
        && typeof usage.plan.monthlyUsd === 'number' && usage.plan.monthlyUsd > 0
        ? formatUsd(usage.plan.monthlyUsd)
        : null;
      const staleNote = usage === null
        ? null
        : usage.stale === true
          ? t('panel.stale', { time: updated === null ? '' : updated })
          : stale ? t('panel.staleHint', { minutes: staleMinutes(usage, nowMs) }) : null;
      const style = {
        position: 'fixed',
        left: position === null ? 8 : position.left,
        width: position === null ? PANEL_WIDTH : position.width,
        maxHeight: position === null ? undefined : position.maxHeight,
        ...(position !== null && position.top !== undefined ? { top: position.top } : {}),
        ...(position !== null && position.bottom !== undefined ? { bottom: position.bottom } : {}),
      };

      return h(
        'div',
        {
          ref: panelRef,
          className: 'dsgo-panel',
          'data-usage-meter': 'panel',
          role: 'dialog',
          'aria-label': t('panel.title', { name }),
          style,
        },
        h(
          'div',
          { className: 'dsgo-head' },
          h('span', { className: 'dsgo-title' }, t('panel.title', { name })),
          h(
            'button',
            { type: 'button', className: 'dsgo-button', onClick: onRefresh, disabled: snapshot.refreshing },
            snapshot.refreshing ? t('refresh.busy') : t('refresh.action'),
          ),
        ),
        planName === null && updated === null
          ? null
          : h(
            'div',
            { className: 'dsgo-meta' },
            planName === null ? null : h('span', { 'data-usage-meter': 'plan' }, t('panel.plan', { plan: planName })),
            updated === null ? null : h('span', { 'data-usage-meter': 'updated' }, t('panel.updated', { time: updated })),
          ),
        staleNote === null ? null : h('div', { className: 'dsgo-hint', 'data-usage-meter': 'stale' }, staleNote),
        snapshot.errorCode === null ? null : h(
          'div',
          { className: 'dsgo-hint dsgo-badge', 'data-usage-meter': 'error-code' },
          t(`error.${normalizeCode(snapshot.errorCode)}`),
        ),
        rows === null
          ? snapshot.phase === 'error'
            ? h(ErrorBlock, { t, code: snapshot.errorCode === null ? 'upstream-error' : snapshot.errorCode, refreshing: snapshot.refreshing, onRetry: onRefresh })
            : h(LoadingBlock, { t })
          : h(
            'ul',
            { className: 'dsgo-buckets', 'data-usage-meter': 'buckets' },
            rows.map(row => h(BucketRow, { key: row.id, t, row, nowMs })),
          ),
        rows !== null && price !== null
          ? h('div', { className: 'dsgo-hint', 'data-usage-meter': 'estimate' }, t('panel.estimate', { price }))
          : null,
      );
    }

    /**
     * Header chip: the pill plus its portaled popover. Owns the open state,
     * the countdown clock, dismissal, and placement.
     * @param {{ t: Function, store: object }} props - locale seat and shared store.
     * @returns {import('react').ReactElement} chip.
     */
    function UsageIndicator(props) {
      const { t, store, meta } = props;
      const name = meta !== undefined && meta !== null && typeof meta.short === 'string' && meta.short !== ''
        ? meta.short
        : 'Go';
      const vendorName = meta !== undefined && meta !== null && typeof meta.label === 'string' && meta.label !== ''
        ? meta.label
        : name;
      const snapshot = useUsageSnapshot(store);
      const [open, setOpen] = React.useState(false);
      const [position, setPosition] = React.useState(null);
      const [nowMs, setNowMs] = React.useState(() => Date.now());
      const rootRef = React.useRef(null);
      const panelRef = React.useRef(null);
      const percent = pickPercent(snapshot.usage === null ? null : snapshot.usage.buckets);
      const tone = toneFor(percent);
      const iconUrl = meta !== undefined && meta !== null && typeof meta.icon === 'string' && meta.icon !== ''
        ? meta.icon
        : null;
      const [iconBroken, setIconBroken] = React.useState(false);
      const showIcon = iconUrl !== null && !iconBroken;
      const monoIcon = showIcon && meta.monoIcon === true;
      const pillText = showIcon
        ? (snapshot.phase === 'loading' && snapshot.usage === null
          ? t('pill.icon.loading')
          : percent === null ? t('pill.icon.unknown') : t('pill.icon.value', { percent }))
        : (snapshot.phase === 'loading' && snapshot.usage === null
          ? t('pill.loading', { name })
          : percent === null ? t('pill.unknown', { name }) : t('pill.value', { name, percent }));
      const iconNode = !showIcon ? null : (monoIcon
        ? h('span', {
            'data-usage-meter': 'icon',
            'data-mono': 'mask',
            'aria-hidden': 'true',
            style: {
              maskImage: `url("${iconUrl}")`,
              WebkitMaskImage: `url("${iconUrl}")`,
            },
          })
        : h('img', {
            'data-usage-meter': 'icon',
            'aria-hidden': 'true',
            alt: '',
            src: iconUrl,
            decoding: 'async',
            onError: () => { setIconBroken(true); },
          }));
      const pillTitle = snapshot.errorCode !== null && snapshot.usage === null
        ? t(`error.${normalizeCode(snapshot.errorCode)}`)
        : percent === null
          ? (snapshot.phase === 'loading' ? t('pill.titleLoading') : t('pill.titleUnavailable'))
          : t('pill.title', { name: vendorName, percent });

      React.useEffect(() => {
        if (!open) return undefined;
        setNowMs(Date.now());
        const timer = setInterval(() => { setNowMs(Date.now()); }, TICK_MS);
        return () => { clearInterval(timer); };
      }, [open]);

      React.useEffect(() => {
        if (!open) return undefined;
        const measure = () => {
          const node = rootRef.current;
          if (node === null || node === undefined || typeof node.getBoundingClientRect !== 'function') return;
          setPosition(placePanel(node.getBoundingClientRect(), { width: window.innerWidth, height: window.innerHeight }));
        };
        measure();
        window.addEventListener('resize', measure);
        window.addEventListener('scroll', measure, true);
        return () => {
          window.removeEventListener('resize', measure);
          window.removeEventListener('scroll', measure, true);
        };
      }, [open]);

      React.useEffect(() => {
        if (!open) return undefined;
        const onKeyDown = (event) => {
          if (event.key === 'Escape') setOpen(false);
        };
        const onPointerDown = (event) => {
          const target = event.target;
          if (panelRef.current !== null && panelRef.current.contains(target)) return;
          if (rootRef.current !== null && rootRef.current.contains(target)) return;
          setOpen(false);
        };
        document.addEventListener('keydown', onKeyDown);
        document.addEventListener('pointerdown', onPointerDown, true);
        return () => {
          document.removeEventListener('keydown', onKeyDown);
          document.removeEventListener('pointerdown', onPointerDown, true);
        };
      }, [open]);

      const panel = open
        ? createPortal(
          h(UsagePanel, {
            t,
            meta,
            snapshot,
            position,
            nowMs,
            panelRef,
            onRefresh: () => { void store.refresh(); },
          }),
          document.body,
        )
        : null;

      return h(
        React.Fragment,
        null,
        h(
          'span',
          { ref: rootRef, 'data-usage-meter': 'root' },
          h(
            'button',
            {
              type: 'button',
              'data-usage-meter': 'pill',
              'data-tone': tone,
              'aria-haspopup': 'dialog',
              'aria-expanded': open,
              'aria-label': pillTitle,
              title: pillTitle,
              onClick: () => { setOpen(!open); },
            },
            h('span', { 'data-usage-meter': 'dot', 'aria-hidden': 'true' }),
            iconNode,
            h('span', null, pillText),
          ),
          panel,
        ),
      );
    }

    /**
     * Register the dictionaries, the poll store, and the header chip.
     * @param {object} ctx - Cordis client plugin context (slots + locale services).
     * @returns {void}
     */
    /**
     * Read the provider registry, keep the ones with a key, and render one chip
     * per provider. A failure to read the registry degrades to the default
     * provider so the chip still explains itself.
     * @param {{ t: Function, fallback: string }} props - cluster inputs.
     * @returns {import('react').ReactElement | null} chips.
     */
    function UsageCluster(props) {
      const { t, fallback } = props;
      const [providers, setProviders] = React.useState(null);
      const storesRef = React.useRef(new Map());

      React.useEffect(() => {
        let alive = true;
        (async () => {
          let next = [{ id: fallback, short: 'Go', label: 'OpenCode Go', icon: null, monoIcon: false }];
          try {
            const response = await requestJson(PROVIDERS_PATH, { method: 'GET' });
            const body = response === null || response === undefined ? null : response.body;
            const list = body !== null && body !== undefined && Array.isArray(body.providers) ? body.providers : [];
            const usable = list.filter((entry) => entry !== null && typeof entry === 'object' && entry.available === true);
            if (usable.length > 0) next = usable;
          } catch {
            // Keep the fallback: a broken registry must not remove the chip.
          }
          if (alive) setProviders(next);
        })();
        return () => { alive = false; };
      }, [fallback]);

      if (providers !== null) {
        for (const entry of providers) {
          if (!storesRef.current.has(entry.id)) storesRef.current.set(entry.id, createUsageStore({ provider: entry.id }));
        }
      }

      React.useEffect(() => {
        if (providers === null) return undefined;
        const stops = providers.map((entry) => {
          const store = storesRef.current.get(entry.id);
          return store === undefined ? () => {} : store.start();
        });
        return () => { for (const stop of stops) stop(); };
      }, [providers]);

      if (providers === null) return null;
      return h(
        React.Fragment,
        null,
        providers.map((entry) => h(UsageIndicator, {
          key: entry.id,
          t,
          meta: entry,
          store: storesRef.current.get(entry.id),
        })),
      );
    }

    function apply(ctx) {
      // The stable per-namespace translate function; the slot seat below is the
      // same function, re-derived by the renderer on a locale switch.
      const translate = ctx.locale.bind(NS);

      ctx.effect(() => ctx.locale.register(NS, dictionaries), 'usage-meter: dictionaries');

      // One chip per provider that has a key; the registry decides which.
      const Indicator = props => h(UsageCluster, {
        fallback: 'opencode-go',
        t: props !== null && props !== undefined && typeof props.t === 'function' ? props.t : translate,
      });
      Indicator.displayName = 'UsageMeterCluster';

      // The composer dock styles every direct child (`.dock > * { display: … }`),
      // which turns an inline <style> into visible text. Keep the sheet in
      // <head> instead, owned by one effect so unload removes it.
      ctx.effect(() => {
        if (typeof document === 'undefined' || document.head === null || document.head === undefined) return () => {};
        const element = document.createElement('style');
        element.setAttribute('data-usage-meter', 'styles');
        element.textContent = CSS_TEXT;
        document.head.appendChild(element);
        return () => { element.remove(); };
      }, 'usage-meter: stylesheet');

      ctx.effect(
        () => ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register(
          {
            name: 'conversation.composer.dock',
            id: 'usage-meter',
            order: 50,
            locale: NS,
            registrant: 'dsh-usage-meter',
          },
          Indicator,
        )),
        'usage-meter: composer pill',
      );
    }

    return {
      inject: ['slots', 'locale'],
      apply,
      /** Pure helpers and the two halves, exposed for the node test suite. */
      internals: {
        NS,
        USAGE_PATH,
        REFRESH_PATH,
        PROVIDERS_PATH,
        REFRESH_MS,
        TICK_MS,
        PANEL_WIDTH,
        KNOWN_ERROR_CODES,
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
        UsageIndicator,
        UsageCluster,
        isStale,
        staleMinutes,
        bucketRows,
        placePanel,
        requestJson,
        createUsageStore,
        UsagePanel,
      },
    };
  },
});
