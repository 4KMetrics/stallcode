import { env } from "cloudflare:test";
import { describe, it, expect, beforeEach, vi } from "vitest";
import { encode as encodePng } from "fast-png";
import { GET } from "../../src/pages/api/qr";
import * as qrPng from "../../src/lib/qr-png";
import * as qrLib from "../../src/lib/qr";
import * as printQa from "../../src/lib/print-qa";
import { ONESHOT_LOGO_PREFIX } from "../../src/lib/qr-logo";
import { canonicalCacheKey } from "../../src/lib/edge-cache";

function ctx(query: string) {
  return { url: new URL(`https://stallco.de/api/qr?${query}`), locals: { runtime: { env } } } as any;
}

async function seedPage(slug: string, unlocked: number) {
  const now = Date.now();
  await env.DB.exec("DELETE FROM booth_pages"); await env.DB.exec("DELETE FROM users");
  await env.DB.prepare("INSERT INTO users (id,email,created_at) VALUES (?,?,?)").bind("uq","q@x.co",now).run();
  await env.DB.prepare("INSERT INTO booth_pages (id,user_id,slug,status,expires_at,style_pack_unlocked,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)")
    .bind("pq","uq",slug,"active",now+1e10,unlocked,now,now).run();
}

// LOOK PERSISTENCE (Task 3/5): a booth page with a SAVED look (qr_style /
// qr_dark+qr_light / qr_logo_key, written by /api/publish + /api/qr-look). look is
// deliberately loose (may carry an invalid stored pair/key to exercise the
// founder-invariant net — the writers validate, but the net must still hold).
async function seedPageWithLook(
  slug: string, unlocked: number, look: { qrStyle?: string; qrDark?: string; qrLight?: string; qrLogoKey?: string }
) {
  const now = Date.now();
  await env.DB.exec("DELETE FROM booth_pages"); await env.DB.exec("DELETE FROM users");
  await env.DB.prepare("INSERT INTO users (id,email,created_at) VALUES (?,?,?)").bind("uq","q@x.co",now).run();
  await env.DB.prepare(
    "INSERT INTO booth_pages (id,user_id,slug,status,expires_at,style_pack_unlocked,qr_style,qr_dark,qr_light,qr_logo_key,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)"
  ).bind("pq", "uq", slug, "active", now + 1e10, unlocked, look.qrStyle ?? null, look.qrDark ?? null, look.qrLight ?? null, look.qrLogoKey ?? null, now, now).run();
}

