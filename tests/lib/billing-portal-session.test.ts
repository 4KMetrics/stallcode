import { env } from "cloudflare:test";
import { describe, it, expect, beforeEach, vi } from "vitest";

// tq-2: direct unit tests for createBillingPortalSession. Mock ONLY the Stripe SDK
// boundary (the `stripe` package constructor) — createBillingPortalSession calls
// its module-local stripeClient(), so mocking that export wouldn't reach it; the
// real seam here is `new Stripe()`.
const { retrieve, create } = vi.hoisted(() => ({ retrieve: vi.fn(), create: vi.fn() }));
vi.mock("stripe", () => {
  const Stripe = vi.fn(function () {
    return { subscriptions: { retrieve }, billingPortal: { sessions: { create } } };
  }) as any; // regular fn: `new Stripe()` needs a constructable (arrow fns aren't)
  Stripe.createFetchHttpClient = vi.fn();
  return { default: Stripe };
});

import { createBillingPortalSession } from "../../src/lib/stripe";

describe("createBillingPortalSession", () => {
  beforeEach(() => {
    retrieve.mockReset();
    create.mockReset();
    create.mockResolvedValue({ url: "https://billing.stripe.test/portal" });
  });

  it("resolves the customer when it's a string id", async () => {
    retrieve.mockResolvedValue({ customer: "cus_123" });
    const url = await createBillingPortalSession(env, "sub_1");
    expect(url).toBe("https://billing.stripe.test/portal");
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ customer: "cus_123" }));
  });

  it("resolves the customer when it's an expanded object {id}", async () => {
    retrieve.mockResolvedValue({ customer: { id: "cus_456" } });
    const url = await createBillingPortalSession(env, "sub_2");
    expect(url).toBe("https://billing.stripe.test/portal");
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ customer: "cus_456" }));
  });

  it("returns null without creating a portal session when customer is missing", async () => {
    for (const customer of [null, undefined]) {
      create.mockClear();
      retrieve.mockResolvedValue({ customer });
      const url = await createBillingPortalSession(env, "sub_3");
      expect(url).toBeNull();
      expect(create).not.toHaveBeenCalled();
    }
  });
});
