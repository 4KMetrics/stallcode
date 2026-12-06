import { describe, it, expect, vi } from "vitest";

const create = vi.fn(async (args: any) => ({ id: "cs_test_1", url: "https://stripe/checkout", ...args }));
vi.mock("stripe", () => ({
  default: class {
    checkout = { sessions: { create } };
    static createFetchHttpClient() {
      return {};
    }
  },
}));

import { createBoothCheckout } from "../../src/lib/stripe";

const env = { STRIPE_SECRET_KEY: "sk_test", PUBLIC_SITE_URL: "https://stallco.de" } as any;

describe("createBoothCheckout", () => {
  it("templates the Stripe checkout session id into the success url", async () => {
    await createBoothCheckout(env, "jordan", "handoff_abc");
    const args = create.mock.calls.at(-1)![0] as any;
    expect(args.success_url).toBe("https://stallco.de/checkout/return?session_id={CHECKOUT_SESSION_ID}");
    expect(args.metadata).toMatchObject({ handoff_token: "handoff_abc", slug: "jordan" });
  });
});