describe("GET /api/qr", () => {
  beforeEach(async () => {
    await env.DB.exec("DELETE FROM booth_pages");
    await env.DB.exec("DELETE FROM users");
  });
  it("serves an inline PNG (NO attachment) so Safari renders it in an <img>", async () => {
    // Content-Disposition: attachment makes Safari show a broken-image icon in an
    // <img> (Chromium renders it) — the founder's dead dashboard QR. Inline display
    // must omit it; only ?download=1 attaches.
    const res = await GET(ctx("slug=jordan&format=png&size=2"));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(res.headers.get("content-disposition")).toBeNull();
    const buf = new Uint8Array(await res.arrayBuffer());
    expect(buf[0]).toBe(0x89);
  });
  it("forces a download (attachment filename) only when ?download=1", async () => {
    const res = await GET(ctx("slug=jordan&format=png&size=2&download=1"));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-disposition")).toContain("attachment");
    expect(res.headers.get("content-disposition")).toContain("jordan");
  });
  it("returns an SVG", async () => {
    const res = await GET(ctx("slug=jordan&format=svg"));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("image/svg+xml");
    expect(await res.text()).toContain("<svg");
  });
  it("returns a PDF", async () => {
    const res = await GET(ctx("slug=jordan&format=pdf&size=4&label=framed"));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/pdf");
  });
  it("rejects an invalid slug (400)", async () => {
    const res = await GET(ctx("slug=bad%20slug&format=png"));
    expect(res.status).toBe(400);
  });
  it("rejects an invalid format (400)", async () => {
    const res = await GET(ctx("slug=jordan&format=gif"));
    expect(res.status).toBe(400);
  });
  it("rejects a size below the 1in floor (400)", async () => {
    const res = await GET(ctx("slug=jordan&format=png&size=0.5"));
    expect(res.status).toBe(400);
  });
  it("rejects a size above the 12in ceiling (400)", async () => {
    const res = await GET(ctx("slug=jordan&format=pdf&size=13&label=minimal"));
    expect(res.status).toBe(400);
  });
  it("rejects a non-numeric size (400)", async () => {
    const res = await GET(ctx("slug=jordan&format=png&size=huge"));
    expect(res.status).toBe(400);
  });
  it("accepts a fractional in-bounds png size (step 0.5)", async () => {
    const res = await GET(ctx("slug=jordan&format=png&size=6.5"));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
  });
  it("accepts an in-bounds pdf size the old presets never offered", async () => {
    const res = await GET(ctx("slug=jordan&format=pdf&size=8&label=minimal"));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/pdf");
  });
  it("serves a styled PNG when the page has unlocked the pack", async () => {
    await seedPage("jordan", 1);
    const res = await GET(ctx("slug=jordan&format=png&size=2&style=midnight"));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
  });
  // plan-feat-look-step.md Task 5: the style_pack_unlocked entitlement gate is
  // gone — every booth subscription includes every look now.
  it("still serves a paid style when the pack is not unlocked (entitlement gate removed)", async () => {
    await seedPage("jordan", 0);
    const res = await GET(ctx("slug=jordan&format=png&size=2&style=midnight"));
    expect(res.status).toBe(200);
  });
  it("serves the free plain style with no unlock needed", async () => {
    await seedPage("jordan", 0);
    const res = await GET(ctx("slug=jordan&format=png&size=2&style=plain"));
    expect(res.status).toBe(200);
  });

  // preview=1 still clamps render size (dashboard/wizard tile thumbnails); every
  // style/pair/logo is unconditionally servable now, preview or not.
  it("serves an inline PNG preview with preview=1", async () => {
    await seedPage("jordan", 0);
    const res = await GET(ctx("slug=jordan&format=png&size=4&style=midnight&preview=1"));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(res.headers.get("content-disposition")).toBeNull();
  });
  it("serves an SVG preview of any style (no entitlement to paywall)", async () => {
    await seedPage("jordan", 0);
    const res = await GET(ctx("slug=jordan&format=svg&style=midnight&preview=1"));
    expect(res.status).toBe(200);
  });

  it("flows a shaped paid style through every format when unlocked", async () => {
    await seedPage("jordan", 1);
    for (const [format, q] of [
      ["image/png", "format=png&size=4"],
      ["image/svg+xml", "format=svg"],
      ["application/pdf", "format=pdf&size=4&label=minimal"],
    ] as const) {
      const res = await GET(ctx(`slug=jordan&${q}&style=forest`)); // forest = rounded
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain(format);
    }
  });

  it("422s a dots style whose modules fall below the shaped print-size floor", async () => {
    // A dots style needs ~1.0mm/module; at 1in this payload's modules are smaller,
    // so the moat rejects it rather than ship an unscannable dotted code.
    await seedPage("jordan", 1);
    const dots = await GET(ctx("slug=jordan&format=png&size=1&style=ink")); // ink = dots
    expect(dots.status).toBe(422);
    // The same payload/size in a square style still ships (squares clear 0.6mm).
    const square = await GET(ctx("slug=jordan&format=png&size=1&style=midnight"));
    expect(square.status).toBe(200);
  });
});

// A 20-char slug -> ~59-char target -> a 37-module matrix that is too dense to
// print at 1in (0.564mm/module < the 0.6mm floor). Verified via qrMatrix math.
const DENSE_SLUG = "denseqrslugtoolongxx";

