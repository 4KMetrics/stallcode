import { describe, it, expect } from "vitest";
import { canonicalCacheKey } from "./edge-cache";

describe("canonicalCacheKey", () => {
  const base = "https://stallco.de/api/qr";

  it("strips junk params — a cache-bust attempt keys identically", () => {
    const clean = canonicalCacheKey(new URL(`${base}?slug=jane&format=png`), ["slug", "format"]);
    const junk = canonicalCacheKey(new URL(`${base}?slug=jane&format=png&x=123&evil=1`), ["slug", "format"]);
    expect(junk.url).toBe(clean.url);
  });

  it("differs when a REAL param differs", () => {
    const a = canonicalCacheKey(new URL(`${base}?slug=jane`), ["slug"]);
    const b = canonicalCacheKey(new URL(`${base}?slug=joan`), ["slug"]);
    expect(a.url).not.toBe(b.url);
  });

  it("is order-stable (sorted params)", () => {
    const a = canonicalCacheKey(new URL(`${base}?b=2&a=1`), ["a", "b"]);
    const b = canonicalCacheKey(new URL(`${base}?a=1&b=2`), ["b", "a"]);
    expect(a.url).toBe(b.url);
  });

  it("preserves the request method for the HEAD-probe short-circuit", () => {
    const head = canonicalCacheKey(new URL(base), [], new Request(base, { method: "HEAD" }));
    expect(head.method).toBe("HEAD");
  });
});
