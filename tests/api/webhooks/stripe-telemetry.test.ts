import { env } from "cloudflare:test";
import { describe, it, expect, vi } from "vitest";

// Assert the webhook route emits exactly one wide `webhook` event per delivery.
vi.mock("../../../src/lib/telemetry", () => ({ emit: vi.fn() }));
vi.mock("../../../src/lib/stripe", () => ({
  stripeClient: vi.fn(() => ({
    webhooks: { constructEventAsync: async (body: string) => JSON.parse(body) },
  })),
}));
vi.mock("../../../src/lib/email", () => ({ sendClaimEmail: vi.fn(async () => {}) }));

import { POST } from "../../../src/pages/api/webhooks/stripe";
import { emit } from "../../../src/lib/telemetry";

function post(body: unknown, sig = "test") {
  return POST({
    request: new Request("https://stallco.de/api/webhooks/stripe", {
      method: "POST",
      headers: { "stripe-signature": sig },
      body: JSON.stringify(body),
    }),
    locals: {},
  } as any);
}

describe("stripe webhook telemetry", () => {
  it("emits a webhook event on a bad signature", async () => {
    // constructEventAsync throws on non-JSON when our mock can't parse — force it.
    vi.mocked(emit).mockClear();
    const res = await POST({
      request: new Request("https://stallco.de/api/webhooks/stripe", { method: "POST", headers: {}, body: "not-json{" }),
      locals: {},
    } as any);
    expect(res.status).toBe(400);
    expect(emit).toHaveBeenCalledWith(
      expect.anything(),
      undefined, // no cfContext in this locals stub → fire-and-forget
      expect.objectContaining({ event_type: "webhook", outcome: "bad_signature" }),
    );
  });

  it("emits one webhook event for an ignored (non-checkout) delivery", async () => {
    vi.mocked(emit).mockClear();
    const res = await post({ type: "some.unhandled.event", data: { object: {} } });
    expect(res.status).toBe(200);
    const webhookEmits = vi.mocked(emit).mock.calls.filter((c) => (c[2] as any).event_type === "webhook");
    expect(webhookEmits).toHaveLength(1);
    expect(webhookEmits[0][2]).toMatchObject({ event_type: "webhook", outcome: "ignored" });
  });

  // Handled branches must carry a distinct outcome, not the default "ignored" —
  // operators debugging "renewals never extend" / release counts rely on it.
  const outcomeCases: [string, unknown, string][] = [
    ["checkout.session.expired", { metadata: { handoff_token: "h_x" } }, "reservation_released"],
    ["invoice.paid", { lines: { data: [] } }, "invoice_unmatched"],
    ["customer.subscription.deleted", { id: "sub_gone", cancellation_details: { reason: "payment_failed" } }, "subscription_deleted"],
  ];
  for (const [type, obj, expected] of outcomeCases) {
    it(`emits outcome=${expected} for ${type}`, async () => {
      vi.mocked(emit).mockClear();
      const res = await post({ type, data: { object: obj } });
      expect(res.status).toBe(200);
      const webhookEmits = vi.mocked(emit).mock.calls.filter((c) => (c[2] as any).event_type === "webhook");
      expect(webhookEmits).toHaveLength(1);
      expect(webhookEmits[0][2]).toMatchObject({ event_type: "webhook", outcome: expected });
    });
  }
});
