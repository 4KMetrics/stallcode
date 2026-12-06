import { env } from "cloudflare:test";
import { describe, it, expect, beforeEach, vi } from "vitest";

// tq-4: invoice.paid subscription id + period end live in different places across
// Stripe API versions. Both shapes must reach applyInvoicePaid and slide expires_at.
vi.mock("../../../src/lib/stripe", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../src/lib/stripe")>()),
  stripeClient: vi.fn(() => ({
    webhooks: { constructEventAsync: async (body: string) => JSON.parse(body) },
  })),
}));

import { POST } from "../../../src/pages/api/webhooks/stripe";

function event(type: string, obj: unknown) {
  const request = new Request("https://stallco.de/api/webhooks/stripe", {
    method: "POST",
    headers: { "stripe-signature": "test" },
    body: JSON.stringify({ type, data: { object: obj } }),
  });
  return { request, locals: { runtime: { env } } } as any;
}

async function seedSubPage(id: string, subId: string) {
  const now = Date.now();
  await env.DB.prepare("INSERT OR IGNORE INTO users (id,email,created_at) VALUES (?,?,?)").bind("u1", "s@x.co", now).run();
  await env.DB.prepare(
    "INSERT INTO booth_pages (id,user_id,slug,status,expires_at,stripe_subscription_id,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)"
  ).bind(id, "u1", id, "active", now + 86400000, subId, now, now).run();
}

describe("invoice.paid payload shapes", () => {
  beforeEach(async () => {
    for (const t of ["booth_pages", "users"]) await env.DB.exec(`DELETE FROM ${t}`);
  });

  it("(a) object-form subscription {id} with lines period end", async () => {
    await seedSubPage("pa", "sub_x");
    const periodEnd = Math.floor((Date.now() + 31 * 86400000) / 1000);
    const res = await POST(event("invoice.paid", {
      subscription: { id: "sub_x" },
      lines: { data: [{ period: { end: periodEnd } }] },
    }));
    expect(res.status).toBe(200);
    const page = await env.DB.prepare("SELECT expires_at FROM booth_pages WHERE id='pa'").first<{ expires_at: number }>();
    expect(page?.expires_at).toBeGreaterThan(periodEnd * 1000);
  });

  it("(c) multi-line proration invoice slides to the FURTHEST line period end, not line[0]", async () => {
    // Plan switch via the Stripe portal: a short proration line can sit FIRST while the
    // real renewal period end is a later line. Taking line[0] would lapse the page early.
    await seedSubPage("pc", "sub_z");
    const shortEnd = Math.floor((Date.now() + 2 * 86400000) / 1000);    // proration line (first)
    const renewalEnd = Math.floor((Date.now() + 31 * 86400000) / 1000); // real new period (later)
    const res = await POST(event("invoice.paid", {
      subscription: "sub_z",
      lines: { data: [{ period: { end: shortEnd } }, { period: { end: renewalEnd } }] },
    }));
    expect(res.status).toBe(200);
    const page = await env.DB.prepare("SELECT expires_at FROM booth_pages WHERE id='pc'").first<{ expires_at: number }>();
    // Under the old line[0]-only logic this would sit near shortEnd and fail.
    expect(page?.expires_at).toBeGreaterThan(renewalEnd * 1000);
  });

  it("(b) parent.subscription_details.subscription with top-level period_end, no lines", async () => {
    await seedSubPage("pb", "sub_y");
    const periodEnd = Math.floor((Date.now() + 31 * 86400000) / 1000);
    const res = await POST(event("invoice.paid", {
      parent: { subscription_details: { subscription: "sub_y" } },
      period_end: periodEnd,
    }));
    expect(res.status).toBe(200);
    const page = await env.DB.prepare("SELECT expires_at FROM booth_pages WHERE id='pb'").first<{ expires_at: number }>();
    expect(page?.expires_at).toBeGreaterThan(periodEnd * 1000);
  });
});