// Incident fix/qr-edge-cache: GET /api/qr recomputed a full decode-verify + PNG/PDF
// pixel render on every request and tripped Workers CPU limits (Error 1102). The
// output for a given URL is byte-deterministic, so every deterministic render is
// memoized in the per-colo edge cache — including styled/custom-pair/logo looks
// now that the style_pack_unlocked entitlement gate is gone (plan-feat-look-step.md
// Task 5): nothing per-request needs re-checking anymore, so nothing needs to skip
// the cache. A booth's saved-look change is handled by an explicit purge on save
// (qr-look.ts), not by excluding it from caching.
describe("GET /api/qr — edge cache + CPU memo", () => {
  beforeEach(async () => {
    await env.DB.exec("DELETE FROM booth_pages");
    await env.DB.exec("DELETE FROM users");
    vi.restoreAllMocks();
  });

  it("(a) serves the second identical GET from the edge cache — render runs once", async () => {
    const spy = vi.spyOn(qrPng, "renderQrPng");
    const q = "slug=cachehit&format=png&size=3"; // unique slug, plain (free) default
    const r1 = await GET(ctx(q));
    expect(r1.status).toBe(200);
    const r2 = await GET(ctx(q));
    expect(r2.status).toBe(200);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(new Uint8Array(await r2.arrayBuffer())[0]).toBe(0x89); // cache hit is still a valid PNG
  });

  it("respelled and fractional sizes share one cache entry — a size tweak cannot force a fresh render", async () => {
    const spy = vi.spyOn(qrPng, "renderQrPng");
    for (const size of ["3", "3.0", "3.0001", "3.1", "2.9"]) {
      expect((await GET(ctx(`slug=sizebust&format=png&size=${size}`))).status).toBe(200);
    }
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0][1]).toBe(3); // rendered at the snapped size
  });

  it("a real half-inch step still renders at its own size", async () => {
    const spy = vi.spyOn(qrPng, "renderQrPng");
    await GET(ctx("slug=sizestep&format=png&size=6.5"));
    expect(spy.mock.calls[0][1]).toBe(6.5);
  });

  it("an SVG ignores size, so size never varies its cache entry", async () => {
    const spy = vi.spyOn(qrLib, "generateQrSvg");
    await GET(ctx("slug=svgsize&format=svg&size=2"));
    await GET(ctx("slug=svgsize&format=svg&size=7.3"));
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("(b) a cacheable 200 carries Cache-Control: public, max-age=86400", async () => {
    const res = await GET(ctx("slug=cchdr&format=png&size=2"));
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("public, max-age=86400");
  });

  // Review fix: zone purge_cache can't reliably reach Worker-custom-keyed
  // caches.default entries and Cache-Tag purge is Enterprise-only on this zone —
  // a SAVED look's default-path render caps at 1h staleness instead (the qr-look
  // save endpoint's own colo-local delete is best-effort, not a guarantee).
  it("(b) a booth-SAVED look's default render caps at max-age=3600 (1h), not 24h", async () => {
    await seedPageWithLook("ttlsaved", 1, { qrDark: "#1a2b4a", qrLight: "#faf6ed" });
    const res = await GET(ctx("slug=ttlsaved&format=png&size=2"));
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("public, max-age=3600");
  });

  it("(b) a booth with NO saved look still gets the full 24h (nothing on the row can go stale)", async () => {
    await seedPageWithLook("ttlnone", 1, {});
    const res = await GET(ctx("slug=ttlnone&format=png&size=2"));
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("public, max-age=86400");
  });

  it("(b) an EXPLICIT query custom pair still gets 24h — fully deterministic from the URL, no row to go stale", async () => {
    await seedPage("ttlexplicit", 1);
    const res = await GET(ctx("slug=ttlexplicit&format=png&size=2&dark=%23000000&light=%23ffffff"));
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("public, max-age=86400");
  });

  // plan-feat-look-step.md Task 5: a styled/custom-pair/logo response IS cached now
  // (the removed 403 gate was the only reason it used to be excluded).
  it("(c) a styled 200 (previously entitlement-gated) is now edge-cached too", async () => {
    await seedPage("nowcached", 0);
    const q = "slug=nowcached&format=png&size=2&style=midnight";
    const res = await GET(ctx(q));
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("public, max-age=86400");
    // canonicalCacheKey sorts+allowlists params, so the reconstructed lookup key
    // must go through the same helper, not a raw URL string.
    const key = canonicalCacheKey(new URL(`https://stallco.de/api/qr?${q}`), ["slug", "format", "size", "label", "download", "preview", "style", "dark", "light", "logo_key"]);
    const cached = await (caches as any).default.match(key);
    expect(cached).not.toBeUndefined();
  });

  it("(c) a 422 too-dense response is no-store and is never cached", async () => {
    const q = `slug=${DENSE_SLUG}&format=png&size=1`;
    const res = await GET(ctx(q));
    expect(res.status).toBe(422);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const cached = await (caches as any).default.match(new Request(new URL(`https://stallco.de/api/qr?${q}`)));
    expect(cached).toBeUndefined();
  });

  it("(d) memoizes the decode verdict — the decoder runs once for two same-style requests", async () => {
    await seedPage("memodecode", 1);
    const spy = vi.spyOn(printQa, "decodeMatchesStyle");
    // Different format/size => different cache keys, so both requests are cache
    // MISSes and reach the decode gate — but they share one (target, styleId)
    // verdict via the isolate-lifetime decode memo, so the expensive decode runs
    // exactly once regardless of the edge cache.
    await GET(ctx("slug=memodecode&format=png&size=2&style=midnight"));
    await GET(ctx("slug=memodecode&format=svg&style=midnight"));
    expect(spy).toHaveBeenCalledTimes(1);
  });

  // BOOTH HOT-PATH FIX (plan-feat-look-step.md Task 5, required from the Task 3
  // review): a cache HIT must never read D1 — the whole point of moving the
  // booth-saved-look read to after the cache check.
  it("(e) a cache HIT never touches D1 (spies on DB.prepare after warming the cache)", async () => {
    await seedPageWithLook("hotpath", 1, { qrDark: "#1a2b4a", qrLight: "#faf6ed" });
    const q = "slug=hotpath&format=png&size=2"; // no explicit style/dark/light query
    const warm = await GET(ctx(q));
    expect(warm.status).toBe(200); // primed the cache (this request DOES read D1)

    const spy = vi.spyOn(env.DB, "prepare");
    const hit = await GET(ctx(q));
    expect(hit.status).toBe(200);
    expect(spy).not.toHaveBeenCalled();
  });

  // An explicit ?dark=/&light= query is fully deterministic from the URL alone —
  // it never reads D1 at all, cache hit or miss.
  it("(e) an explicit-query custom-pair request never reads D1, even on a cache miss", async () => {
    await seedPage("explicitnod1", 1);
    const spy = vi.spyOn(env.DB, "prepare");
    const res = await GET(ctx("slug=explicitnod1&format=png&size=2&dark=%23000000&light=%23ffffff"));
    expect(res.status).toBe(200);
    expect(spy).not.toHaveBeenCalled();
  });
});

