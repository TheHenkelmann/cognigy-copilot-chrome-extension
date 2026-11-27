import { beforeEach, describe, expect, it, vi } from "vitest";

const BASE = "https://api-eon.cognigy.cloud";
const LINK = BASE + "/new/v2.0/snapshots/abc/downloadNFS/token-123";

async function loadApi(rawFetch) {
  window.__CCP__ = {};
  window.__cognigyCopilotNamingState = { baseUrl: BASE, bearerToken: "Bearer secret", rawFetch: rawFetch };
  vi.resetModules();
  await import("../inject/release/release-api.js");
  return window.__CCP__.release.api;
}

function fileResponse(body, headers) {
  return new Response(body, { status: 200, headers: headers || {} });
}

describe("release snapshot download", () => {
  let rawFetch;

  beforeEach(() => {
    rawFetch = vi.fn();
  });

  it("fetches an API download link with the bearer token (opening it in a tab answers 401)", async () => {
    rawFetch.mockResolvedValue(fileResponse("PK-data"));
    const api = await loadApi(rawFetch);
    const file = await api.downloadSnapshotFile(LINK);
    expect(rawFetch).toHaveBeenCalledTimes(1);
    const [url, init] = rawFetch.mock.calls[0];
    expect(url).toBe(LINK);
    expect(init.method).toBe("GET");
    expect(init.headers.get("Authorization")).toBe("Bearer secret");
    expect(file.blob.size).toBe(7);
    expect(file.filename).toBe("");
  });

  it("takes the filename from Content-Disposition when exposed", async () => {
    rawFetch.mockResolvedValue(
      fileResponse("x", { "Content-Disposition": 'attachment; filename="Release 1.2.csnap"' })
    );
    const api = await loadApi(rawFetch);
    expect((await api.downloadSnapshotFile(LINK)).filename).toBe("Release 1.2.csnap");

    rawFetch.mockResolvedValue(
      fileResponse("x", { "Content-Disposition": "attachment; filename*=UTF-8''R%C3%BCckbau.csnap" })
    );
    expect((await api.downloadSnapshotFile(LINK)).filename).toBe("Rückbau.csnap");
  });

  it("reports the API error detail", async () => {
    rawFetch.mockResolvedValue(
      new Response(JSON.stringify({ title: "Unauthorized", detail: "Unauthorized", status: 401 }), {
        status: 401,
      })
    );
    const api = await loadApi(rawFetch);
    await expect(api.downloadSnapshotFile(LINK)).rejects.toThrow("API 401: Unauthorized");
  });

  it("never sends the token to another origin", async () => {
    const api = await loadApi(rawFetch);
    const foreign = "https://storage.example.com/snap.csnap?sig=1";
    expect(api.isApiUrl(foreign)).toBe(false);
    await expect(api.downloadSnapshotFile(foreign)).rejects.toThrow();
    expect(rawFetch).not.toHaveBeenCalled();
  });

  it("recognises API links, also relative ones", async () => {
    const api = await loadApi(rawFetch);
    expect(api.isApiUrl(LINK)).toBe(true);
    expect(api.isApiUrl("/new/v2.0/snapshots/abc/downloadNFS/t")).toBe(true);
    expect(api.isApiUrl("")).toBe(false);
  });
});
