import { describe, it, expect, vi, beforeEach } from "vitest";
import { env } from "cloudflare:test";

// Mock the Stripe SDK itself (not our module) so createOneShotCheckout's internal
// stripeClient() call is intercepted and we can assert on the EXACT params the money
// path sends to Stripe. Mirrors tests/lib/create-checkout-params.test.ts — the mock
// class needs the static createFetchHttpClient that stripeClient() passes as httpClient.
const create = vi.fn().mockResolvedValue({ id: "cs_test", url: "https://checkout.stripe.com/c/x" });
vi.mock("stripe", () => ({
  default: class {
    static createFetchHttpClient = () => ({});
    checkout = { sessions: { create } };
  },
}));

import { createOneShotCheckout } from "../../src/lib/stripe";

beforeEach(() => create.mockClear());

describe("createOneShotCheckout params (the contract with Stripe)", () => {
  it("charges $2.99 in payment mode, requires ToS, pins no payment methods", async () => {
    await createOneShotCheckout(env as any, "https://acme.example/menu");
    expect(create).toHaveBeenCalledOnce();
    const params = create.mock.calls[0][0];

    expect(params.mode).toBe("payment");
    expect(params.line_items[0].price_data.unit_amount).toBe(299);
    expect(params.line_items[0].price_data.currency).toBe("usd");
    // Fulfillment discriminator + the buyer's own url ride the session metadata.
    expect(params.metadata.sku).toBe("one_shot");
    expect(params.metadata.target_url).toBe("https://acme.example/menu");
    // Consent chain's money-moment link.
    expect(params.consent_collection).toEqual({ terms_of_service: "required" });
    // No pin — the dashboard's dynamic config drives payment methods (regression guard).
    expect(params).not.toHaveProperty("payment_method_types");
    // The session id is the bearer credential the done page/download endpoint use.
    expect(params.success_url).toContain("/oneshot/done?session_id={CHECKOUT_SESSION_ID}");
    expect(params.cancel_url).toContain("/oneshot?canceled=1");
  });

  // Pricing collapse (2026-07-19): every look ships at the same $2.99 — style_id
  // rides the metadata only so fulfillment renders the look the buyer picked.
  it("carries a non-plain style in metadata for fulfillment, at the unchanged $2.99 price", async () => {
    await createOneShotCheckout(env as any, "https://acme.example/menu", "midnight");
    const params = create.mock.calls[0][0];
    expect(params.line_items[0].price_data.unit_amount).toBe(299);
    expect(params.metadata.sku).toBe("one_shot");
    expect(params.metadata.style_id).toBe("midnight");
  });

  it("omits style_id in metadata for the plain default (no style change to fulfill)", async () => {
    await createOneShotCheckout(env as any, "https://acme.example/menu");
    const params = create.mock.calls[0][0];
    expect(params.metadata.style_id).toBeUndefined();
  });

  it("registry-validates a bogus style id down to plain, not a Stripe error", async () => {
    await createOneShotCheckout(env as any, "https://acme.example/menu", "not-a-style");
    const params = create.mock.calls[0][0];
    expect(params.line_items[0].price_data.unit_amount).toBe(299);
    expect(params.metadata.style_id).toBeUndefined();
  });
});
