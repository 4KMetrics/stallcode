import { env, createExecutionContext } from "cloudflare:test";
import { describe, it, expect, beforeEach, vi } from "vitest";

// Mock the Stripe helper so the test doesn't hit the network.
vi.mock("../../src/lib/stripe", () => ({
  createBoothCheckout: vi.fn(async (_env, slug, token) => ({
    id: `cs_test_${slug}`,
    url: `https://checkout.stripe.test/${token}`,
  })),
  stripeClient: vi.fn(() => ({
    checkout: { sessions: { expire: vi.fn(async () => ({})) } },
  })),
}));

import { POST } from "../../src/pages/api/publish";
import { createBoothCheckout } from "../../src/lib/stripe";

function makeCtx(body: unknown) {
  const request = new Request("https://stallco.de/api/publish", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { request, locals: { runtime: { env, ctx: createExecutionContext() } } } as any;
}

describe("POST /api/publish", () => {
  beforeEach(async () => {
    for (const t of ["booth_pages","slug_reservations","slug_tombstones"]) {
      await env.DB.exec(`DELETE FROM ${t}`);
    }
  });

  it("reserves the slug and returns a Stripe checkout url", async () => {
    const ctx = makeCtx({ slug: "jordan", snapshot: { name: "J", tagline: "", avatarUrl: null, links: [] } });
    const res = await POST(ctx);
    const json: any = await res.json();
    expect(res.status).toBe(200);
    expect(json.checkoutUrl).toContain("checkout.stripe.test");
    const resv = await env.DB.prepare("SELECT * FROM slug_reservations WHERE slug=?").bind("jordan").first();
    expect(resv).not.toBeNull();
  });

  it("rejects an invalid slug (400) without reserving", async () => {
    const ctx = makeCtx({ slug: "no spaces!", snapshot: { name: "J", tagline: "", avatarUrl: null, links: [] } });
    const res = await POST(ctx);
    expect(res.status).toBe(400);
  });

  it("rejects an unavailable (tombstoned) slug with 409 and no reservation", async () => {
    await env.DB.prepare("INSERT INTO slug_tombstones (slug,reason,tombstoned_at) VALUES (?,?,?)")
      .bind("jordan", "archived_expired", Date.now()).run();
    const ctx = makeCtx({ slug: "jordan", snapshot: { name: "J", tagline: "", avatarUrl: null, links: [] } });
    const res = await POST(ctx);
    expect(res.status).toBe(409);
    const resv = await env.DB.prepare("SELECT * FROM slug_reservations WHERE slug=?").bind("jordan").first();
    expect(resv).toBeNull();
  });

  it("returns 400 and creates no reservation when body is malformed JSON", async () => {
    const request = new Request("https://stallco.de/api/publish", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{ not valid json !!!",
    });
    const ctx = { request, locals: { runtime: { env, ctx: createExecutionContext() } } } as any;
    const res = await POST(ctx);
    const json: any = await res.json();
    expect(res.status).toBe(400);
    expect(json.error).toBe("invalid request");
    const resv = await env.DB.prepare("SELECT COUNT(*) AS c FROM slug_reservations").first<{ c: number }>();
    expect(resv?.c).toBe(0);
  });

  it("returns 400 and creates no reservation when snapshot is missing/undefined", async () => {
    const ctx = makeCtx({ slug: "alex" }); // no snapshot field
    const res = await POST(ctx);
    const json: any = await res.json();
    expect(res.status).toBe(400);
    expect(json.error).toBe("invalid request");
    const resv = await env.DB.prepare("SELECT * FROM slug_reservations WHERE slug=?").bind("alex").first();
    expect(resv).toBeNull();
  });

  it("rejects an invalid Stripe snapshot before reserving a slug or creating checkout", async () => {
    vi.clearAllMocks();
    const ctx = makeCtx({
      slug: "alex",
      snapshot: {
        name: "J",
        tagline: "",
        avatarUrl: null,
        links: [{ type: "stripe", handle: "https://example.com/test_bad" }],
      },
    });
    const res = await POST(ctx);
    const json: any = await res.json();
    expect(res.status).toBe(400);
    expect(json.error).toBe("Stripe needs a valid https://buy.stripe.com payment link.");
    const resv = await env.DB.prepare(
      "SELECT * FROM slug_reservations WHERE slug=?",
    ).bind("alex").first();
    expect(resv).toBeNull();
    expect(createBoothCheckout).not.toHaveBeenCalled();
  });

  it("rejects a Stripe test-mode snapshot before reserving or creating checkout", async () => {
    vi.clearAllMocks();
    const res = await POST(makeCtx({
      slug: "test-mode-link",
      snapshot: {
        name: "J",
        tagline: "",
        avatarUrl: null,
        links: [{ type: "stripe", handle: "https://buy.stripe.com/test_anything" }],
      },
    }));
    expect(res.status).toBe(400);
    expect((await res.json() as any).error).toBe(
      "That is a Stripe test link — switch your Stripe dashboard out of test mode and copy the live link.",
    );
    expect(await env.DB.prepare(
      "SELECT * FROM slug_reservations WHERE slug=?",
    ).bind("test-mode-link").first()).toBeNull();
    expect(createBoothCheckout).not.toHaveBeenCalled();
  });

  it("accepts one contact card and rejects a second before checkout", async () => {
    const one = await POST(makeCtx({
      slug: "one-card",
      snapshot: {
        name: "J",
        links: [{ type: "contact", name: "  Jordan  ", website: "  https://example.com  " }],
      },
    }));
    expect(one.status).toBe(200);

    vi.clearAllMocks();
    const two = await POST(makeCtx({
      slug: "two-cards",
      snapshot: {
        name: "J",
        links: [
          { type: "contact", name: "Jordan", phone: "4255550123" },
          { type: "contact", name: "Store", email: "hello@example.com" },
        ],
      },
    }));
    expect(two.status).toBe(400);
    expect((await two.json() as any).error).toContain("one contact");
    expect(createBoothCheckout).not.toHaveBeenCalled();
    const resv = await env.DB.prepare(
      "SELECT * FROM slug_reservations WHERE slug='two-cards'",
    ).first();
    expect(resv).toBeNull();
  });

  it("holds the reservation past the Stripe session expiry so a late webhook can't lose the slug", async () => {
    vi.clearAllMocks();
    const before = Date.now();
    const ctx = makeCtx({ slug: "buffered", snapshot: { name: "B", tagline: "", avatarUrl: null, links: [] } });
    const res = await POST(ctx);
    expect(res.status).toBe(200);

    const resv = await env.DB.prepare("SELECT expires_at FROM slug_reservations WHERE slug=?")
      .bind("buffered").first<{ expires_at: number }>();
    // 5th arg to createBoothCheckout is the Stripe session expires_at (unix seconds).
    const sessionExpirySec = (createBoothCheckout as any).mock.calls.at(-1)[4] as number;

    // Session still ~31 min out (not shrunk to make room for the buffer)...
    expect(sessionExpirySec * 1000).toBeGreaterThanOrEqual(before + 31 * 60 * 1000 - 2000);
    // ...and the reservation outlives the session, so a time-based free can't beat a late webhook.
    expect(resv!.expires_at).toBeGreaterThan(sessionExpirySec * 1000);
  });

  it("succeeds when slug has an EXPIRED reservation (replaces it)", async () => {
    // Seed an expired reservation for "jordan"
    const past = Date.now() - 1000;
    await env.DB.prepare(
      "INSERT INTO slug_reservations (slug,handoff_token,stripe_session_id,expires_at,created_at) VALUES (?,?,?,?,?)"
    ).bind("jordan", "tok-old", "cs_old", past, past - 86400000).run();

    // Publish should succeed despite the expired row existing
    const ctx = makeCtx({ slug: "jordan", snapshot: { name: "J", tagline: "", avatarUrl: null, links: [] } });
    const res = await POST(ctx);
    const json: any = await res.json();
    expect(res.status).toBe(200);
    expect(json.checkoutUrl).toContain("checkout.stripe.test");

    // The old expired reservation row should be gone
    const oldResv = await env.DB.prepare("SELECT * FROM slug_reservations WHERE handoff_token=?").bind("tok-old").first();
    expect(oldResv).toBeNull();
    // A new live reservation should exist
    const newResv = await env.DB.prepare("SELECT * FROM slug_reservations WHERE slug=?").bind("jordan").first();
    expect(newResv).not.toBeNull();
  });
});

// FOUNDER INVARIANT (plan-feat-look-step.md Task 5): "Your look" rides the
// publish payload as snapshot.qrStyle/qrDark/qrLight/qrLogoKey — /api/publish must
// refuse an unscannable look BEFORE a slug is held, a Stripe session minted, or
// anything is written to KV. Mirrors /api/oneshot/checkout.ts's own gate (lib/
// qr-look.ts).
describe("POST /api/publish — QR look gate (founder invariant)", () => {
  beforeEach(async () => {
    for (const t of ["booth_pages", "slug_reservations", "slug_tombstones"]) {
      await env.DB.exec(`DELETE FROM ${t}`);
    }
    vi.clearAllMocks();
  });

  async function noStateWritten(slug: string) {
    expect((await env.DB.prepare("SELECT * FROM slug_reservations WHERE slug=?").bind(slug).first())).toBeNull();
    expect(createBoothCheckout).not.toHaveBeenCalled();
  }

  it("refuses an unscannable custom color pair (contrast) before minting a session", async () => {
    const ctx = makeCtx({
      slug: "lookbadcolors",
      snapshot: { name: "J", tagline: "", avatarUrl: null, links: [], qrDark: "#888888", qrLight: "#999999" },
    });
    const res = await POST(ctx);
    const json: any = await res.json();
    expect(res.status).toBe(400);
    expect(json.error).toMatch(/contrast/i);
    await noStateWritten("lookbadcolors");
  });

  it("refuses inverted polarity (light ink on dark background)", async () => {
    const ctx = makeCtx({
      slug: "lookinverted",
      snapshot: { name: "J", tagline: "", avatarUrl: null, links: [], qrDark: "#ffffff", qrLight: "#000000" },
    });
    const res = await POST(ctx);
    expect(res.status).toBe(400);
    await noStateWritten("lookinverted");
  });

  it("refuses a malformed logo_key (wrong shape/namespace) — never touches R2", async () => {
    const ctx = makeCtx({
      slug: "lookbadlogo",
      snapshot: { name: "J", tagline: "", avatarUrl: null, links: [], qrLogoKey: "evil/../../secret.png" },
    });
    const res = await POST(ctx);
    const json: any = await res.json();
    expect(res.status).toBe(400);
    expect(json.error).toBe("invalid logo");
    await noStateWritten("lookbadlogo");
  });

  it("refuses a logo_key whose R2 upload has expired/vanished", async () => {
    const ctx = makeCtx({
      slug: "lookmissinglogo",
      snapshot: { name: "J", tagline: "", avatarUrl: null, links: [], qrLogoKey: `oneshot-pending/${crypto.randomUUID()}.png` },
    });
    const res = await POST(ctx);
    const json: any = await res.json();
    expect(res.status).toBe(400);
    expect(json.error).toMatch(/expired/i);
    await noStateWritten("lookmissinglogo");
  });

  it("accepts a valid custom pair and carries the VALIDATED look through the KV handoff", async () => {
    const ctx = makeCtx({
      slug: "lookgoodcolors",
      snapshot: { name: "J", tagline: "", avatarUrl: null, links: [], qrDark: "#1a2b4a", qrLight: "#faf6ed" },
    });
    const res = await POST(ctx);
    expect(res.status).toBe(200);
    const resv = await env.DB.prepare("SELECT handoff_token FROM slug_reservations WHERE slug=?").bind("lookgoodcolors").first<{ handoff_token: string }>();
    const blob = await env.KV.get(`handoff:${resv!.handoff_token}`);
    const parsed = JSON.parse(blob!);
    expect(parsed.qrDark).toBe("#1a2b4a");
    expect(parsed.qrLight).toBe("#faf6ed");
  });

  it("publishes fine with no look fields at all (plain default, unaffected)", async () => {
    const ctx = makeCtx({ slug: "looknone", snapshot: { name: "J", tagline: "", avatarUrl: null, links: [] } });
    const res = await POST(ctx);
    expect(res.status).toBe(200);
  });
});
