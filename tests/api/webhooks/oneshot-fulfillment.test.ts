import { env } from "cloudflare:test";
import { describe, it, expect, beforeEach, vi } from "vitest";

// constructEventAsync returns the parsed body so we can post synthetic events.
vi.mock("../../../src/lib/stripe", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../src/lib/stripe")>()),
  stripeClient: vi.fn(() => ({
    webhooks: { constructEventAsync: async (body: string) => JSON.parse(body) },
    refunds: { create: vi.fn(async () => ({})) },
  })),
}));

// No real email network calls; both senders the webhook imports must be mocked.
vi.mock("../../../src/lib/email", () => ({
  sendClaimEmail: vi.fn(async () => {}),
  sendOneShotEmail: vi.fn(async () => {}),
}));

// LOOK PERSISTENCE (Task 3): assert the invalid-color telemetry event without a real
// Grafana push (emit() is a silent no-op when unconfigured anyway, but this makes the
// assertion possible).
vi.mock("../../../src/lib/telemetry", () => ({ emit: vi.fn() }));

import { POST } from "../../../src/pages/api/webhooks/stripe";
import { sendOneShotEmail } from "../../../src/lib/email";
import { emit } from "../../../src/lib/telemetry";

function event(type: string, obj: unknown) {
  const request = new Request("https://stallco.de/api/webhooks/stripe", {
    method: "POST",
    headers: { "stripe-signature": "test" },
    // Real Stripe sessions always carry payment_status; default the fixtures to settled.
    body: JSON.stringify({ type, data: { object: { payment_status: "paid", ...(obj as object) } } }),
  });
  return { request, locals: { runtime: { env } } } as any;
}

const completed = {
  id: "cs_os_1",
  payment_intent: "pi_os_1",
  customer_details: { email: "buyer@x.co" },
  metadata: { sku: "one_shot", tier: "plain", target_url: "https://acme.example/menu" },
};

describe("one-shot QR webhook fulfillment", () => {
  beforeEach(async () => {
    await env.DB.exec("DELETE FROM one_shot_purchases");
    vi.mocked(sendOneShotEmail).mockClear();
    vi.mocked(emit).mockClear();
  });

  it("does not deliver a QR for a checkout that completed unpaid", async () => {
    const res = await POST(event("checkout.session.completed", { ...completed, payment_status: "unpaid" }));
    expect(res.status).toBe(200);
    expect(await env.DB.prepare("SELECT 1 FROM one_shot_purchases").first()).toBeNull();
    expect(sendOneShotEmail).not.toHaveBeenCalled();
  });

  it("records the purchase and sends the delivery email on first delivery", async () => {
    const res = await POST(event("checkout.session.completed", completed));
    expect(res.status).toBe(200);

    const row = await env.DB.prepare(
      "SELECT email, url, refunded, payment_intent FROM one_shot_purchases WHERE stripe_session_id=?"
    ).bind("cs_os_1").first<{ email: string; url: string; refunded: number; payment_intent: string }>();
    expect(row?.email).toBe("buyer@x.co");
    expect(row?.url).toBe("https://acme.example/menu");
    expect(row?.refunded).toBe(0);
    expect(row?.payment_intent).toBe("pi_os_1");

    expect(sendOneShotEmail).toHaveBeenCalledOnce();
    // The email encodes the BUYER's url, not one of ours.
    expect(vi.mocked(sendOneShotEmail).mock.calls[0][2]).toBe("https://acme.example/menu");
  });

  it("is idempotent on replay — second delivery makes no second row and no second email", async () => {
    await POST(event("checkout.session.completed", completed));
    await POST(event("checkout.session.completed", completed)); // Stripe retry

    const count = await env.DB.prepare(
      "SELECT COUNT(*) AS c FROM one_shot_purchases WHERE stripe_session_id=?"
    ).bind("cs_os_1").first<{ c: number }>();
    expect(count?.c).toBe(1);
    expect(sendOneShotEmail).toHaveBeenCalledOnce();
  });

  it("charge.refunded flips refunded=1 on the matching one_shot purchase", async () => {
    await POST(event("checkout.session.completed", completed));

    const res = await POST(event("charge.refunded", { id: "ch_1", payment_intent: "pi_os_1" }));
    expect(res.status).toBe(200);

    const row = await env.DB.prepare(
      "SELECT refunded FROM one_shot_purchases WHERE stripe_session_id=?"
    ).bind("cs_os_1").first<{ refunded: number }>();
    expect(row?.refunded).toBe(1);
  });

  it("charge.refunded for an unrelated payment_intent flips nothing", async () => {
    await POST(event("checkout.session.completed", completed));
    await POST(event("charge.refunded", { id: "ch_x", payment_intent: "pi_unrelated" }));
    const row = await env.DB.prepare(
      "SELECT refunded FROM one_shot_purchases WHERE stripe_session_id=?"
    ).bind("cs_os_1").first<{ refunded: number }>();
    expect(row?.refunded).toBe(0);
  });

  // The dead tier==="custom" branch (carried concern from Task 1) is gone — sku is
  // always "one_shot" regardless of whatever a legacy/tampered metadata.tier says.
  it("always stores sku='one_shot' — the dead tier==='custom' branch is gone", async () => {
    await POST(event("checkout.session.completed", {
      id: "cs_os_tier", payment_intent: "pi_os_tier", customer_details: { email: "buyer@x.co" },
      metadata: { sku: "one_shot", tier: "custom", target_url: "https://acme.example/x" },
    }));
    const row = await env.DB.prepare("SELECT sku FROM one_shot_purchases WHERE stripe_session_id=?")
      .bind("cs_os_tier").first<{ sku: string }>();
    expect(row?.sku).toBe("one_shot");
  });
});

