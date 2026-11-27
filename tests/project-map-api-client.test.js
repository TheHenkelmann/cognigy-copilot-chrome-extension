import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

async function loadApiClientModule() {
  window.__CCP__ = {};
  vi.resetModules();
  await import("../inject/project-map/api-client.js");
  return window.__CCP__.projectMap;
}

function response(status, body, headers) {
  return {
    status: status,
    ok: status >= 200 && status < 300,
    headers: new Headers(headers || {}),
    text: async function () {
      return body === undefined ? "" : JSON.stringify(body);
    },
  };
}

function makeClient(pm, rawFetch) {
  return pm.createApiClient({
    getAuth: function () {
      return { baseUrl: "https://api.example.test", bearerToken: "Bearer t" };
    },
    rawFetch: rawFetch,
  });
}

describe("project-map api client", () => {
  let pm;

  beforeEach(async () => {
    vi.useFakeTimers();
    pm = await loadApiClientModule();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("retries a GET on 429 and honours Retry-After", async () => {
    const rawFetch = vi
      .fn()
      .mockResolvedValueOnce(response(429, undefined, { "Retry-After": "2" }))
      .mockResolvedValueOnce(response(200, { _id: "flow-1", name: "Main" }));
    const client = makeClient(pm, rawFetch);

    const p = client.getFlow("flow-1");
    await vi.advanceTimersByTimeAsync(1999);
    expect(rawFetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await expect(p).resolves.toMatchObject({ _id: "flow-1", name: "Main" });
    expect(rawFetch).toHaveBeenCalledTimes(2);
  });

  it("retries a GET after a network error", async () => {
    const rawFetch = vi
      .fn()
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockResolvedValueOnce(response(200, { _id: "flow-1" }));
    const client = makeClient(pm, rawFetch);

    const p = client.getFlow("flow-1");
    await vi.advanceTimersByTimeAsync(1000);
    await expect(p).resolves.toMatchObject({ _id: "flow-1" });
  });

  it("gives up after the retry budget and exposes the status", async () => {
    const rawFetch = vi.fn().mockResolvedValue(response(503));
    const client = makeClient(pm, rawFetch);

    const p = client.getFlow("flow-1");
    const assertion = expect(p).rejects.toMatchObject({ status: 503 });
    await vi.advanceTimersByTimeAsync(60000);
    await assertion;
    expect(rawFetch).toHaveBeenCalledTimes(pm.apiConstants.MAX_GET_RETRIES + 1);
  });

  it("does not retry a 404", async () => {
    const rawFetch = vi.fn().mockResolvedValue(response(404));
    const client = makeClient(pm, rawFetch);

    await expect(client.getFlow("flow-1")).rejects.toMatchObject({ status: 404 });
    expect(rawFetch).toHaveBeenCalledTimes(1);
  });

  it("times out a hanging request and retries it", async () => {
    const rawFetch = vi
      .fn()
      .mockImplementationOnce(function (_url, init) {
        return new Promise(function (_resolve, reject) {
          init.signal.addEventListener("abort", function () {
            reject(new DOMException("aborted", "AbortError"));
          });
        });
      })
      .mockResolvedValueOnce(response(200, { _id: "flow-1" }));
    const client = makeClient(pm, rawFetch);

    const p = client.getFlow("flow-1");
    await vi.advanceTimersByTimeAsync(pm.apiConstants.REQUEST_TIMEOUT_MS + 1000);
    await expect(p).resolves.toMatchObject({ _id: "flow-1" });
    expect(rawFetch).toHaveBeenCalledTimes(2);
  });

  it("caps concurrent requests across all clients", async () => {
    let inFlight = 0;
    let peak = 0;
    const rawFetch = vi.fn(async function () {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 10));
      inFlight--;
      return response(200, { _id: "x" });
    });
    const a = makeClient(pm, rawFetch);
    const b = makeClient(pm, rawFetch);

    const all = [];
    for (let i = 0; i < 20; i++) all.push((i % 2 ? a : b).getFlow("flow-" + i));
    await vi.advanceTimersByTimeAsync(100);
    await Promise.all(all);
    expect(peak).toBe(pm.apiConstants.MAX_CONCURRENT_REQUESTS);
    expect(rawFetch).toHaveBeenCalledTimes(20);
  });
});
