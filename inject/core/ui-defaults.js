/**
 * Cognigy UI defaults applied once per page load.
 *
 * Turns off Cognigy UI switches the user wants off after every reload
 * (e.g. "Show last node", "Follow flow"). The switches are React-controlled
 * MUI inputs, so they are toggled with a real `click()` and never by setting
 * `checked`, which React would revert.
 *
 * Per switch, from the moment it first appears:
 *   - it is forced off for `SETTLE_MS`, so a stored "on" that the app applies
 *     after the first render is caught as well;
 *   - after that, or as soon as the user clicks it, it is left alone, so the
 *     user can still turn it on for the rest of the page session.
 */
(function ccpUiDefaultsModule() {
  const CCP = (window.__CCP__ = window.__CCP__ || {});
  if (CCP.uiDefaults) return;

  const LOG_PREFIX = "[CCP ui-defaults]";
  /** `aria-labelledby` ids of the switches to turn off on load. */
  const SWITCHES_OFF_ON_LOAD = ["showLastNodeLabel", "followFlowLabel"];
  const SETTLE_MS = 5000;
  /** Wait before clicking the same switch again, so a slow re-render cannot make us toggle it back on. */
  const CLICK_COOLDOWN_MS = 500;
  const MAX_CLICKS = 3;

  /** @type {Map<string, { firstSeenAt: number, lastClickAt: number, clicks: number, done: boolean }>} */
  const states = new Map();
  let observer = null;
  let scanScheduled = false;

  function now() {
    return Date.now();
  }

  function findSwitch(labelId) {
    return document.querySelector('input[type="checkbox"][aria-labelledby="' + labelId + '"]');
  }

  function stateFor(labelId) {
    let s = states.get(labelId);
    if (!s) {
      s = { firstSeenAt: 0, lastClickAt: 0, clicks: 0, done: false };
      states.set(labelId, s);
    }
    return s;
  }

  function allDone() {
    for (let i = 0; i < SWITCHES_OFF_ON_LOAD.length; i++) {
      if (!stateFor(SWITCHES_OFF_ON_LOAD[i]).done) return false;
    }
    return true;
  }

  function finish(labelId) {
    stateFor(labelId).done = true;
    if (allDone()) stop();
  }

  function scan() {
    scanScheduled = false;
    const t = now();
    for (let i = 0; i < SWITCHES_OFF_ON_LOAD.length; i++) {
      const labelId = SWITCHES_OFF_ON_LOAD[i];
      const s = stateFor(labelId);
      if (s.done) continue;
      const input = findSwitch(labelId);
      if (!input) continue;
      if (!s.firstSeenAt) {
        s.firstSeenAt = t;
        setTimeout(function () {
          finish(labelId);
        }, SETTLE_MS);
      }
      if (!input.checked || s.clicks >= MAX_CLICKS) continue;
      if (s.lastClickAt && t - s.lastClickAt < CLICK_COOLDOWN_MS) {
        setTimeout(scheduleScan, CLICK_COOLDOWN_MS);
        continue;
      }
      s.clicks++;
      s.lastClickAt = t;
      // React may revert a controlled input without any DOM mutation: re-check.
      setTimeout(scheduleScan, CLICK_COOLDOWN_MS + 10);
      try {
        input.click();
        console.log(LOG_PREFIX, "turned off", labelId);
      } catch (e) {
        console.warn(LOG_PREFIX, "could not turn off", labelId, e);
      }
    }
  }

  function scheduleScan() {
    if (scanScheduled || !observer) return;
    scanScheduled = true;
    if (typeof requestAnimationFrame === "function") requestAnimationFrame(scan);
    else setTimeout(scan, 16);
  }

  /** A trusted click on a switch (pointer, keyboard or its label) is the user's choice: stop forcing it. */
  function onUserClick(event) {
    if (!event.isTrusted) return;
    const target = event.target;
    if (!target || target.tagName !== "INPUT") return;
    const labelId = target.getAttribute("aria-labelledby");
    if (labelId && SWITCHES_OFF_ON_LOAD.indexOf(labelId) !== -1) finish(labelId);
  }

  function start() {
    if (observer || allDone()) return;
    observer = new MutationObserver(scheduleScan);
    // `class` / `checked`: MUI flips `Mui-checked` when the app applies a stored value.
    observer.observe(document.documentElement, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["class", "checked"],
    });
    document.addEventListener("click", onUserClick, true);
    scheduleScan();
  }

  function stop() {
    if (observer) observer.disconnect();
    observer = null;
    document.removeEventListener("click", onUserClick, true);
  }

  CCP.uiDefaults = { SWITCHES_OFF_ON_LOAD, SETTLE_MS, stop };

  if (document.documentElement) start();
  else document.addEventListener("DOMContentLoaded", start);
})();
