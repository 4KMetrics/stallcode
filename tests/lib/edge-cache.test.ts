import { describe, it, expect } from "vitest";
import { cacheMatch, cachePut, canonicalCacheKey } from "../../src/lib/edge-cache";

// Regression: a HEAD probe (curl -I, uptime monitors) reaches the QR route with
// the same URL as a GET. caches.default.put() throws TypeError on non-GET, which
// was logging on every HEAD hit in prod (found via Workers observability 2026-07-07).
// Old code awaited that put → threw here; the guard makes it a clean no-op.
describe("edge-cache non-GET guard", () => {
  const headReq = () =>
    new Request("https://stallco.de/api/qr?slug=head-guard&format=png&size=4", { method: "HEAD" });

  it("cachePut resolves (does not throw) for a HEAD request", async () => {
    // No ExecutionContext → cachePut awaits the put; without the guard this rejects
    // with 'Cannot cache response to non-GET request'.
    await expect(cachePut(headReq(), new Response("body"))).resolves.toBeUndefined();
  });

  it("cachePut(HEAD) stores nothing — a later GET for the same URL misses", async () => {
    await cachePut(headReq(), new Response("body"));
    const getReq = new Request("https://stallco.de/api/qr?slug=head-guard&format=png&size=4");
    expect(await cacheMatch(getReq)).toBeUndefined();
  });

  it("cacheMatch returns undefined for a HEAD request", async () => {
    expect(await cacheMatch(headReq())).toBeUndefined();
  });
});

// "My colors" (Task 4 UI): the /api/oneshot/qr preview route allowlists dark/light
// so two different custom color pairs for the same url/style don't collapse onto
// the same cache entry (see tests/api/oneshot-qr.test.ts for the end-to-end proof
// via renderQrPng call counts).
describe("canonicalCacheKey allowlists dark/light (oneshot custom-color preview)", () => {
  it("includes allowlisted dark/light params and drops everything else", () => {
    const url = new URL(
      "https://stallco.de/api/oneshot/qr?url=https://acme.example&dark=%231a2b4a&light=%23faf6ed&junk=drop"
    );
    const key = canonicalCacheKey(url, ["url", "dark", "light"]);
    expect(key.url).toContain("dark=%231a2b4a");
    expect(key.url).toContain("light=%23faf6ed");
    expect(key.url).not.toContain("junk");
  });

  it("two requests differing only in dark/light produce distinct cache keys", () => {
    const base = "https://stallco.de/api/oneshot/qr?url=https://acme.example&style=custom";
    const keyA = canonicalCacheKey(new URL(base + "&dark=%23000000&light=%23ffffff"), ["url", "style", "dark", "light"]);
    const keyB = canonicalCacheKey(new URL(base + "&dark=%231a2b4a&light=%23faf6ed"), ["url", "style", "dark", "light"]);
    expect(keyA.url).not.toBe(keyB.url);
  });
});
