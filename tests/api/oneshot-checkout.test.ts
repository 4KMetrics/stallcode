import { env, createExecutionContext } from "cloudflare:test";
import { describe, it, expect, beforeEach, vi } from "vitest";
import { encode as encodePng } from "fast-png";
import { ONESHOT_LOGO_PREFIX } from "../../src/lib/qr-logo";

// Mock our stripe lib so no real Stripe call happens and we can assert whether the
// money path was even reached (bad urls must be rejected BEFORE minting a session).
const createOneShot = vi.fn(async (..._a: unknown[]) => ({ id: "cs_os_1", url: "https://checkout.stripe.test/os" }));
vi.mock("../../src/lib/stripe", () => ({
  createOneShotCheckout: (...a: unknown[]) => createOneShot(...a),
}));

import { POST } from "../../src/pages/api/oneshot/checkout";

function ctx(body: unknown, ip = "198.51.100.9") {
  const request = new Request("https://stallco.de/api/oneshot/checkout", {
    method: "POST",
    headers: { "content-type": "application/json", "CF-Connecting-IP": ip },
    body: JSON.stringify(body),
  });
  return { request, locals: { cfContext: createExecutionContext() } } as any;
}

describe("POST /api/oneshot/checkout", () => {
  beforeEach(() => createOneShot.mockClear());

  it("returns a checkout url for a valid https target", async () => {
    const res = await POST(ctx({ url: "https://acme.example/menu" }));
    expect(res.status).toBe(200);
    expect((await res.json() as any).checkoutUrl).toContain("checkout.stripe.test");
    expect(createOneShot).toHaveBeenCalledOnce();
  });

  it("passes the chosen style through to checkout creation", async () => {
    const res = await POST(ctx({ url: "https://acme.example/menu", style: "midnight" }));
    expect(res.status).toBe(200);
    // createOneShotCheckout(env, url, styleId) — style is the 3rd arg.
    expect(createOneShot).toHaveBeenCalledWith(expect.anything(), "https://acme.example/menu", "midnight");
  });

  it.each([
    ["javascript:", "javascript:alert(1)"],
    ["data:", "data:text/html,hi"],
    ["ftp:", "ftp://acme.example/x"],
    ["empty", ""],
    ["oversize", "https://acme.example/" + "a".repeat(3000)],
  ])("rejects %s with 400 and never touches Stripe", async (_label, url) => {
    const res = await POST(ctx({ url }, "203.0.113.44"));
    expect(res.status).toBe(400);
    expect(createOneShot).not.toHaveBeenCalled();
  });

  it("rate-limits one IP to 10/hour then 429s the 11th", async () => {
    const ip = "203.0.113.77"; // fresh counter
    for (let i = 0; i < 10; i++) {
      expect((await POST(ctx({ url: "https://acme.example/x" }, ip))).status).toBe(200);
    }
    const blocked = await POST(ctx({ url: "https://acme.example/x" }, ip));
    expect(blocked.status).toBe(429);
    expect(((await blocked.json()) as any).error).toMatch(/too many/i);
  });

  it("502s (not a client network error) when Stripe checkout creation throws", async () => {
    createOneShot.mockRejectedValueOnce(new Error("stripe down"));
    const res = await POST(ctx({ url: "https://acme.example/menu" }, "203.0.113.5"));
    expect(res.status).toBe(502);
    expect(((await res.json()) as any).error).toMatch(/try again/i);
  });
});

// Founder invariant: never mint a session for a look delivery can't honor — the
// decode/print-density gates apply to every style/url combo unconditionally, not
// just a paid tier (pricing collapse, 2026-07-19: every look ships at $2.99).
describe("POST /api/oneshot/checkout — scannability gates apply to every style", () => {
  beforeEach(() => createOneShot.mockClear());

  it("400s a dots style whose URL is too dense to print at 4in", async () => {
    const long = "https://example.org/" + "x".repeat(320);
    const res = await POST(ctx({ url: long, style: "berry" }));
    expect(res.status).toBe(400);
    expect(createOneShot).not.toHaveBeenCalled();
  });

  // The old $3.99 tier gate 400'd a free/bogus style outright (it would have charged
  // the premium for a plain result). That's gone — every style is the same $2.99, so
  // a free style or an unrecognized id (registry falls back to plain) must succeed.
  it("no longer rejects a free style or a bogus style id (no more premium-tier gate)", async () => {
    const free = await POST(ctx({ url: "https://example.org", style: "plain" }, "203.0.113.201"));
    expect(free.status).toBe(200);
    const bogus = await POST(ctx({ url: "https://example.org", style: "not-a-style" }, "203.0.113.202"));
    expect(bogus.status).toBe(200);
  });
});

