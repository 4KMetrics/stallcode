import { env } from "cloudflare:test";
import { describe, it, expect, beforeEach } from "vitest";
import { provisionCompShop } from "../../src/lib/comp-provision";
import { kvPageKey } from "../../src/lib/render";

describe("provisionCompShop", () => {
  beforeEach(async () => {
    for (const t of ["link_blocks", "booth_pages", "users"]) await env.DB.exec(`DELETE FROM ${t}`);
    await env.DB.exec("DELETE FROM slug_reservations");
    await env.DB.exec("DELETE FROM slug_tombstones");
    await env.KV.delete(kvPageKey("cookies"));
  });

  it("creates an active page, links, and a KV render blob — no payment", async () => {
    const res = await provisionCompShop(env, {
      email: "wife@example.com",
      slug: "cookies",
      name: "Cookie Shop",
      tagline: "Fresh-baked, weekend markets",
      links: [{ title: "Order", url: "https://order.example.com" }],
    });

    expect(res.slug).toBe("cookies");
    expect(res.userId).toBeTruthy();

    const page = await env.DB.prepare("SELECT status, style_pack_unlocked, expires_at FROM booth_pages WHERE slug=?")
      .bind("cookies").first<{ status: string; style_pack_unlocked: number; expires_at: number }>();
    expect(page?.status).toBe("active");
    expect(page?.style_pack_unlocked).toBe(0);
    expect(page!.expires_at).toBeGreaterThan(Date.now() + 10 * 365 * 24 * 60 * 60 * 1000);

    const linkCount = await env.DB.prepare(
      "SELECT COUNT(*) AS c FROM link_blocks WHERE page_id=(SELECT id FROM booth_pages WHERE slug=?)"
    ).bind("cookies").first<{ c: number }>();
    expect(linkCount?.c).toBe(1);

    const blob = await env.KV.get(kvPageKey("cookies"));
    expect(blob).toContain("Cookie Shop");
    expect(blob).toContain("https://order.example.com");
  });

  it("stores the email lowercased so login and GDPR erasure reliably match", async () => {
    await provisionCompShop(env, {
      email: "Founder@BigCo.COM",
      slug: "bigco",
      name: "BigCo",
      tagline: "",
      links: [],
    });
    // Stored normalized (mixed-case row would lock out OTP/OAuth and dodge deletion).
    const lowered = await env.DB.prepare("SELECT id FROM users WHERE email=?").bind("founder@bigco.com").first();
    expect(lowered).not.toBeNull();
    const raw = await env.DB.prepare("SELECT id FROM users WHERE email=?").bind("Founder@BigCo.COM").first();
    expect(raw).toBeNull();
  });

  it("rejects a slug that already exists", async () => {
    const input = { email: "a@example.com", slug: "cookies", name: "A", tagline: "", links: [] };
    await provisionCompShop(env, input);
    await expect(provisionCompShop(env, { ...input, email: "b@example.com" })).rejects.toThrow(/slug/i);
  });

  it("rejects a slug with an active (non-expired) slug_reservations row", async () => {
    const now = Date.now();
    await env.DB.prepare(
      "INSERT INTO slug_reservations (slug,handoff_token,stripe_session_id,expires_at,created_at) VALUES (?,?,?,?,?)"
    ).bind("cookies", "tok-abc", "sess-abc", now + 1e7, now).run();

    await expect(
      provisionCompShop(env, { email: "c@example.com", slug: "cookies", name: "X", tagline: "", links: [] })
    ).rejects.toThrow(/unavailable/i);

    // Ensure no booth_pages row was written
    const count = await env.DB.prepare("SELECT COUNT(*) AS c FROM booth_pages WHERE slug=?")
      .bind("cookies").first<{ c: number }>();
    expect(count?.c).toBe(0);
  });

  it("rejects a slug present in slug_tombstones", async () => {
    const now = Date.now();
    await env.DB.prepare(
      "INSERT INTO slug_tombstones (slug,reason,tombstoned_at) VALUES (?,?,?)"
    ).bind("cookies", "banned", now).run();

    await expect(
      provisionCompShop(env, { email: "d@example.com", slug: "cookies", name: "Y", tagline: "", links: [] })
    ).rejects.toThrow(/unavailable/i);

    const count = await env.DB.prepare("SELECT COUNT(*) AS c FROM booth_pages WHERE slug=?")
      .bind("cookies").first<{ c: number }>();
    expect(count?.c).toBe(0);
  });

  it("throws on malformed link (missing title) and leaves NO booth_pages row committed", async () => {
    const badLinks = [{ url: "https://x.com" }] as any;

    await expect(
      provisionCompShop(env, { email: "e@example.com", slug: "cookies", name: "Z", tagline: "", links: badLinks })
    ).rejects.toThrow();

    const count = await env.DB.prepare("SELECT COUNT(*) AS c FROM booth_pages WHERE slug=?")
      .bind("cookies").first<{ c: number }>();
    expect(count?.c).toBe(0);
  });
});
