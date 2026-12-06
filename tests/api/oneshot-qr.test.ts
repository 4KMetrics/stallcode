import { env } from "cloudflare:test";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { encode as encodePng } from "fast-png";
import { GET } from "../../src/pages/api/oneshot/qr";
import * as qrPng from "../../src/lib/qr-png";
import * as printQa from "../../src/lib/print-qa";
import { ONESHOT_LOGO_PREFIX } from "../../src/lib/qr-logo";
import { canonicalCacheKey } from "../../src/lib/edge-cache";
import { hashToken } from "../../src/lib/auth";

function ctx(query: string, ip?: string) {
  const url = new URL(`https://stallco.de/api/oneshot/qr?${query}`);
  const request = new Request(url, ip ? { headers: { "CF-Connecting-IP": ip } } : undefined);
  return { url, request, locals: { runtime: { env } } } as any;
}

async function seedPurchase(sessionId: string, refunded: number, styleId: string | null = null) {
  await env.DB.prepare(
    "INSERT INTO one_shot_purchases (id,stripe_session_id,payment_intent,email,url,sku,refunded,style_id,created_at) VALUES (?,?,?,?,?,?,?,?,?)"
  ).bind(crypto.randomUUID(), sessionId, "pi_" + sessionId, "b@x.co", "https://acme.example/menu", "one_shot", refunded, styleId, Date.now()).run();
}

// url defaults to a fixed value (mirrors seedPurchase), but a distinct url per test
// matters here: oneshotDecodeOk's memo is keyed on (target, colors) and persists for
// the isolate's lifetime (i.e. across `it`s in this file), so tests that need a FRESH,
// un-memoized decode verdict must use a url no earlier test already decode-verified
// with the same color pair.
async function seedPurchaseWithColors(
  sessionId: string, dark: string, light: string, styleId: string | null = null, url = "https://acme.example/menu"
) {
  await env.DB.prepare(
    "INSERT INTO one_shot_purchases (id,stripe_session_id,payment_intent,email,url,sku,refunded,style_id,dark_hex,light_hex,created_at) VALUES (?,?,?,?,?,?,0,?,?,?,?)"
  ).bind(crypto.randomUUID(), sessionId, "pi_" + sessionId, "b@x.co", url, "one_shot", styleId, dark, light, Date.now()).run();
}