// "My colors" (Task 4 UI): arbitrary dark/light hex in the POST body. Founder
// invariant — an unscannable pair must never mint a Stripe session.
describe("POST /api/oneshot/checkout — arbitrary custom colors", () => {
  beforeEach(() => createOneShot.mockClear());

  it("mints a session for a valid custom pair and forwards it to checkout metadata", async () => {
    const res = await POST(ctx({ url: "https://acme.example/colors", style: "custom", dark: "#1a2b4a", light: "#faf6ed" }, "203.0.113.211"));
    expect(res.status).toBe(200);
    expect(createOneShot).toHaveBeenCalledWith(
      expect.anything(),
      "https://acme.example/colors",
      "custom",
      { dark: "#1a2b4a", light: "#faf6ed" }
    );
  });

  it("mints a session with no &style at all when dark/light are both present (absent-with-dark/light)", async () => {
    const res = await POST(ctx({ url: "https://acme.example/colors2", dark: "#000000", light: "#ffffff" }, "203.0.113.212"));
    expect(res.status).toBe(200);
    expect(createOneShot).toHaveBeenCalledWith(
      expect.anything(),
      "https://acme.example/colors2",
      "plain",
      { dark: "#000000", light: "#ffffff" }
    );
  });

  it("400s BEFORE Stripe on low contrast", async () => {
    const res = await POST(ctx({ url: "https://acme.example/x", style: "custom", dark: "#888888", light: "#999999" }, "203.0.113.213"));
    expect(res.status).toBe(400);
    expect(createOneShot).not.toHaveBeenCalled();
  });

  it("400s BEFORE Stripe on inverted polarity", async () => {
    const res = await POST(ctx({ url: "https://acme.example/x", style: "custom", dark: "#ffffff", light: "#000000" }, "203.0.113.214"));
    expect(res.status).toBe(400);
    expect(createOneShot).not.toHaveBeenCalled();
  });

  it("400s BEFORE Stripe on malformed hex", async () => {
    const res = await POST(ctx({ url: "https://acme.example/x", style: "custom", dark: "nope", light: "#faf6ed" }, "203.0.113.215"));
    expect(res.status).toBe(400);
    expect(createOneShot).not.toHaveBeenCalled();
  });

  it("400s BEFORE Stripe when style=custom but a color is missing", async () => {
    const res = await POST(ctx({ url: "https://acme.example/x", style: "custom", dark: "#000000" }, "203.0.113.216"));
    expect(res.status).toBe(400);
    expect(createOneShot).not.toHaveBeenCalled();
  });
});

// "My logo" (Task 4 UI): the founder invariant applies to a logo purchase exactly
// like a color/style purchase — checkout verifies the key exists in R2, re-validates
// the PNG, and decode-gates the logo-composited raster BEFORE Stripe.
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

describe("POST /api/oneshot/checkout — logo_key verification (founder invariant)", () => {
  beforeEach(() => createOneShot.mockClear());

  it("mints a session for a valid logo_key and forwards it to checkout metadata", async () => {
    const key = await seedLogo();
    const res = await POST(ctx({ url: "https://acme.example/logo", logo_key: key }, "203.0.113.220"));
    expect(res.status).toBe(200);
    expect(createOneShot).toHaveBeenCalledWith(expect.anything(), "https://acme.example/logo", "plain", undefined, key);
  });

  it("400s and never touches Stripe when the logo_key doesn't match the expected shape", async () => {
    const res = await POST(ctx({ url: "https://acme.example/x", logo_key: "../../secrets" }, "203.0.113.221"));
    expect(res.status).toBe(400);
    expect(createOneShot).not.toHaveBeenCalled();
  });

  it("400s and never touches Stripe when the logo_key doesn't exist in R2 (expired/foreign)", async () => {
    const fakeKey = `${ONESHOT_LOGO_PREFIX}${crypto.randomUUID()}.png`; // never uploaded
    const res = await POST(ctx({ url: "https://acme.example/x", logo_key: fakeKey }, "203.0.113.222"));
    expect(res.status).toBe(400);
    expect(createOneShot).not.toHaveBeenCalled();
  });

  it("400s and never touches Stripe when the stored object isn't actually a valid PNG", async () => {
    const key = await seedLogo(new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]));
    const res = await POST(ctx({ url: "https://acme.example/x", logo_key: key }, "203.0.113.223"));
    expect(res.status).toBe(400);
    expect(createOneShot).not.toHaveBeenCalled();
  });

  it("logo precedence discards a simultaneously-present custom color pair", async () => {
    const key = await seedLogo();
    const res = await POST(ctx(
      { url: "https://acme.example/both", style: "custom", dark: "#1a2b4a", light: "#faf6ed", logo_key: key },
      "203.0.113.224"
    ));
    expect(res.status).toBe(200);
    // 3rd arg "plain" + no colors object — proves the logo won, not the color pair.
    expect(createOneShot).toHaveBeenCalledWith(expect.anything(), "https://acme.example/both", "plain", undefined, key);
  });
});
