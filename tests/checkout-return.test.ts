import { describe, it, expect, vi } from "vitest";

vi.mock("../src/lib/checkout-session", () => ({
  ownerFromCheckoutSession: vi.fn(async (_e: any, id: string) => {
    if (id === "cs_boom") throw new Error("d1 hiccup during inline provisioning");
    return id === "cs_ok" ? { userId: "user_123" } : null;
  }),
}));

import { GET } from "../src/pages/checkout/return";
import { ownerFromCheckoutSession } from "../src/lib/checkout-session";

describe("/checkout/return lookup throttle", () => {
  const from = (ip: string) => ({
    url: new URL("https://stallco.de/checkout/return?session_id=cs_ok"),
    request: new Request("https://stallco.de/checkout/return", { headers: { "CF-Connecting-IP": ip } }),
  } as any);

  it("stops asking Stripe about sessions once one IP has looked up 30 in an hour", async () => {
    for (let i = 0; i < 30; i++) await GET(from("203.0.113.9"));
    vi.mocked(ownerFromCheckoutSession).mockClear();
    const res = await GET(from("203.0.113.9"));
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/app?claimed=pending");
    expect(res.headers.get("set-cookie")).toBeNull();
    expect(ownerFromCheckoutSession).not.toHaveBeenCalled();
    // Another buyer on another IP is unaffected.
    expect((await GET(from("203.0.113.10"))).headers.get("location")).toBe("/app?welcome=1");
  });
});

const ctx =(qs: string) => ({ url: new URL(`https://stallco.de/checkout/return?${qs}`) } as any);

describe("/checkout/return", () => {
  it("mints a session cookie and redirects to the dashboard on a resolvable paid session", async () => {
    const res = await GET(ctx("session_id=cs_ok"));
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/app?welcome=1");
    const cookie = res.headers.get("set-cookie") ?? "";
    // Post-checkout session is PROVISIONAL (self-asserted email) so a later verified
    // sign-in can evict it. Format: "<userId>.<epoch>.<expiry>.<kind>.<hmac>".
    expect(cookie).toMatch(/^__Host-session=user_123\.\d+\.\d+\.provisional\./);
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("Secure");
    expect(cookie).toContain("SameSite=Lax");
  });

  it("redirects without a cookie when the session is not yet resolvable", async () => {
    const res = await GET(ctx("session_id=cs_missing"));
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/app?claimed=pending");
    expect(res.headers.get("set-cookie")).toBeNull();
  });

  it("falls back to the pending dashboard (never a 500) when inline provisioning throws", async () => {
    const res = await GET(ctx("session_id=cs_boom"));
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/app?claimed=pending");
    expect(res.headers.get("set-cookie")).toBeNull();
  });
});
