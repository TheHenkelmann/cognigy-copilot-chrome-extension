/**
 * Copilot FAB dock — position math (no DOM writes, no storage).
 *
 * The dock sits at the bottom of the viewport and can be dragged horizontally.
 * Its position is stored as the distance from the viewport's right edge to the
 * dock's right edge (`rightPx`). A dock parked on the right stays on the right
 * when the window gets wider or the user switches monitors.
 *
 * Cognigy side panels on the right (node editor, interaction panel) push the
 * dock to their left while they are visible. That shift is computed on every
 * sync from the stored `rightPx` and is never written back, so no stale
 * "position before avoidance" can survive a reload.
 *
 * Panels only count with the part that is actually visible: clipped by
 * overflowing ancestors and the viewport, and not hidden through
 * opacity/visibility (also on ancestors, where `checkVisibility` exists).
 */
(function ccpFabDockPositionModule() {
  const CCP = (window.__CCP__ = window.__CCP__ || {});
  if (CCP.fabDockPosition) return;

  const DEFAULT_RIGHT_PX = 20;
  /** Minimum gap between the dock and the viewport edges. */
  const MARGIN_PX = 8;
  /** Extra gap between the dock's right edge and obstructing right-side UI. */
  const RIGHT_UI_MARGIN_PX = 28;
  /** How close a panel's right edge must be to the obstruction edge to count as attached. */
  const EDGE_TOLERANCE_PX = 4;

  function clipsOverflow(value) {
    return value != null && value !== "visible";
  }

  /**
   * Visible part of `el` in viewport coordinates, or null when nothing of it is visible.
   * @param {Element | null} el
   * @returns {{ left: number, right: number, top: number, bottom: number } | null}
   */
  function visibleRectOf(el) {
    if (!el || !el.isConnected) return null;
    let st;
    try {
      if (
        typeof el.checkVisibility === "function" &&
        !el.checkVisibility({ opacityProperty: true, visibilityProperty: true })
      ) {
        return null;
      }
      st = window.getComputedStyle(el);
    } catch (_) {
      return null;
    }
    if (!st || st.display === "none" || st.visibility === "hidden" || Number(st.opacity) === 0) {
      return null;
    }
    const r = el.getBoundingClientRect();
    let left = Math.max(0, r.left);
    let right = Math.min(window.innerWidth, r.right);
    let top = Math.max(0, r.top);
    let bottom = Math.min(window.innerHeight, r.bottom);

    // Ancestors with overflow clipping cut the panel (e.g. a sidebar container collapsed
    // to width 0). A fixed-position element escapes the clipping of its ancestors.
    let node = el;
    while (node && node !== document.body && node !== document.documentElement) {
      let ns;
      try {
        ns = node === el ? st : window.getComputedStyle(node);
      } catch (_) {
        break;
      }
      if (node !== el) {
        if (clipsOverflow(ns.overflowX) || clipsOverflow(ns.overflowY)) {
          const pr = node.getBoundingClientRect();
          if (clipsOverflow(ns.overflowX)) {
            left = Math.max(left, pr.left);
            right = Math.min(right, pr.right);
          }
          if (clipsOverflow(ns.overflowY)) {
            top = Math.max(top, pr.top);
            bottom = Math.min(bottom, pr.bottom);
          }
        }
      }
      if (ns.position === "fixed") break;
      node = node.parentElement;
    }
    if (right - left <= 0.5 || bottom - top <= 0.5) return null;
    return { left, right, top, bottom };
  }

  /**
   * Width reserved on the right by visible panels attached to the right edge
   * (directly or through an adjacent panel) and overlapping the dock vertically.
   * @param {Array<{ left: number, right: number, top: number, bottom: number } | null>} rects
   * @param {{ viewportWidth: number, dockTop?: number, dockBottom?: number }} opts
   * @returns {number} 0 when nothing obstructs
   */
  function reservedRightWidth(rects, opts) {
    const vw = opts.viewportWidth;
    const hasBand = Number.isFinite(opts.dockTop) && Number.isFinite(opts.dockBottom);
    const candidates = rects.filter(function (r) {
      if (!r) return false;
      if (hasBand && (r.bottom <= opts.dockTop || r.top >= opts.dockBottom)) return false;
      return true;
    });
    let edge = vw;
    let changed = true;
    while (changed) {
      changed = false;
      for (let i = 0; i < candidates.length; i++) {
        const r = candidates[i];
        if (r.left < edge && r.right >= edge - EDGE_TOLERANCE_PX) {
          edge = r.left;
          changed = true;
        }
      }
    }
    if (edge >= vw - 0.5) return 0;
    return vw - edge + RIGHT_UI_MARGIN_PX;
  }

  /**
   * Dock `left` in px for the stored `rightPx`, shifted left of obstructing panels
   * and kept inside the viewport.
   * @param {{ viewportWidth: number, dockWidth: number, rightPx: number, reservedWidth?: number }} p
   */
  function dockLeftPx(p) {
    const vw = p.viewportWidth;
    const w = p.dockWidth;
    const reserved = p.reservedWidth > 0.5 ? p.reservedWidth : 0;
    const rightPx = Number.isFinite(p.rightPx) && p.rightPx >= 0 ? p.rightPx : DEFAULT_RIGHT_PX;
    const maxLeft = Math.max(MARGIN_PX, vw - w - MARGIN_PX - reserved);
    return Math.min(maxLeft, Math.max(MARGIN_PX, vw - w - rightPx));
  }

  /** Clamp a drag position: inside the viewport and left of obstructing panels. */
  function clampDragLeftPx(p) {
    const reserved = p.reservedWidth > 0.5 ? p.reservedWidth : 0;
    const maxLeft = Math.max(MARGIN_PX, p.viewportWidth - p.dockWidth - MARGIN_PX - reserved);
    return Math.min(maxLeft, Math.max(MARGIN_PX, p.leftPx));
  }

  /** `rightPx` to store for a dock whose right edge ends at `dockRight`. */
  function rightPxFromDockRight(viewportWidth, dockRight) {
    return Math.max(0, viewportWidth - dockRight);
  }

  /** Parse a stored `rightPx`; falls back to the default. */
  function parseRightPx(raw) {
    const v = raw != null ? parseFloat(raw) : NaN;
    return Number.isFinite(v) && v >= 0 ? v : DEFAULT_RIGHT_PX;
  }

  CCP.fabDockPosition = {
    DEFAULT_RIGHT_PX,
    MARGIN_PX,
    RIGHT_UI_MARGIN_PX,
    visibleRectOf,
    reservedRightWidth,
    dockLeftPx,
    clampDragLeftPx,
    rightPxFromDockRight,
    parseRightPx,
  };
})();
