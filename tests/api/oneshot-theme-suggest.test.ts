import { describe, it, expect, vi, afterEach } from "vitest";
import { GET } from "../../src/pages/api/oneshot/theme-suggest";
import { darkenForContrast, HARVESTED_LIGHT } from "../../src/lib/theme-from-site";
import { isValidQrColorPair } from "../../src/lib/styles";

function ctx(query: string, ip = "198.51.100.9") {
  const request = new Request(`https://stallco.de/api/oneshot/theme-suggest?${query}`, {
    headers: { "CF-Connecting-IP": ip },
  });
  return { request } as any;
}

const page = (body: string) => new Response(body, { status: 200, headers: { "content-type": "text/html" } });

afterEach(() => vi.unstubAllGlobals());

// "My brand" (plan-feat-look-step.md Task 4): unauthenticated harvest of the
// buyer's OWN destination url — no account, no booth link lookup, unlike the
// dashboard's /api/theme-suggest.
describe("GET /api/oneshot/theme-suggest", () => {
  it("400s an unsafe/invalid url and never fetches", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const res = await GET(ctx("url=" + encodeURIComponent("javascript:alert(1)")));
    expect(res.status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("400s when url is missing entirely", async () => {
    const res = await GET(ctx(""));
    expect(res.status).toBe(400);
  });

  it("found:true with the darkened accent, fixed near-white light + hostname", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => page(
      `<meta name="theme-color" content="#b05c2e"><style>.a{color:#b05c2e}</style>`
    )));
    const res = await GET(ctx("url=" + encodeURIComponent("https://gruessebakery.example/menu"), "203.0.113.31"));
    const j = await res.json() as { found: boolean; dark?: string; light?: string; hostname?: string };
    expect(res.status).toBe(200);
    expect(j.found).toBe(true);
    expect(j.dark).toBe(darkenForContrast("#b05c2e", HARVESTED_LIGHT));
    expect(j.light).toBe("#faf6ed");
    expect(j.hostname).toBe("gruessebakery.example");
    expect(isValidQrColorPair(j.dark, j.light)).toBe(true);
  });

  it("darkens a low-contrast (but harvestable) accent before returning it", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => page(
      `<meta name="theme-color" content="#f0c040"><style>.a{color:#f0c040}</style>`
    )));
    const res = await GET(ctx("url=" + encodeURIComponent("https://pale.example"), "203.0.113.32"));
    const j = await res.json() as { found: boolean; dark?: string; light?: string };
    expect(j.found).toBe(true);
    expect(j.dark).not.toBe("#f0c040"); // too low-contrast on near-white as-is — must have been darkened
    expect(isValidQrColorPair(j.dark, j.light)).toBe(true);
  });

  it("found:false when the site has no confident palette", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => page(`<style>a{color:#777777}b{color:#888888}</style>`)));
    const res = await GET(ctx("url=" + encodeURIComponent("https://grey.example"), "203.0.113.33"));
    const j = await res.json() as { found: boolean };
    expect(res.status).toBe(200);
    expect(j.found).toBe(false);
  });

  it("found:false (not an error) when the fetch itself fails", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("network down"); }));
    const res = await GET(ctx("url=" + encodeURIComponent("https://down.example"), "203.0.113.34"));
    expect(res.status).toBe(200);
    expect((await res.json() as any).found).toBe(false);
  });

  it("rate-limits one IP to 10/hour then 429s the 11th", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => page(`<style>a{color:#777777}</style>`)));
    const ip = "203.0.113.90";
    for (let i = 0; i < 10; i++) {
      expect((await GET(ctx("url=" + encodeURIComponent(`https://acme${i}.example`), ip))).status).toBe(200);
    }
    const blocked = await GET(ctx("url=" + encodeURIComponent("https://acme-over.example"), ip));
    expect(blocked.status).toBe(429);
  });
});
