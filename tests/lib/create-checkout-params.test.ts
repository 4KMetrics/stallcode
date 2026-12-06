import { describe, it, expect, vi, beforeEach } from "vitest";
import { env } from "cloudflare:test";

// Mock the Stripe SDK itself (not our module) so createBoothCheckout's internal
// stripeClient() call is intercepted and we can assert on the exact params the
// money path sends to Stripe.
const create = vi.fn().mockResolvedValue({ id: "cs_test", url: "https://checkout.stripe.com/c/x" });
vi.mock("stripe", () => ({
  default: class {
    static createFetchHttpClient = () => ({}); // stripeClient() passes this as httpClient
    checkout = { sessions: { create } };
  },
}));

import { createBoothCheckout } from "../../src/lib/stripe";

beforeEach(() => create.mockClear());

describe("createBoothCheckout params (the contract with Stripe)", () => {
  it("requires ToS consent at checkout and lets the dashboard drive payment methods", async () => {
    await createBoothCheckout(env as any, "jordan", "h_1", "monthly");
    expect(create).toHaveBeenCalledOnce();
    const params = create.mock.calls[0][0];
    // Consent chain's money-moment link: explicit agreement checkbox on Checkout.
    expect(params.consent_collection).toEqual({ terms_of_service: "required" });
    // No payment_method_types pin — pinning silently overrides the dashboard's
    // curated dynamic config (cards, wallets, Link, Cash App). Regression guard.
    expect(params).not.toHaveProperty("payment_method_types");
    // The invariants around them stay put.
    expect(params.mode).toBe("subscription");
    expect(params.allow_promotion_codes).toBe(true);
  });
});
