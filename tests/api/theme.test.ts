import { env } from "cloudflare:test";
import { describe, it, expect, beforeEach } from "vitest";
import { POST } from "../../src/pages/api/theme";
import { createSession } from "../../src/lib/auth";
import { kvPageKey } from "../../src/lib/render";

const SECRET = "test-hmac-secret-do-not-use-in-prod"; // matches the test env SESSION_HMAC_SECRET

function ctx(cookie: string, body: unknown, query = "") {
  const request = new Request(`https://stallco.de/api/theme${query}`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie: `__Host-session=${cookie}` },
    body: JSON.stringify(body),
  });
  return { request, locals: { cfContext: { waitUntil() {} } } } as any;
}

async function seedPage(id: string, userId: string, slug: string, subId: string | null, status = "active") {
  const now = Date.now();
  await env.DB.prepare(
    "INSERT INTO booth_pages (id,user_id,slug,name,tagline,status,expires_at,stripe_subscription_id,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)"
  ).bind(id, userId, slug, slug, "", status, now + 1e10, subId, now, now).run();
}
async function themeOf(id: string) {
  return env.DB.prepare("SELECT theme_accent, theme_bg FROM booth_pages WHERE id=?").bind(id)
    .first<{ theme_accent: string | null; theme_bg: string | null }>();
}

describe("POST /api/theme", () => {
  beforeEach(async () => {
    for (const t of ["link_blocks", "booth_pages", "users"]) await env.DB.exec(`DELETE FROM ${t}`);
    const now = Date.now();
    await env.DB.prepare("INSERT INTO users (id,email,created_at) VALUES (?,?,?)").bind("u1", "j@x.co", now).run();
    await seedPage("p1", "u1", "jordan", "sub_1");
    // A link on the page so the re-render has content to preserve.
    await env.DB.prepare("INSERT INTO link_blocks (id,page_id,type,position,payload,created_at) VALUES (?,?,?,?,?,?)")
      .bind("lb1", "p1", "link", 0, JSON.stringify({ title: "Etsy", url: "https://etsy.com/x" }), now).run();
  });

  it("rejects an unauthenticated request (401)", async () => {
    const res = await POST(ctx("garbage", { accent: "#ff5722", bg: "light" }));
    expect(res.status).toBe(401);
  });

  it("saves a valid accent + bg, persists them, and re-renders the KV blob", async () => {
    const cookie = await createSession("u1", 0, SECRET, 3600_000);
    const res = await POST(ctx(cookie, { accent: "#ff5722", bg: "light" }));
    expect(res.status).toBe(200);

    const row = await themeOf("p1");
    expect(row?.theme_accent).toBe("#ff5722");
    expect(row?.theme_bg).toBe("light");

    const blob = await env.KV.get(kvPageKey("jordan"));
    expect(blob).toContain("--accent: #ff5722");
    expect(blob).toContain("--bg: #F0F4E6"); // light palette applied
    // Existing links must survive the theme-only save (re-render reads them from D1).
    expect(blob).toContain('href="https://etsy.com/x"');
  });

  it("400s a non-hex accent and writes nothing", async () => {
    const cookie = await createSession("u1", 0, SECRET, 3600_000);
    const res = await POST(ctx(cookie, { accent: "red", bg: "dark" }));
    expect(res.status).toBe(400);
    const row = await themeOf("p1");
    expect(row?.theme_accent).toBeNull();
  });

  it("400s a bg outside the light|dark allowlist", async () => {
    const cookie = await createSession("u1", 0, SECRET, 3600_000);
    const res = await POST(ctx(cookie, { accent: "#8b5cf6", bg: "blue" }));
    expect(res.status).toBe(400);
    const row = await themeOf("p1");
    expect(row?.theme_bg).toBeNull();
  });

  it("403s a frozen (read_only) page", async () => {
    await env.DB.prepare("UPDATE booth_pages SET status='read_only' WHERE id='p1'").run();
    const cookie = await createSession("u1", 0, SECRET, 3600_000);
    const res = await POST(ctx(cookie, { accent: "#8b5cf6", bg: "dark" }));
    expect(res.status).toBe(403);
  });
});

// Multi-booth: a crafted ?b must never theme a booth the caller doesn't own.
describe("POST /api/theme — booth scoping (?b)", () => {
  beforeEach(async () => {
    for (const t of ["link_blocks", "booth_pages", "users"]) await env.DB.exec(`DELETE FROM ${t}`);
    const now = Date.now();
    await env.DB.prepare("INSERT INTO users (id,email,created_at) VALUES (?,?,?),(?,?,?)")
      .bind("u1", "j@x.co", now, "u2", "k@x.co", now).run();
    await seedPage("p1", "u1", "jordan", "sub_1"); // u1 default (subscribed)
    await seedPage("p2", "u1", "second", null);    // u1's second booth
    await seedPage("p3", "u2", "kim", "sub_3");     // u2's booth — foreign to u1
  });

  it("themes the selected booth, not the default one", async () => {
    const cookie = await createSession("u1", 0, SECRET, 3600_000);
    const res = await POST(ctx(cookie, { accent: "#123456", bg: "dark" }, "?b=p2"));
    expect(res.status).toBe(200);
    expect((await themeOf("p2"))?.theme_accent).toBe("#123456");
    expect((await themeOf("p1"))?.theme_accent).toBeNull();
  });

  it("falls back to the owner's default when ?b is a booth they don't own — foreign booth untouched", async () => {
    const cookie = await createSession("u1", 0, SECRET, 3600_000);
    const res = await POST(ctx(cookie, { accent: "#abcdef", bg: "dark" }, "?b=p3"));
    expect(res.status).toBe(200);
    expect((await themeOf("p1"))?.theme_accent).toBe("#abcdef"); // wrote to u1's default
    expect((await themeOf("p3"))?.theme_accent).toBeNull();      // foreign booth NOT themed
  });
});
