/**
 * Host half of dsh-usage-meter: route registration only.
 *
 * All behavior — key resolution, upstream proxy, normalization, cache, and the
 * error matrix — lives in lib/usage.mjs (contract: docs/providers/opencode-go.md v1).
 * The API key is read per request from its source and never persisted.
 */

import { createRouteHandlers, createUsageRegistry, handleIconRoute, routes } from './lib/usage.mjs';

/** Plugin id; cordis.patch.yml carries the same id. */
export const name = 'usage-meter';

export { routes };

/**
 * Register the three exact routes (usage, refresh, providers) once the web route registry exists.
 * @param {import('@deepseek-ai/cordis').Context} ctx - host plugin context.
 * @param {Record<string, unknown>} [config] - bundle row config (`provider`, `plan`, `refreshMs`, `apiKeyEnv`, `timeoutMs`).
 * @returns {void}
 */
export function apply(ctx, config = {}) {
  // One registry, one service per configured provider; the client selects with
  // `?provider=` and defaults to the first available one.
  const registry = createUsageRegistry({ config });
  const handlers = createRouteHandlers(registry);
  ctx.inject(['webServer'], (webCtx) => {
    webCtx.effect(
      () => webCtx.webServer.register({ kind: 'exact', path: routes.usage, handler: handlers.usage }),
      'usage-meter: usage route',
    );
    webCtx.effect(
      () => webCtx.webServer.register({ kind: 'exact', path: routes.refresh, handler: handlers.refresh }),
      'usage-meter: refresh route',
    );
    webCtx.effect(
      () => webCtx.webServer.register({ kind: 'exact', path: routes.providers, handler: handlers.providers }),
      'usage-meter: providers route',
    );
    webCtx.effect(
      () => webCtx.webServer.register({ kind: 'exact', path: routes.icon, handler: handleIconRoute }),
      'usage-meter: icon route',
    );
  });
}
