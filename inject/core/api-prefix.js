/**
 * Cognigy API path prefix detection.
 *
 * Older Cognigy UIs call the REST API under `/new/v2.0/...`; newer ones
 * (e.g. the Vite/microfrontend UI on `*.cognigy.cloud`) call `/v2.0/...`.
 * Instead of hard-coding one of them, every module asks this helper:
 *   - `rest(pathname)`  → path after the version segment (e.g. `/flows/<id>/chart`)
 *                         or `null` when the path is not a Cognigy API route.
 *   - `observe(pathname)` → remember the prefix the UI actually uses.
 *   - `base()`          → prefix to use for the extension's own requests.
 */
(function ccpApiPrefixModule() {
  const CCP = (window.__CCP__ = window.__CCP__ || {});
  if (CCP.apiPrefix) return;

  const DEFAULT_PREFIX = "/v2.0";
  const ROUTE_RE = /^(\/new)?(\/v2\.0)(\/.*)?$/i;

  /** Shared state lives on the top frame's CCP object when reachable (same origin). */
  function stateHolder() {
    try {
      if (window.top && window.top !== window && window.top.__CCP__) {
        return window.top.__CCP__;
      }
    } catch (_) {
      // cross-origin top frame — fall back to local state
    }
    return CCP;
  }

  function parse(pathname) {
    const m = ROUTE_RE.exec(String(pathname || ""));
    if (!m) return null;
    return { prefix: (m[1] || "") + m[2], rest: m[3] || "" };
  }

  /**
   * @param {string} pathname
   * @returns {string | null} path after the version segment, or null if not an API route
   */
  function rest(pathname) {
    const parsed = parse(pathname);
    return parsed ? parsed.rest : null;
  }

  /**
   * Remember the prefix used by the UI. Ignores `/external/...` routes, which
   * are served under `/v2.0` even where resource routes use `/new/v2.0`.
   * @param {string} pathname
   * @returns {boolean} true when the stored prefix changed
   */
  function observe(pathname) {
    const parsed = parse(pathname);
    if (!parsed || /^\/external(\/|$)/i.test(parsed.rest)) return false;
    const holder = stateHolder();
    if (holder.__apiPrefixValue === parsed.prefix) return false;
    holder.__apiPrefixValue = parsed.prefix;
    console.log("[CognigyCopilot:INJ] detected Cognigy API prefix", parsed.prefix);
    return true;
  }

  /** @returns {string} prefix for the extension's own API requests */
  function base() {
    return stateHolder().__apiPrefixValue || DEFAULT_PREFIX;
  }

  CCP.apiPrefix = { rest, observe, base, DEFAULT_PREFIX };
})();
