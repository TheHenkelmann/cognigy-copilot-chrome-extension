import { beforeEach, describe, expect, it, vi } from "vitest";
import { loadIifeModule } from "./helpers/load-iife.js";

describe("api-prefix", () => {
  let apiPrefix;

  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    window.__CCP__ = {};
    await loadIifeModule("inject/core/api-prefix.js");
    apiPrefix = window.__CCP__.apiPrefix;
  });

  it("strips both /v2.0 and /new/v2.0 and rejects other paths", () => {
    expect(apiPrefix.rest("/v2.0/flows/abc/chart")).toBe("/flows/abc/chart");
    expect(apiPrefix.rest("/new/v2.0/flows")).toBe("/flows");
    expect(apiPrefix.rest("/v2.0")).toBe("");
    expect(apiPrefix.rest("/v2.0x/flows")).toBeNull();
    expect(apiPrefix.rest("/other/v2.0/flows")).toBeNull();
  });

  it("defaults to /v2.0 and follows the prefix the UI uses", () => {
    expect(apiPrefix.base()).toBe("/v2.0");
    expect(apiPrefix.observe("/new/v2.0/flows")).toBe(true);
    expect(apiPrefix.base()).toBe("/new/v2.0");
    expect(apiPrefix.observe("/new/v2.0/flows")).toBe(false);
    expect(apiPrefix.observe("/v2.0/flows")).toBe(true);
    expect(apiPrefix.base()).toBe("/v2.0");
  });

  it("ignores /external routes when detecting the prefix", () => {
    apiPrefix.observe("/new/v2.0/flows");
    expect(apiPrefix.observe("/v2.0/external/alexa/users/me")).toBe(false);
    expect(apiPrefix.base()).toBe("/new/v2.0");
  });
});