describe("GET /api/oneshot/qr — the session_id is the bearer credential", () => {
  beforeEach(async () => { await env.DB.exec("DELETE FROM one_shot_purchases"); vi.restoreAllMocks(); });

  it("serves a PNG download for a paid, non-refunded session", async () => {
    await seedPurchase("cs_paid", 0);
    const res = await GET(ctx("session_id=cs_paid&format=png&size=4"));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(res.headers.get("content-disposition")).toContain("attachment");
  });

  it("serves SVG and PDF (the print-ready formats) for a paid session", async () => {
    await seedPurchase("cs_paid", 0);
    expect((await GET(ctx("session_id=cs_paid&format=svg"))).status).toBe(200);
    expect((await GET(ctx("session_id=cs_paid&format=pdf&size=4"))).status).toBe(200);
  });

  // validated against the registry so a bogus id can never emit an unverified code.
  it("renders the purchased style for a custom session", async () => {
    await seedPurchase("cs_custom", 0, "midnight");
    const spy = vi.spyOn(qrPng, "renderQrPng");
    const res = await GET(ctx("session_id=cs_custom&format=png&size=4"));
    expect(res.status).toBe(200);
    // Third arg is the resolved style object — proves the purchased style, not plain.
    expect(spy.mock.lastCall?.[2]).toMatchObject({ id: "midnight" });
  });

  // Preview mode carries &style= so the /oneshot picker can show the styled QR before
  // paying. PNG-only (print formats paywalled), validated against the registry.
  it("previews a styled PNG for a raw url with &style=", async () => {
    const spy = vi.spyOn(qrPng, "renderQrPng");
    const res = await GET(ctx("url=" + encodeURIComponent("https://acme.example/menu") + "&format=png&style=forest"));
    expect(res.status).toBe(200);
    expect(spy.mock.lastCall?.[2]).toMatchObject({ id: "forest" });
  });

  it("404s a session_id with no purchase row (unpaid / foreign)", async () => {
    const res = await GET(ctx("session_id=cs_nope&format=png"));
    expect(res.status).toBe(404);
  });

  it("403s a refunded session", async () => {
    await seedPurchase("cs_refunded", 1);
    const res = await GET(ctx("session_id=cs_refunded&format=png"));
    expect(res.status).toBe(403);
  });

  it("404s a purchase whose destination was erased, instead of rendering an empty QR", async () => {
    await seedPurchase("cs_erased", 0);
    await env.DB.prepare("UPDATE one_shot_purchases SET email='', url='' WHERE stripe_session_id='cs_erased'").run();
    const res = await GET(ctx("session_id=cs_erased&format=png"));
    expect(res.status).toBe(404);
  });

  it("rejects an out-of-range print size (400)", async () => {
    await seedPurchase("cs_paid", 0);
    expect((await GET(ctx("session_id=cs_paid&format=png&size=99"))).status).toBe(400);
  });

  // Preview mode: the buyer's own url, before purchase, for the inline <img> on
  // /oneshot and /oneshot/done. PNG only — the print-ready SVG/PDF stay paywalled.
  it("previews a PNG for a raw https url without a session", async () => {
    const res = await GET(ctx("url=" + encodeURIComponent("https://acme.example/menu") + "&format=png"));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
    // Inline preview, not a download.
    expect(res.headers.get("content-disposition")).toBeNull();
  });

  it.each(["javascript:alert(1)", "data:text/html,x", "ftp://acme.example/x"])(
    "rejects an unsafe preview url (400): %s",
    async (bad) => {
      const res = await GET(ctx("url=" + encodeURIComponent(bad) + "&format=png"));
      expect(res.status).toBe(400);
    }
  );

  it("400s an SVG/PDF preview with no session (print formats are paywalled)", async () => {
    const res = await GET(ctx("url=" + encodeURIComponent("https://acme.example/menu") + "&format=svg"));
    expect(res.status).toBe(400);
  });

  it("400s when neither session_id nor url is supplied", async () => {
    expect((await GET(ctx("format=png"))).status).toBe(400);
  });

  // Incident fix/qr-edge-cache: only the UNGATED preview (the inline <img>, high
  // volume, no gating to bypass) rides the edge cache. The paid, session-gated
  // download is deliberately NOT cached so the refund check runs every request.
  it("serves the second identical preview from the edge cache — render runs once", async () => {
    const spy = vi.spyOn(qrPng, "renderQrPng");
    const q = "url=" + encodeURIComponent("https://acme.example/previewcache") + "&format=png";
    expect((await GET(ctx(q))).status).toBe(200);
    expect((await GET(ctx(q))).status).toBe(200);
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("does NOT cache the paid download — a refund still 403s the same session", async () => {
    await seedPurchase("cs_refund_after", 0);
    const q = "session_id=cs_refund_after&format=png&size=4";
    expect((await GET(ctx(q))).status).toBe(200);
    await env.DB.prepare("UPDATE one_shot_purchases SET refunded=1 WHERE stripe_session_id=?")
      .bind("cs_refund_after").run();
    // If the paid 200 had been cached by URL, this would still serve 200. It must 403.
    expect((await GET(ctx(q))).status).toBe(403);
  });
});

describe("GET /api/oneshot/qr — every unpaid preview is capped", () => {
  beforeEach(async () => { await env.DB.exec("DELETE FROM one_shot_purchases"); vi.restoreAllMocks(); });
  afterEach(() => vi.restoreAllMocks());

  it("clamps an unpaid plain preview to 2in even when size=12 is requested", async () => {
    const spy = vi.spyOn(qrPng, "renderQrPng");
    const q = "url=" + encodeURIComponent("https://acme.example/plainclamp") + "&format=png&size=12";
    const res = await GET(ctx(q));
    expect(res.status).toBe(200);
    expect(spy.mock.lastCall?.[1]).toBe(2);
    const { decode } = await import("fast-png");
    const png = decode(new Uint8Array(await res.arrayBuffer()));
    expect(png.width).toBeLessThan(900);
  });

  it("does not reuse a legacy cache entry created before the plain-preview cap", async () => {
    const q = "url=" + encodeURIComponent("https://acme.example/plainlegacycache") + "&format=png&size=12";
    const legacyUrl = new URL(`https://stallco.de/api/oneshot/qr?${q}`);
    const legacyKey = canonicalCacheKey(
      legacyUrl,
      ["session_id", "url", "format", "size", "label", "download", "style", "dark", "light", "logo_key"],
    );
    await (caches as any).default.put(legacyKey, new Response(new Uint8Array([1]), {
      headers: { "content-type": "image/png", "cache-control": "public, max-age=86400" },
    }));
    const spy = vi.spyOn(qrPng, "renderQrPng");

    const res = await GET(ctx(q));

    expect(spy).toHaveBeenCalledOnce();
    expect(spy.mock.lastCall?.[1]).toBe(2);
    const { decode } = await import("fast-png");
    expect(decode(new Uint8Array(await res.arrayBuffer())).width).toBeLessThan(900);
  });

  it("preserves an unpaid plain preview requested below the cap", async () => {
    const spy = vi.spyOn(qrPng, "renderQrPng").mockResolvedValue(new Uint8Array([1]));
    const q = "url=" + encodeURIComponent("https://acme.example/plainoneinch") + "&format=png&size=1";
    expect((await GET(ctx(q))).status).toBe(200);
    expect(spy.mock.lastCall?.[1]).toBe(1);
  });

  it("preserves a paid 12in download", async () => {
    await seedPurchase("cs_paid_12in", 0);
    const spy = vi.spyOn(qrPng, "renderQrPng").mockResolvedValue(new Uint8Array([1]));
    const res = await GET(ctx("session_id=cs_paid_12in&format=png&size=12"));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-disposition")).toContain("attachment");
    expect(spy.mock.lastCall?.[1]).toBe(12);
  });
});

describe("GET /api/oneshot/qr — preview rate limit", () => {
  it("allows request 300 and throttles request 301 for one IP", async () => {
    const ip = "203.0.113.168";
    const key = `oneshot_qr_rl:${await hashToken(ip)}`;
    await env.DB.prepare("INSERT OR REPLACE INTO rate_limits (key,count,expires_at) VALUES (?,?,?)")
      .bind(key, 299, Date.now() + 3_600_000).run();

    const first = await GET(ctx("url=https%3A%2F%2Fexample.com%2Fpreview-300&format=png", ip));
    const second = await GET(ctx("url=https%3A%2F%2Fexample.com%2Fpreview-301&format=png", ip));

    expect(first.status).toBe(200);
    expect(second.status).toBe(429);
    expect(await second.text()).toBe("too many QR requests — try again soon");
    await env.DB.prepare("DELETE FROM rate_limits WHERE key=?").bind(key).run();
  });
});

describe("GET /api/oneshot/qr — styled preview clamp (review)", () => {
  it("clamps an unpaid styled preview to 2in even when size=12 is requested", async () => {
    const res = await GET(ctx("url=https%3A%2F%2Fexample.org&format=png&size=12&style=berry"));
    expect(res.status).toBe(200);
    const { decode } = await import("fast-png");
    const png = decode(new Uint8Array(await res.arrayBuffer()));
    expect(png.width).toBeLessThan(900);
  });
});

// "My colors" (Task 4 UI): arbitrary #rrggbb dark/light query params on the
// PREVIEW path only. The paid session_id (download) path is Task 3's storage —
// for now it must ignore dark/light entirely, never let a query param override
// a paid buyer's stored look.
describe("GET /api/oneshot/qr — arbitrary custom colors (preview only)", () => {
  beforeEach(() => vi.restoreAllMocks());

  it("renders a valid custom color pair (style=custom, explicit)", async () => {
    const spy = vi.spyOn(qrPng, "renderQrPng");
    const q = "url=" + encodeURIComponent("https://acme.example/colors") +
      "&format=png&style=custom&dark=%231a2b4a&light=%23faf6ed";
    const res = await GET(ctx(q));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(spy.mock.lastCall?.[2]).toMatchObject({ id: "custom", dark: [26, 43, 74], light: [250, 246, 237] });
  });

  it("renders a valid custom color pair with no &style= at all (absent-with-dark/light)", async () => {
    const q = "url=" + encodeURIComponent("https://acme.example/colors2") +
      "&format=png&dark=%23000000&light=%23ffffff";
    const res = await GET(ctx(q));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
  });

  it("400s with an honest message when contrast is below the 4.5 floor", async () => {
    const q = "url=" + encodeURIComponent("https://acme.example/lowcontrast") +
      "&format=png&style=custom&dark=%23888888&light=%23999999";
    const res = await GET(ctx(q));
    expect(res.status).toBe(400);
    expect(await res.text()).toMatch(/contrast/i);
  });

  it("400s on inverted polarity (light ink on dark background)", async () => {
    const q = "url=" + encodeURIComponent("https://acme.example/inverted") +
      "&format=png&style=custom&dark=%23ffffff&light=%23000000";
    expect((await GET(ctx(q))).status).toBe(400);
  });

  it("400s on malformed hex", async () => {
    const q = "url=" + encodeURIComponent("https://acme.example/badhex") +
      "&format=png&style=custom&dark=nothex&light=%23faf6ed";
    expect((await GET(ctx(q))).status).toBe(400);
  });

  it("400s style=custom with a missing color param", async () => {
    const q = "url=" + encodeURIComponent("https://acme.example/missing") +
      "&format=png&style=custom&dark=%23000000";
    expect((await GET(ctx(q))).status).toBe(400);
  });

  it("clamps a custom-color preview to 2in same as any styled preview", async () => {
    const q = "url=" + encodeURIComponent("https://acme.example/customclamp") +
      "&format=png&size=12&style=custom&dark=%23000000&light=%23ffffff";
    const res = await GET(ctx(q));
    expect(res.status).toBe(200);
    const { decode } = await import("fast-png");
    const png = decode(new Uint8Array(await res.arrayBuffer()));
    expect(png.width).toBeLessThan(900);
  });

  it("the paid session_id (download) path ignores dark/light query params entirely", async () => {
    await env.DB.prepare(
      "INSERT INTO one_shot_purchases (id,stripe_session_id,payment_intent,email,url,sku,refunded,style_id,created_at) VALUES (?,?,?,?,?,?,?,?,?)"
    ).bind(crypto.randomUUID(), "cs_ignoreparams", "pi_ignoreparams", "b@x.co", "https://acme.example/paid", "one_shot", 0, null, Date.now()).run();
    const spy = vi.spyOn(qrPng, "renderQrPng");
    const q = "session_id=cs_ignoreparams&format=png&size=4&style=custom&dark=%23ff0000&light=%2300ff00";
    const res = await GET(ctx(q));
    expect(res.status).toBe(200);
    // Third arg is undefined for the free/plain path — proves the custom colors never rode through.
    expect(spy.mock.lastCall?.[2]).toBeUndefined();
  });

  it("two different custom color pairs for the same url are NOT cache-collapsed (cache key includes dark/light)", async () => {
    const spy = vi.spyOn(qrPng, "renderQrPng");
    const base = "url=" + encodeURIComponent("https://acme.example/colorcache") + "&format=png&style=custom";
    expect((await GET(ctx(base + "&dark=%23000000&light=%23ffffff"))).status).toBe(200);
    expect((await GET(ctx(base + "&dark=%231a2b4a&light=%23faf6ed"))).status).toBe(200);
    expect(spy).toHaveBeenCalledTimes(2); // distinct cache entries, not a collapsed hit
  });
});

// LOOK PERSISTENCE (Task 3): the paid download renders a PERSISTED custom pair from
// the row — nothing about it ever comes from the query string.
describe("GET /api/oneshot/qr — paid download renders the STORED custom pair (Task 3)", () => {
  beforeEach(async () => { await env.DB.exec("DELETE FROM one_shot_purchases"); vi.restoreAllMocks(); });

  it("renders the stored dark/light pair via customStyle for a paid session", async () => {
    await seedPurchaseWithColors("cs_storedcolors", "#1a2b4a", "#faf6ed");
    const spy = vi.spyOn(qrPng, "renderQrPng");
    const res = await GET(ctx("session_id=cs_storedcolors&format=png&size=4"));
    expect(res.status).toBe(200);
    // Third arg is the resolved style object — proves the STORED pair, not a query param.
    expect(spy.mock.lastCall?.[2]).toMatchObject({ id: "custom", dark: [26, 43, 74], light: [250, 246, 237] });
  });

  it("a stored custom pair wins over a stored style_id (defense-in-depth precedence)", async () => {
    // Shouldn't happen in practice (checkout sets one or the other), but the row is
    // the trust boundary — precedence must be deterministic if both are somehow present.
    await seedPurchaseWithColors("cs_bothset", "#1a2b4a", "#faf6ed", "midnight");
    const spy = vi.spyOn(qrPng, "renderQrPng");
    const res = await GET(ctx("session_id=cs_bothset&format=png&size=4"));
    expect(res.status).toBe(200);
    expect(spy.mock.lastCall?.[2]).toMatchObject({ id: "custom" });
  });

  it("flows the stored pair through SVG and PDF too", async () => {
    await seedPurchaseWithColors("cs_storedsvgpdf", "#000000", "#ffffff");
    expect((await GET(ctx("session_id=cs_storedsvgpdf&format=svg"))).status).toBe(200);
    expect((await GET(ctx("session_id=cs_storedsvgpdf&format=pdf&size=4"))).status).toBe(200);
  });

  // Founder invariant net: fulfillment already re-validates before storing (webhook,
  // Task 3), so this is unreachable in practice — but the delivery re-verify must
  // refuse honestly (422) rather than ship an unscannable code, never a 500 crash.
  it("422s with an honest message when the stored look fails the decode gate at delivery", async () => {
    // A url this describe block hasn't used before with this color pair — guarantees
    // oneshotDecodeOk's memo has no pre-existing (true) verdict to short-circuit on.
    await seedPurchaseWithColors("cs_decodefail", "#1a2b4a", "#faf6ed", null, "https://acme.example/decodefailnet");
    vi.spyOn(printQa, "decodeMatchesStyle").mockReturnValue(false);
    const res = await GET(ctx("session_id=cs_decodefail&format=png&size=4"));
    expect(res.status).toBe(422);
    expect(await res.text()).toMatch(/could not be verified|scannable/i);
  });
});

// "My logo" (Task 4 UI): precedence logo > custom pair > style_id > plain, on both
// the preview (?logo_key=, freshly handed back by /api/oneshot/logo) and the paid
// download (row.logo_key, persisted forever per Task 3).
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
async function seedPurchaseWithLogo(sessionId: string, logoKey: string | null, url = "https://acme.example/logo") {
  await env.DB.prepare(
    "INSERT INTO one_shot_purchases (id,stripe_session_id,payment_intent,email,url,sku,refunded,logo_key,created_at) VALUES (?,?,?,?,?,?,0,?,?)"
  ).bind(crypto.randomUUID(), sessionId, "pi_" + sessionId, "b@x.co", url, "one_shot", logoKey, Date.now()).run();
}

describe("GET /api/oneshot/qr — logo precedence (Task 4)", () => {
  beforeEach(async () => { await env.DB.exec("DELETE FROM one_shot_purchases"); vi.restoreAllMocks(); });

  it("previews a logo-embedded PNG for a raw url with &logo_key=", async () => {
    const key = await seedLogo();
    const spy = vi.spyOn(qrPng, "renderQrPng");
    const q = "url=" + encodeURIComponent("https://acme.example/logopreview") + "&format=png&logo_key=" + encodeURIComponent(key);
    const res = await GET(ctx(q));
    expect(res.status).toBe(200);
    // Style arg (3rd) is undefined (plain) — logo overlay is the 4th arg.
    expect(spy.mock.lastCall?.[2]).toBeUndefined();
    expect(spy.mock.lastCall?.[3]).toMatchObject({ areaFraction: expect.any(Number) });
  });

  it("clamps an unpaid logo preview to 2in even at size=12 (never the paid deliverable)", async () => {
    const key = await seedLogo();
    const q = "url=" + encodeURIComponent("https://acme.example/logoclamp") + "&format=png&size=12&logo_key=" + encodeURIComponent(key);
    const res = await GET(ctx(q));
    expect(res.status).toBe(200);
    const { decode } = await import("fast-png");
    const png = decode(new Uint8Array(await res.arrayBuffer()));
    expect(png.width).toBeLessThan(900);
  });

  it("renders the stored logo for a paid download, discarding any stored color pair (precedence)", async () => {
    const key = await seedLogo();
    await env.DB.prepare(
      "INSERT INTO one_shot_purchases (id,stripe_session_id,payment_intent,email,url,sku,refunded,dark_hex,light_hex,logo_key,created_at) VALUES (?,?,?,?,?,?,0,?,?,?,?)"
    ).bind(crypto.randomUUID(), "cs_logoboth", "pi_logoboth", "b@x.co", "https://acme.example/logoboth", "one_shot", "#1a2b4a", "#faf6ed", key, Date.now()).run();
    const spy = vi.spyOn(qrPng, "renderQrPng");
    const res = await GET(ctx("session_id=cs_logoboth&format=png&size=4"));
    expect(res.status).toBe(200);
    expect(spy.mock.lastCall?.[2]).toBeUndefined(); // plain, not the stored custom pair
    expect(spy.mock.lastCall?.[3]).toBeDefined(); // logo overlay present
  });

  it("flows the stored logo through SVG too", async () => {
    const key = await seedLogo();
    await seedPurchaseWithLogo("cs_logosvg", key, "https://acme.example/logosvg");
    const res = await GET(ctx("session_id=cs_logosvg&format=svg"));
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("<image");
  });

  it("renders the stored logo in the paid PDF", async () => {
    const key = await seedLogo();
    await seedPurchaseWithLogo("cs_logopdf", key, "https://acme.example/logopdf");
    const res = await GET(ctx("session_id=cs_logopdf&format=pdf&size=4"));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/pdf");
    const pdf = new TextDecoder("latin1").decode(new Uint8Array(await res.arrayBuffer()));
    expect(pdf).toContain("/Subtype /Image");
    expect(pdf).toContain("/Im1 Do");
  });

  // Founder invariant net: should be unreachable (checkout already verified the key
  // exists before minting the session), but a paid row pointing at a since-vanished
  // R2 object must refuse honestly rather than silently ship a plain code instead.
  it("422s when a stored logo_key's R2 object is missing at delivery", async () => {
    await seedPurchaseWithLogo("cs_logogone", `${ONESHOT_LOGO_PREFIX}${crypto.randomUUID()}.png`);
    const res = await GET(ctx("session_id=cs_logogone&format=png&size=4"));
    expect(res.status).toBe(422);
    expect(await res.text()).toMatch(/could not be verified/i);
  });

  it("ignores an invalid/expired ?logo_key= on preview (falls back to plain, no crash)", async () => {
    const q = "url=" + encodeURIComponent("https://acme.example/badlogokey") + "&format=png&logo_key=not-a-real-key";
    const res = await GET(ctx(q));
    expect(res.status).toBe(200);
  });
});
