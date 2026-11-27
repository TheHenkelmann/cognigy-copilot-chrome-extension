import { beforeEach, describe, expect, it, vi } from "vitest";

async function loadModule() {
  window.__CCP__ = {};
  vi.resetModules();
  await import("../inject/naming/fab-dock-position.js");
  return window.__CCP__.fabDockPosition;
}

/** jsdom has no layout: stub rects and computed styles per element. */
function stubLayout(el, rect, style) {
  el.getBoundingClientRect = function () {
    return Object.assign({ left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 }, rect, {
      width: rect.right - rect.left,
      height: rect.bottom - rect.top,
    });
  };
  el.__style = style || {};
}

describe("fab dock position", () => {
  let pos;
  let realGetComputedStyle;

  beforeEach(async () => {
    pos = await loadModule();
    document.body.innerHTML = "";
    window.innerWidth = 1600;
    window.innerHeight = 900;
    if (!realGetComputedStyle) realGetComputedStyle = window.getComputedStyle;
    window.getComputedStyle = function (el) {
      return Object.assign(
        {
          display: "block",
          visibility: "visible",
          opacity: "1",
          overflowX: "visible",
          overflowY: "visible",
          position: "static",
        },
        el.__style || {}
      );
    };
  });

  describe("dockLeftPx", () => {
    it("keeps a dock parked on the right on the right when the window gets wider", () => {
      const narrow = pos.dockLeftPx({ viewportWidth: 1440, dockWidth: 100, rightPx: 20 });
      const wide = pos.dockLeftPx({ viewportWidth: 2560, dockWidth: 100, rightPx: 20 });
      expect(1440 - (narrow + 100)).toBe(20);
      expect(2560 - (wide + 100)).toBe(20);
    });

    it("moves left of an obstructing panel and comes back once it is gone", () => {
      const withPanel = pos.dockLeftPx({
        viewportWidth: 1600,
        dockWidth: 100,
        rightPx: 20,
        reservedWidth: 528,
      });
      expect(withPanel).toBe(1600 - 100 - 8 - 528);
      const without = pos.dockLeftPx({ viewportWidth: 1600, dockWidth: 100, rightPx: 20, reservedWidth: 0 });
      expect(without).toBe(1480);
    });

    it("does not move a dock that is already left of the panel", () => {
      expect(pos.dockLeftPx({ viewportWidth: 1600, dockWidth: 100, rightPx: 1200, reservedWidth: 528 })).toBe(
        300
      );
    });

    it("keeps the dock inside the viewport", () => {
      expect(pos.dockLeftPx({ viewportWidth: 1600, dockWidth: 100, rightPx: 5000 })).toBe(pos.MARGIN_PX);
      expect(pos.dockLeftPx({ viewportWidth: 600, dockWidth: 100, rightPx: 20, reservedWidth: 900 })).toBe(
        pos.MARGIN_PX
      );
    });

    it("falls back to the default for a missing or broken stored value", () => {
      expect(pos.parseRightPx(null)).toBe(pos.DEFAULT_RIGHT_PX);
      expect(pos.parseRightPx("abc")).toBe(pos.DEFAULT_RIGHT_PX);
      expect(pos.parseRightPx("-5")).toBe(pos.DEFAULT_RIGHT_PX);
      expect(pos.parseRightPx("340")).toBe(340);
    });
  });

  it("round-trips a drag: the stored right offset reproduces the drop position", () => {
    const dropLeft = 700;
    const rightPx = pos.rightPxFromDockRight(1600, dropLeft + 100);
    expect(pos.dockLeftPx({ viewportWidth: 1600, dockWidth: 100, rightPx: rightPx })).toBe(dropLeft);
  });

  describe("reservedRightWidth", () => {
    const vw = 1600;

    it("is zero without panels", () => {
      expect(pos.reservedRightWidth([null, null], { viewportWidth: vw })).toBe(0);
    });

    it("reserves a panel attached to the right edge", () => {
      const r = pos.reservedRightWidth([{ left: 1100, right: 1600, top: 0, bottom: 900 }], {
        viewportWidth: vw,
      });
      expect(r).toBe(500 + pos.RIGHT_UI_MARGIN_PX);
    });

    it("stacks adjacent panels", () => {
      const r = pos.reservedRightWidth(
        [
          { left: 700, right: 1100, top: 0, bottom: 900 },
          { left: 1100, right: 1600, top: 0, bottom: 900 },
        ],
        { viewportWidth: vw }
      );
      expect(r).toBe(900 + pos.RIGHT_UI_MARGIN_PX);
    });

    it("ignores a panel that does not touch the right edge", () => {
      expect(
        pos.reservedRightWidth([{ left: 400, right: 900, top: 0, bottom: 900 }], { viewportWidth: vw })
      ).toBe(0);
    });

    it("ignores a panel above the dock", () => {
      const r = pos.reservedRightWidth([{ left: 1100, right: 1600, top: 0, bottom: 400 }], {
        viewportWidth: vw,
        dockTop: 824,
        dockBottom: 880,
      });
      expect(r).toBe(0);
    });
  });

  describe("visibleRectOf", () => {
    it("returns the panel rect clipped to the viewport", () => {
      const panel = document.createElement("div");
      document.body.appendChild(panel);
      stubLayout(panel, { left: 1100, right: 1700, top: 0, bottom: 900 });
      expect(pos.visibleRectOf(panel)).toEqual({ left: 1100, right: 1600, top: 0, bottom: 900 });
    });

    it("treats a panel clipped away by a collapsed container as invisible", () => {
      const container = document.createElement("div");
      const panel = document.createElement("div");
      container.appendChild(panel);
      document.body.appendChild(container);
      // Container collapsed to width 0 at the right edge, panel right-aligned inside it.
      stubLayout(container, { left: 1600, right: 1600, top: 0, bottom: 900 }, { overflowX: "hidden" });
      stubLayout(panel, { left: 1100, right: 1600, top: 0, bottom: 900 });
      expect(pos.visibleRectOf(panel)).toBeNull();
    });

    it("ignores clipping ancestors above a fixed-position panel", () => {
      const container = document.createElement("div");
      const panel = document.createElement("div");
      container.appendChild(panel);
      document.body.appendChild(container);
      stubLayout(container, { left: 0, right: 0, top: 0, bottom: 0 }, { overflowX: "hidden" });
      stubLayout(panel, { left: 1100, right: 1600, top: 0, bottom: 900 }, { position: "fixed" });
      expect(pos.visibleRectOf(panel)).toEqual({ left: 1100, right: 1600, top: 0, bottom: 900 });
    });

    it("treats hidden or transparent panels as invisible", () => {
      for (const style of [{ display: "none" }, { visibility: "hidden" }, { opacity: "0" }]) {
        const panel = document.createElement("div");
        document.body.appendChild(panel);
        stubLayout(panel, { left: 1100, right: 1600, top: 0, bottom: 900 }, style);
        expect(pos.visibleRectOf(panel)).toBeNull();
      }
    });

    it("respects checkVisibility for hidden ancestors", () => {
      const panel = document.createElement("div");
      document.body.appendChild(panel);
      stubLayout(panel, { left: 1100, right: 1600, top: 0, bottom: 900 });
      panel.checkVisibility = function () {
        return false;
      };
      expect(pos.visibleRectOf(panel)).toBeNull();
    });

    it("returns null for detached or missing elements", () => {
      expect(pos.visibleRectOf(null)).toBeNull();
      expect(pos.visibleRectOf(document.createElement("div"))).toBeNull();
    });
  });
});