// LOOK PERSISTENCE (Task 3): the webhook copies checkout's dark_hex/light_hex metadata
// (Task 2) into the purchase row, re-validated as defense in depth.
describe("one-shot QR webhook fulfillment — look persistence (dark_hex/light_hex)", () => {
  beforeEach(async () => {
    await env.DB.exec("DELETE FROM one_shot_purchases");
    vi.mocked(sendOneShotEmail).mockClear();
    vi.mocked(emit).mockClear();
  });

  it("copies a valid dark_hex/light_hex pair from metadata into the row", async () => {
    const res = await POST(event("checkout.session.completed", {
      id: "cs_os_colors", payment_intent: "pi_os_colors", customer_details: { email: "buyer@x.co" },
      metadata: { sku: "one_shot", target_url: "https://acme.example/colors", dark_hex: "#1a2b4a", light_hex: "#faf6ed" },
    }));
    expect(res.status).toBe(200);
    const row = await env.DB.prepare("SELECT dark_hex, light_hex FROM one_shot_purchases WHERE stripe_session_id=?")
      .bind("cs_os_colors").first<{ dark_hex: string | null; light_hex: string | null }>();
    expect(row?.dark_hex).toBe("#1a2b4a");
    expect(row?.light_hex).toBe("#faf6ed");
    // Threaded through to the delivery email (Task 3 fix) so the buyer's inline
    // preview + PNG/PDF attachments match what got stored, not a plain fallback.
    expect(sendOneShotEmail).toHaveBeenCalledWith(
      expect.anything(), "buyer@x.co", "https://acme.example/colors", expect.anything(), undefined,
      { dark: "#1a2b4a", light: "#faf6ed" }, undefined
    );
  });

  it("stores NULL for an invalid/tampered color pair — never crashes fulfillment", async () => {
    const res = await POST(event("checkout.session.completed", {
      id: "cs_os_badcolors", payment_intent: "pi_os_badcolors", customer_details: { email: "buyer@x.co" },
      // Below the 4.5:1 contrast floor — as if metadata were tampered post-checkout.
      metadata: { sku: "one_shot", target_url: "https://acme.example/badcolors", dark_hex: "#888888", light_hex: "#999999" },
    }));
    expect(res.status).toBe(200);
    const row = await env.DB.prepare("SELECT dark_hex, light_hex FROM one_shot_purchases WHERE stripe_session_id=?")
      .bind("cs_os_badcolors").first<{ dark_hex: string | null; light_hex: string | null }>();
    expect(row?.dark_hex).toBeNull();
    expect(row?.light_hex).toBeNull();
    // Fulfillment still completed — the row exists and the email still sent, with NO
    // colors arg (never threads a rejected pair through to the email either).
    expect(sendOneShotEmail).toHaveBeenCalledOnce();
    expect(vi.mocked(sendOneShotEmail).mock.calls[0][5]).toBeUndefined();
    expect(emit).toHaveBeenCalledWith(
      expect.anything(), undefined, // no cfContext in this test harness's locals stub
      expect.objectContaining({ event_type: "purchase", outcome: "one_shot_invalid_colors", stripe_session_id: "cs_os_badcolors" })
    );
  });

  it("leaves dark_hex/light_hex NULL when metadata carries no colors at all (curated-style / plain purchase)", async () => {
    await POST(event("checkout.session.completed", {
      id: "cs_os_nocolors", payment_intent: "pi_os_nocolors", customer_details: { email: "buyer@x.co" },
      metadata: { sku: "one_shot", target_url: "https://acme.example/nocolors", style_id: "midnight" },
    }));
    const row = await env.DB.prepare("SELECT dark_hex, light_hex, style_id FROM one_shot_purchases WHERE stripe_session_id=?")
      .bind("cs_os_nocolors").first<{ dark_hex: string | null; light_hex: string | null; style_id: string | null }>();
    expect(row?.dark_hex).toBeNull();
    expect(row?.light_hex).toBeNull();
    expect(row?.style_id).toBe("midnight");
    // No spurious telemetry when there was simply nothing to validate.
    expect(emit).not.toHaveBeenCalledWith(
      expect.anything(), undefined,
      expect.objectContaining({ outcome: "one_shot_invalid_colors" })
    );
  });
});

