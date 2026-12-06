import { env } from "cloudflare:test";
import { describe, it, expect, beforeEach } from "vitest";
import { GET } from "../src/pages/[slug]";
import { kvPageKey } from "../src/lib/render";

function ctx(slug: string) {
  return {
    params: { slug },
    locals: { runtime: { env } },
  } as any;
}

describe("GET /[slug]", () => {
  beforeEach(async () => {
    await env.KV.put(kvPageKey("jordan"), "<!DOCTYPE html><html><body>Jordan</body></html>");
    // Clean up D1 tables for isolation
    for (const t of ["link_blocks", "booth_pages", "users"]) {
      await env.DB.exec(`DELETE FROM ${t}`);
    }
  });

  it("serves the KV blob with cache headers", async () => {
    const res = await GET(ctx("jordan"));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(res.headers.get("cache-control")).toBe("public, max-age=0, must-revalidate");
    expect(res.headers.get("cloudflare-cdn-cache-control")).toBeNull();
    expect(res.headers.get("etag")).toBeNull();
    expect(res.headers.get("last-modified")).toBeNull();
    expect(await res.text()).toContain("Jordan");
  });

  it("lowercases the slug param before lookup", async () => {
    const res = await GET(ctx("JORDAN"));
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("Jordan");
  });

  it("returns a 404 offline page for an unknown slug (no KV, no D1 row)", async () => {
    const res = await GET(ctx("nobody"));
    expect(res.status).toBe(404);
    expect((await res.text()).toLowerCase()).toContain("offline");
  });

  it("self-heals from D1 on KV miss: renders link, returns 200, repopulates KV", async () => {
    // KV has no entry for "heal-me"
    await env.KV.delete(kvPageKey("heal-me"));

    // Seed D1 with an active booth page and a link block
    const now = Date.now();
    await env.DB.prepare("INSERT INTO users (id,email,created_at) VALUES (?,?,?)").bind("u-heal", "heal@x.co", now).run();
    await env.DB.prepare(
      "INSERT INTO booth_pages (id,user_id,slug,name,tagline,status,expires_at,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)"
    ).bind("p-heal", "u-heal", "heal-me", "Healer Page", "Healing tagline", "active", now + 1e10, now, now).run();
    await env.DB.prepare(
      "INSERT INTO link_blocks (id,page_id,type,position,payload,created_at) VALUES (?,?,?,?,?,?)"
    ).bind("lb-heal", "p-heal", "link", 0, JSON.stringify({ title: "Healer Link", url: "https://healer.example.com" }), now).run();

    const res = await GET(ctx("heal-me"));
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("public, max-age=0, must-revalidate");
    expect(res.headers.get("cloudflare-cdn-cache-control")).toBeNull();
    expect(res.headers.get("etag")).toBeNull();
    expect(res.headers.get("last-modified")).toBeNull();
    const body = await res.text();
    expect(body).toContain("Healer Link");

    // KV should now be repopulated
    const repopulated = await env.KV.get(kvPageKey("heal-me"));
    expect(repopulated).not.toBeNull();
    expect(repopulated).toContain("Healer Link");
  });

  it("ignores stale v2 and v3 HTML and repopulates the current renderer generation", async () => {
    const slug = "recipient-heal";
    const now = Date.now();
    await env.KV.put(`page:v2:${slug}`, '<a aria-label="Card">Card</a>');
    await env.KV.put(`page:v3:${slug}`, "<html><body>stale v3 without the pay note</body></html>");
    await env.DB.prepare("INSERT INTO users (id,email,created_at) VALUES (?,?,?)")
      .bind("u-recipient-heal", "recipient@example.com", now).run();
    await env.DB.prepare(
      "INSERT INTO booth_pages (id,user_id,slug,name,tagline,status,expires_at,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)"
    ).bind("p-recipient-heal", "u-recipient-heal", slug, "Recipient Booth", "", "active", now + 1e10, now, now).run();
    await env.DB.prepare(
      "INSERT INTO link_blocks (id,page_id,type,position,payload,created_at) VALUES (?,?,?,?,?,?)"
    ).bind(
      "lb-recipient-heal",
      "p-recipient-heal",
      "stripe",
      0,
      JSON.stringify({ type: "stripe", handle: "live_abc" }),
      now,
    ).run();

    const res = await GET(ctx(slug));
    const body = await res.text();
    expect(res.status).toBe(200);
    expect(body).toContain("min-height: calc(100dvh - 80px)");
    expect(body).not.toContain("stale v3");
    expect(body).toContain('aria-label="Pay Recipient Booth by card — opens Stripe"');
    expect(body).toContain("Payments go directly to the vendor.");
    expect(await env.KV.get(`page:v4:${slug}`)).toBe(body);
  });

  it("self-heals a valid D1 contact into the public Save contact row", async () => {
    await env.KV.delete(kvPageKey("contact-heal"));
    const now = Date.now();
    await env.DB.prepare("INSERT INTO users (id,email,created_at) VALUES (?,?,?)")
      .bind("u-contact-heal", "owner@example.com", now).run();
    await env.DB.prepare(
      "INSERT INTO booth_pages (id,user_id,slug,name,tagline,status,expires_at,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)"
    ).bind("p-contact-heal", "u-contact-heal", "contact-heal", "Contact Booth", "Find us", "active", now + 1e10, now, now).run();
    await env.DB.prepare(
      "INSERT INTO link_blocks (id,page_id,type,position,payload,created_at) VALUES (?,?,?,?,?,?)"
    ).bind(
      "lb-contact-heal",
      "p-contact-heal",
      "contact",
      0,
      JSON.stringify({ type: "contact", name: "Jordan Rivera", email: "jordan@example.com" }),
      now,
    ).run();

    const res = await GET(ctx("contact-heal"));
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain('<a class="contact-row" href="/contact-heal.vcf" aria-label="Save contact">');
    expect(body).toContain("Save contact");
    expect(await env.KV.get(kvPageKey("contact-heal"))).toContain("Save contact");
  });

  it("still serves the rendered page (200) when the KV repopulate write rejects (stampede-safe)", async () => {
    // Seed D1 so the KV-miss self-heal path runs; leave KV empty for this slug.
    const now = Date.now();
    await env.DB.prepare("INSERT INTO users (id,email,created_at) VALUES (?,?,?)").bind("u-st", "st@x.co", now).run();
    await env.DB.prepare(
      "INSERT INTO booth_pages (id,user_id,slug,name,tagline,status,expires_at,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)"
    ).bind("p-st", "u-st", "stampede", "Stampede Page", "tag", "active", now + 1e10, now, now).run();
    await env.KV.delete(kvPageKey("stampede"));

    // Simulate KV rejecting the repopulate write (>1 write/sec to the same key).
    const origPut = env.KV.put.bind(env.KV);
    (env.KV as any).put = () => Promise.reject(new Error("KV PUT failed: rate limited"));
    try {
      const res = await GET(ctx("stampede"));
      expect(res.status).toBe(200);
      expect(await res.text()).toContain("Stampede Page");
    } finally {
      (env.KV as any).put = origPut;
    }
  });

  it("still 404s for an unknown slug with no D1 row (no self-heal for non-existent pages)", async () => {
    const res = await GET(ctx("no-such-page-xyz"));
    expect(res.status).toBe(404);
    expect((await res.text()).toLowerCase()).toContain("offline");
  });

  // Self-heal must carry the saved theme through from D1, or a KV-miss would silently
  // repaint a themed page in the default look.
  it("self-heals a themed page WITH its accent + light palette from D1", async () => {
    const now = Date.now();
    await env.DB.prepare("INSERT INTO users (id,email,created_at) VALUES (?,?,?)").bind("u-th", "th@x.co", now).run();
    await env.DB.prepare(
      "INSERT INTO booth_pages (id,user_id,slug,name,tagline,status,expires_at,theme_accent,theme_bg,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)"
    ).bind("p-th", "u-th", "themed", "Themed", "tag", "active", now + 1e10, "#ff5722", "light", now, now).run();
    await env.KV.delete(kvPageKey("themed"));

    const res = await GET(ctx("themed"));
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain("--accent: #ff5722");
    expect(body).toContain("--bg: #F0F4E6");
  });

  // Render-boundary backstop, proven through the real read path: a hand-inserted /
  // corrupt theme_accent row must NEVER reach the stylesheet.
  it("neutralizes a bad stored theme_accent on self-heal (D1 injection backstop)", async () => {
    const now = Date.now();
    await env.DB.prepare("INSERT INTO users (id,email,created_at) VALUES (?,?,?)").bind("u-bad", "bad@x.co", now).run();
    await env.DB.prepare(
      "INSERT INTO booth_pages (id,user_id,slug,name,tagline,status,expires_at,theme_accent,theme_bg,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)"
    ).bind("p-bad", "u-bad", "badtheme", "Bad", "tag", "active", now + 1e10, "#fff;}body{background:url(evil)", "dark", now, now).run();
    await env.KV.delete(kvPageKey("badtheme"));

    const res = await GET(ctx("badtheme"));
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).not.toContain("url(evil)");
    expect(body).not.toContain("--accent: #fff");
  });
});
