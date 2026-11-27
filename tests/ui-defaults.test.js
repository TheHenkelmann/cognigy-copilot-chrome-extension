import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** MUI-like switch: the input lives in the DOM, a click toggles it. */
function addSwitch(labelId, checked) {
  const input = document.createElement("input");
  input.type = "checkbox";
  input.className = "MuiSwitch-input";
  input.setAttribute("aria-labelledby", labelId);
  input.checked = checked;
  document.body.appendChild(input);
  return input;
}

async function loadModule() {
  window.__CCP__ = {};
  vi.resetModules();
  await import("../inject/core/ui-defaults.js");
  return window.__CCP__.uiDefaults;
}

async function flush(ms) {
  await vi.advanceTimersByTimeAsync(ms || 50);
}

describe("ui defaults", () => {
  let mod;

  beforeEach(() => {
    vi.useFakeTimers();
    document.body.innerHTML = "";
  });

  afterEach(() => {
    if (mod) mod.stop();
    vi.useRealTimers();
  });

  it("turns off both switches that are on at load", async () => {
    const lastNode = addSwitch("showLastNodeLabel", true);
    const followFlow = addSwitch("followFlowLabel", true);
    mod = await loadModule();
    await flush();
    expect(lastNode.checked).toBe(false);
    expect(followFlow.checked).toBe(false);
  });

  it("turns off a switch that is rendered later", async () => {
    mod = await loadModule();
    await flush();
    const followFlow = addSwitch("followFlowLabel", true);
    await flush();
    expect(followFlow.checked).toBe(false);
  });

  it("catches a stored 'on' applied shortly after the first render", async () => {
    mod = await loadModule();
    const lastNode = addSwitch("showLastNodeLabel", false);
    await flush();
    lastNode.checked = true;
    lastNode.setAttribute("checked", "");
    await flush(600);
    expect(lastNode.checked).toBe(false);
  });

  it("leaves the switch alone once the settle window is over", async () => {
    mod = await loadModule();
    const lastNode = addSwitch("showLastNodeLabel", true);
    const followFlow = addSwitch("followFlowLabel", false);
    await flush(mod.SETTLE_MS + 100);
    expect(lastNode.checked).toBe(false);

    // User turns it back on later in the session.
    lastNode.checked = true;
    followFlow.checked = true;
    followFlow.setAttribute("checked", "");
    await flush(1000);
    expect(lastNode.checked).toBe(true);
    expect(followFlow.checked).toBe(true);
  });

  it("does not fight a switch whose state never changes", async () => {
    mod = await loadModule();
    const stuck = addSwitch("followFlowLabel", true);
    const clicks = vi.fn(function (e) {
      e.preventDefault(); // app keeps it on
    });
    stuck.addEventListener("click", clicks);
    await flush(mod.SETTLE_MS);
    expect(clicks).toHaveBeenCalledTimes(3);
  });

  it("ignores unrelated switches", async () => {
    const other = addSwitch("somethingElseLabel", true);
    mod = await loadModule();
    await flush();
    expect(other.checked).toBe(true);
  });
});
