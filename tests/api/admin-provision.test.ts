import { env } from "cloudflare:test";
import { describe, it, expect, beforeEach, vi } from "vitest";
import { POST } from "../../src/pages/api/admin/provision";
import { kvPageKey } from "../../src/lib/render";

function ctx(auth: string | null, body: unknown) {
  const headers = new Headers({ "content-type": "application/json" });
  if (auth) headers.set("authorization", auth);
  return { request: new Request("https://stallco.de/api/admin/provision", { method: "POST", headers, body: JSON.stringify(body) }) } as any;
}
const BODY = { email: "wife@example.com", slug: "cookies", name: "Cookie Shop", tagline: "Fresh-baked", links: [{ title: "Order", url: "https://order.example.com" }] };

describe("POST /api/admin/provision", () => {
  beforeEach(async () => {
    for (const t of ["link_blocks", "magic_link_tokens", "booth_pages", "users"]) await env.DB.exec(`DELETE FROM ${t}`);
    await env.DB.exec("DELETE FROM slug_reservations");
    await env.DB.exec("DELETE FROM slug_tombstones");
    await env.KV.delete(kvPageKey("cookies"));
  });

  it("401s without the admin secret", async () => {
    expect((await POST(ctx(null, BODY))).status).toBe(401);
    expect((await POST(ctx("Bearer wrong", BODY))).status).toBe(401);
  });

  it("creates the shop and returns its public + claim URLs", async () => {
    const res = await POST(ctx("Bearer admin-test-secret", BODY));
    expect(res.status).toBe(200);
    const j = await res.json() as { ok: boolean; url: string; claimUrl: string };
    expect(j.ok).toBe(true);
    expect(j.url).toBe("https://stallco.de/cookies");
    expect(j.claimUrl).toMatch(/\/api\/claim\?token=[0-9a-f]{64}$/);

    const blob = await env.KV.get(kvPageKey("cookies"));
    expect(blob).toContain("Cookie Shop");
  });

  it("409s when the slug is already taken", async () => {
    await POST(ctx("Bearer admin-test-secret", BODY));
    const res = await POST(ctx("Bearer admin-test-secret", { ...BODY, email: "other@example.com" }));
    expect(res.status).toBe(409);
  });

  it("500s (with slug) when the shop is created but the claim token mint fails", async () => {
    const realPrepare = env.DB.prepare.bind(env.DB);
    const spy = vi.spyOn(env.DB, "prepare").mockImplementation((sql: string) => {
      if (sql.includes("magic_link_tokens")) throw new Error("boom");
      return realPrepare(sql);
    });
    try {
      const res = await POST(ctx("Bearer admin-test-secret", BODY));
      expect(res.status).toBe(500);
      const j = await res.json() as { ok: boolean; slug: string };
      expect(j.ok).toBe(false);
      expect(j.slug).toBe("cookies");
    } finally {
      spy.mockRestore();
    }
  });

  it("400s when links are malformed (missing title)", async () => {
    const res = await POST(ctx("Bearer admin-test-secret", {
      ...BODY,
      links: [{ url: "https://x.com" }],
    }));
    expect(res.status).toBe(400);
    const j = await res.json() as { error: string };
    expect(j.error).toMatch(/links/i);
  });

  it("400s when name is not a string", async () => {
    const res = await POST(ctx("Bearer admin-test-secret", {
      ...BODY,
      name: 42,
    }));
    expect(res.status).toBe(400);
  });
});