// "My logo" (Task 4): the webhook copies metadata.logo_key onto the row verbatim —
// checkout already verified + decode-gated it before minting the session.
describe("one-shot QR webhook fulfillment — logo_key copy (Task 4)", () => {
  beforeEach(async () => {
    await env.DB.exec("DELETE FROM one_shot_purchases");
    vi.mocked(sendOneShotEmail).mockClear();
    vi.mocked(emit).mockClear();
  });

  it("copies a well-formed logo_key from metadata into the row and threads it to the email", async () => {
    const logoKey = "oneshot-pending/11111111-2222-3333-4444-555555555555.png";
    const res = await POST(event("checkout.session.completed", {
      id: "cs_os_logo", payment_intent: "pi_os_logo", customer_details: { email: "buyer@x.co" },
      metadata: { sku: "one_shot", target_url: "https://acme.example/logo", logo_key: logoKey },
    }));
    expect(res.status).toBe(200);
    const row = await env.DB.prepare("SELECT logo_key FROM one_shot_purchases WHERE stripe_session_id=?")
      .bind("cs_os_logo").first<{ logo_key: string | null }>();
    expect(row?.logo_key).toBe(logoKey);
    expect(sendOneShotEmail).toHaveBeenCalledWith(
      expect.anything(), "buyer@x.co", "https://acme.example/logo", expect.anything(), undefined, undefined, logoKey
    );
  });

  it("stores NULL for a malformed logo_key — never crashes fulfillment", async () => {
    const res = await POST(event("checkout.session.completed", {
      id: "cs_os_badlogo", payment_intent: "pi_os_badlogo", customer_details: { email: "buyer@x.co" },
      metadata: { sku: "one_shot", target_url: "https://acme.example/badlogo", logo_key: "../../etc/passwd" },
    }));
    expect(res.status).toBe(200);
    const row = await env.DB.prepare("SELECT logo_key FROM one_shot_purchases WHERE stripe_session_id=?")
      .bind("cs_os_badlogo").first<{ logo_key: string | null }>();
    expect(row?.logo_key).toBeNull();
    expect(emit).toHaveBeenCalledWith(
      expect.anything(), undefined,
      expect.objectContaining({ event_type: "purchase", outcome: "one_shot_invalid_logo_key", stripe_session_id: "cs_os_badlogo" })
    );
  });

  it("leaves logo_key NULL when metadata carries none at all (curated-style / colors / plain purchase)", async () => {
    await POST(event("checkout.session.completed", {
      id: "cs_os_nologo", payment_intent: "pi_os_nologo", customer_details: { email: "buyer@x.co" },
      metadata: { sku: "one_shot", target_url: "https://acme.example/nologo" },
    }));
    const row = await env.DB.prepare("SELECT logo_key FROM one_shot_purchases WHERE stripe_session_id=?")
      .bind("cs_os_nologo").first<{ logo_key: string | null }>();
    expect(row?.logo_key).toBeNull();
  });
});