// Train-review regressions: previews must never be the paid deliverable.
describe("GET /api/qr — preview clamp (review blocker)", () => {
  it("clamps a paid-style preview to 2in even when size=12 is requested", async () => {
    const res = await GET(ctx("slug=jordan&format=png&size=12&style=midnight&preview=1"));
    expect(res.status).toBe(200);
    const { decode } = await import("fast-png");
    const png = decode(new Uint8Array(await res.arrayBuffer()));
    // 2in at 300dpi ≈ 600px (module rounding wiggles it slightly); 12in would be ~3600.
    expect(png.width).toBeLessThan(900);
  });

  it("now serves the styled DOWNLOAD too (entitlement gate removed, Task 5)", async () => {
    const res = await GET(ctx("slug=jordan&format=png&size=4&style=midnight&download=1"));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-disposition")).toContain("attachment");
  });
});

// LOOK PERSISTENCE (Task 3): the booth's SAVED look (qr_style / qr_dark+qr_light) is the
// DEFAULT render when no ?style=/&dark=/&light= override is present — so Task 5's UI only
// has to write the columns, never touch this route again.
describe("GET /api/qr — booth-saved look (qr_style / qr_dark / qr_light)", () => {
  beforeEach(async () => {
    await env.DB.exec("DELETE FROM booth_pages");
    await env.DB.exec("DELETE FROM users");
    vi.restoreAllMocks();
  });

  it("honors a booth-saved curated style when no ?style= query is given", async () => {
    await seedPageWithLook("boothstyle", 1, { qrStyle: "midnight" });
    const spy = vi.spyOn(qrPng, "renderQrPng");
    const res = await GET(ctx("slug=boothstyle&format=png&size=2"));
    expect(res.status).toBe(200);
    expect(spy.mock.lastCall?.[2]).toMatchObject({ id: "midnight" });
  });

  it("honors a booth-saved custom dark/light pair when no query is given", async () => {
    await seedPageWithLook("boothcolors", 1, { qrDark: "#1a2b4a", qrLight: "#faf6ed" });
    const spy = vi.spyOn(qrPng, "renderQrPng");
    const res = await GET(ctx("slug=boothcolors&format=png&size=2"));
    expect(res.status).toBe(200);
    expect(spy.mock.lastCall?.[2]).toMatchObject({ id: "custom", dark: [26, 43, 74], light: [250, 246, 237] });
  });

  it("an explicit ?style= query overrides the booth-saved look, not the other way round", async () => {
    await seedPageWithLook("boothoverride", 1, { qrStyle: "midnight" });
    const spy = vi.spyOn(qrPng, "renderQrPng");
    const res = await GET(ctx("slug=boothoverride&format=png&size=2&style=forest"));
    expect(res.status).toBe(200);
    expect(spy.mock.lastCall?.[2]).toMatchObject({ id: "forest" });
  });

  it("plain default is untouched when the booth has never saved a look (no columns set)", async () => {
    await seedPageWithLook("boothplain", 0, {});
    const res = await GET(ctx("slug=boothplain&format=png&size=2"));
    expect(res.status).toBe(200); // free style, no unlock needed
  });

  // plan-feat-look-step.md Task 5: style_pack_unlocked=0 no longer matters — every
  // booth-saved look renders regardless.
  it("serves a booth-saved custom pair even when style_pack_unlocked=0", async () => {
    await seedPageWithLook("boothnowunlocked", 0, { qrDark: "#000000", qrLight: "#ffffff" });
    const res = await GET(ctx("slug=boothnowunlocked&format=png&size=2"));
    expect(res.status).toBe(200);
  });

  it("serves a booth-saved curated style even when style_pack_unlocked=0", async () => {
    await seedPageWithLook("boothnowunlockedstyle", 0, { qrStyle: "midnight" });
    const res = await GET(ctx("slug=boothnowunlockedstyle&format=png&size=2"));
    expect(res.status).toBe(200);
  });

  // Founder invariant net: a corrupted/tampered row must refuse honestly rather
  // than ship a bad code, even though the writers (publish.ts / qr-look.ts) validate.
  it("422s with an honest message when a stored pair fails the contrast/polarity gate", async () => {
    await seedPageWithLook("boothbadpair", 1, { qrDark: "#888888", qrLight: "#999999" });
    const res = await GET(ctx("slug=boothbadpair&format=png&size=2"));
    expect(res.status).toBe(422);
    expect(await res.text()).toMatch(/could not be verified/i);
  });

  it("two different booth-saved custom pairs are decode-memoized independently (no key collision)", async () => {
    const spy = vi.spyOn(printQa, "decodeMatchesStyle");
    await seedPageWithLook("boothmemoA", 1, { qrDark: "#000000", qrLight: "#ffffff" });
    expect((await GET(ctx("slug=boothmemoA&format=png&size=2"))).status).toBe(200);
    await seedPageWithLook("boothmemoB", 1, { qrDark: "#1a2b4a", qrLight: "#faf6ed" });
    expect((await GET(ctx("slug=boothmemoB&format=png&size=2"))).status).toBe(200);
    expect(spy).toHaveBeenCalledTimes(2); // distinct slugs+pairs, not collapsed into one verdict
  });

  // "My logo" (Task 5): precedence logo > custom pair > style_id > plain, same as
  // oneshot/qr.ts — a booth-saved logo look renders as the default when no query
  // overrides it, and always wins over a simultaneously-saved color pair.
  describe("booth-saved qr_logo_key", () => {
    function validPng(w = 16, h = 16): Uint8Array {
      const data = new Uint8Array(w * h * 4);
      for (let i = 0; i < data.length; i += 4) { data[i] = 200; data[i + 1] = 30; data[i + 2] = 60; data[i + 3] = 255; }
      return encodePng({ width: w, height: h, data, channels: 4 });
    }
    async function seedLogo(bytes = validPng()): Promise<string> {
      const key = `${ONESHOT_LOGO_PREFIX}${crypto.randomUUID()}.png`;
      await env.QR_ASSETS.put(key, bytes);
      return key;
    }

    it("renders the booth-saved logo as the default when no query overrides it", async () => {
      const key = await seedLogo();
      await seedPageWithLook("boothlogo", 1, { qrLogoKey: key });
      const spy = vi.spyOn(qrPng, "renderQrPng");
      const res = await GET(ctx("slug=boothlogo&format=png&size=2"));
      expect(res.status).toBe(200);
      expect(spy.mock.lastCall?.[2]).toMatchObject({ id: "plain" });
      expect(spy.mock.lastCall?.[3]).toMatchObject({ areaFraction: expect.any(Number) });
    });

    it("renders the booth-saved logo in the PDF download", async () => {
      const key = await seedLogo();
      await seedPageWithLook("boothlogopdf", 1, { qrLogoKey: key });
      const res = await GET(ctx("slug=boothlogopdf&format=pdf&size=4&download=1"));
      expect(res.status).toBe(200);
      const pdf = new TextDecoder("latin1").decode(new Uint8Array(await res.arrayBuffer()));
      expect(pdf).toContain("/Subtype /Image");
      expect(pdf).toContain("/Im1 Do");
    });

    it("a saved logo wins over a simultaneously-saved color pair (precedence)", async () => {
      const key = await seedLogo();
      await seedPageWithLook("boothlogoprecedence", 1, { qrLogoKey: key, qrDark: "#1a2b4a", qrLight: "#faf6ed" });
      const spy = vi.spyOn(qrPng, "renderQrPng");
      const res = await GET(ctx("slug=boothlogoprecedence&format=png&size=2"));
      expect(res.status).toBe(200);
      expect(spy.mock.lastCall?.[2]).toMatchObject({ id: "plain" });
      expect(spy.mock.lastCall?.[3]).toMatchObject({ areaFraction: expect.any(Number) });
    });

    it("an explicit ?logo_key= query works too (dashboard candidate preview)", async () => {
      const key = await seedLogo();
      await seedPage("boothlogoquery", 1);
      const res = await GET(ctx(`slug=boothlogoquery&format=png&size=2&logo_key=${encodeURIComponent(key)}`));
      expect(res.status).toBe(200);
    });

    it("a query-supplied logo_key outside oneshot-pending/ is ignored (falls through to plain)", async () => {
      await seedPage("boothlogobadkey", 1);
      const res = await GET(ctx("slug=boothlogobadkey&format=png&size=2&logo_key=" + encodeURIComponent("evil/../../secret.png")));
      expect(res.status).toBe(200); // silently degrades to plain, not an error
    });

    it("422s (founder-invariant net) when a saved logo_key's R2 object is missing", async () => {
      await seedPageWithLook("boothlogomissing", 1, { qrLogoKey: `${ONESHOT_LOGO_PREFIX}${crypto.randomUUID()}.png` });
      const res = await GET(ctx("slug=boothlogomissing&format=png&size=2"));
      expect(res.status).toBe(422);
      expect(await res.text()).toMatch(/could not be verified/i);
    });
  });
});
