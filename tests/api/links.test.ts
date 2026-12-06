import { env } from "cloudflare:test";
import { describe, it, expect, beforeEach } from "vitest";
import { POST } from "../../src/pages/api/links";
import { createSession } from "../../src/lib/auth";
import { kvPageKey } from "../../src/lib/render";

const SECRET = "test-hmac-secret-do-not-use-in-prod"; // matches the test env SESSION_HMAC_SECRET

async function seedOwner() {
  const now = Date.now();
  await env.DB.prepare("INSERT INTO users (id,email,created_at) VALUES (?,?,?)").bind("u1", "j@x.co", now).run();
  await env.DB.prepare(
    "INSERT INTO booth_pages (id,user_id,slug,name,tagline,status,expires_at,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)"
  ).bind("p1", "u1", "jordan", "Jordan", "Brooklyn", "active", now + 1e10, now, now).run();
}

function ctx(cookie: string, body: unknown, query = "") {
  const request = new Request(`https://stallco.de/api/links${query}`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie: `__Host-session=${cookie}` },
    body: JSON.stringify(body),
  });
  return { request, locals: { cfContext: { waitUntil() {} } } } as any;
}

async function seedPage(id: string, userId: string, slug: string, subId: string | null) {
  const now = Date.now();
  await env.DB.prepare(
    "INSERT INTO booth_pages (id,user_id,slug,name,tagline,status,expires_at,stripe_subscription_id,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)"
  ).bind(id, userId, slug, slug, "", "active", now + 1e10, subId, now, now).run();
}
async function linkCount(pageId: string) {
  return (await env.DB.prepare("SELECT COUNT(*) AS c FROM link_blocks WHERE page_id=?").bind(pageId).first<{ c: number }>())?.c;
}

describe("POST /api/links", () => {
  beforeEach(async () => {
    for (const t of ["link_blocks","booth_pages","users"]) await env.DB.exec(`DELETE FROM ${t}`);
    await seedOwner();
  });

  it("rejects an unauthenticated request (401)", async () => {
    const res = await POST(ctx("garbage", { links: [] }));
    expect(res.status).toBe(401);
  });

  it("saves links and rewrites the KV blob for the owner's page", async () => {
    const cookie = await createSession("u1", 0, SECRET, 3600_000);
    const res = await POST(ctx(cookie, { links: [{ title: "Etsy", url: "https://etsy.com/shop/jordan" }] }));
    expect(res.status).toBe(200);
    const blob = await env.KV.get(kvPageKey("jordan"));
    expect(blob).toContain("Etsy");
    const rows = await env.DB.prepare("SELECT COUNT(*) AS c FROM link_blocks WHERE page_id='p1'").first<{ c: number }>();
    expect(rows?.c).toBe(1);
  });

  it("saves one normalized contact card without inferring the login email", async () => {
    const cookie = await createSession("u1", 0, SECRET, 3600_000);
    const res = await POST(ctx(cookie, {
      links: [{ type: "contact", name: "  Jordan Rivera  ", phone: "  (425) 555-0123  " }],
    }));
    expect(res.status).toBe(200);
    const row = await env.DB.prepare(
      "SELECT type, payload FROM link_blocks WHERE page_id='p1'",
    ).first<{ type: string; payload: string }>();
    expect(row?.type).toBe("contact");
    expect(JSON.parse(row!.payload)).toEqual({
      type: "contact",
      name: "Jordan Rivera",
      phone: "(425) 555-0123",
    });
  });

  it("enforces one stored contact card per page", async () => {
    const now = Date.now();
    await env.DB.prepare(
      "INSERT INTO link_blocks (id,page_id,type,position,payload,created_at) VALUES (?,?,?,?,?,?)",
    ).bind("contact-1", "p1", "contact", 0, "{}", now).run();

    await expect(env.DB.prepare(
      "INSERT INTO link_blocks (id,page_id,type,position,payload,created_at) VALUES (?,?,?,?,?,?)",
    ).bind("contact-2", "p1", "contact", 1, "{}", now).run()).rejects.toThrow(/UNIQUE/);
  });

  it("returns a recoverable conflict without rewriting KV when D1 rejects a stale contact save", async () => {
    const cookie = await createSession("u1", 0, SECRET, 3600_000);
    await env.DB.prepare(
      "INSERT INTO link_blocks (id,page_id,type,position,payload,created_at) VALUES (?,?,?,?,?,?)",
    ).bind(
      "contact-winner",
      "p1",
      "contact",
      0,
      JSON.stringify({ type: "contact", name: "Winner", email: "winner@example.com" }),
      Date.now(),
    ).run();
    await env.KV.put(kvPageKey("jordan"), "winner-render");

    const batch = env.DB.batch;
    (env.DB as any).batch = () => Promise.reject(
      new Error("D1_ERROR: UNIQUE constraint failed: link_blocks.page_id"),
    );
    try {
      const res = await POST(ctx(cookie, {
        links: [{ type: "contact", name: "Stale", email: "stale@example.com" }],
      }));
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({
        error: "contact_conflict",
        message: "This booth changed. Reload and try again.",
      });
      expect(await env.KV.get(kvPageKey("jordan"))).toBe("winner-render");
      expect(await linkCount("p1")).toBe(1);
    } finally {
      (env.DB as any).batch = batch;
    }
  });

  it("rejects a second contact card without replacing stored rows", async () => {
    const cookie = await createSession("u1", 0, SECRET, 3600_000);
    const res = await POST(ctx(cookie, {
      links: [
        { type: "contact", name: "Jordan", phone: "4255550123" },
        { type: "contact", name: "Store", email: "hello@example.com" },
      ],
    }));
    expect(res.status).toBe(400);
    expect((await res.json() as any).error).toContain("one contact");
    expect(await linkCount("p1")).toBe(0);
  });

  it("caps links at 10", async () => {
    const cookie = await createSession("u1", 0, SECRET, 3600_000);
    const many = Array.from({ length: 15 }, (_, i) => ({ title: `L${i}`, url: `https://x.co/${i}` }));
    const res = await POST(ctx(cookie, { links: many }));
    expect(res.status).toBe(200);
    const rows = await env.DB.prepare("SELECT COUNT(*) AS c FROM link_blocks WHERE page_id='p1'").first<{ c: number }>();
    expect(rows?.c).toBe(10);
  });

  // The dashboard now surfaces these reasons instead of a generic "Save failed."
  // (flow-audit edit-links majors) — pin the server contract they read.
  it("400s a scheme-less URL with the specific reason the client shows", async () => {
    const cookie = await createSession("u1", 0, SECRET, 3600_000);
    const res = await POST(ctx(cookie, { links: [{ title: "Shop", url: "instagram.com/myshop" }] }));
    expect(res.status).toBe(400);
    expect((await res.json() as any).error).toBe('link "Shop" must start with http:// or https://');
  });

  // Payment blocks: store { type, handle } (NOT a URL); the public href is built
  // server-side, so the round-trip proves the KV blob carries a venmo.com link the
  // shopper can tap — with no vendor-supplied URL to smuggle a bad scheme through.
  it("saves a venmo payment block and renders a built venmo.com href in KV", async () => {
    const cookie = await createSession("u1", 0, SECRET, 3600_000);
    const res = await POST(ctx(cookie, { links: [{ type: "venmo", handle: "jordan" }] }));
    expect(res.status).toBe(200);
    const blob = await env.KV.get(kvPageKey("jordan"));
    expect(blob).toContain('href="https://venmo.com/u/jordan"');
    expect(blob).toMatch(/<span class="pr-wordmark" role="img" aria-label="Venmo">/);
    expect(blob).toMatch(/aria-label="Venmo — @jordan"/);
    // Stored payload is the handle, never a raw URL.
    const row = await env.DB.prepare("SELECT payload FROM link_blocks WHERE page_id='p1'").first<{ payload: string }>();
    expect(JSON.parse(row!.payload)).toEqual({ type: "venmo", handle: "jordan" });
  });

  it("stores only the Stripe Payment Link token and renders the fixed host", async () => {
    const cookie = await createSession("u1", 0, SECRET, 3600_000);
    const res = await POST(ctx(cookie, {
      links: [{ type: "stripe", handle: "https://buy.stripe.com/live_abc-123" }],
    }));
    expect(res.status).toBe(200);
    const row = await env.DB.prepare(
      "SELECT payload FROM link_blocks WHERE page_id='p1'",
    ).first<{ payload: string }>();
    expect(JSON.parse(row!.payload)).toEqual({
      type: "stripe",
      handle: "live_abc-123",
    });
    expect(await env.KV.get(kvPageKey("jordan"))).toContain(
      'href="https://buy.stripe.com/live_abc-123"',
    );
  });

  it("rejects a Stripe test-mode link without storing rows", async () => {
    const cookie = await createSession("u1", 0, SECRET, 3600_000);
    const res = await POST(ctx(cookie, {
      links: [{ type: "stripe", handle: "https://buy.stripe.com/test_anything" }],
    }));
    expect(res.status).toBe(400);
    expect((await res.json() as any).error).toBe(
      "That is a Stripe test link — switch your Stripe dashboard out of test mode and copy the live link.",
    );
    expect(await linkCount("p1")).toBe(0);
  });

  it("rejects a Stripe Payment Link on a bad host without storing rows", async () => {
    const cookie = await createSession("u1", 0, SECRET, 3600_000);
    const res = await POST(ctx(cookie, {
      links: [{ type: "stripe", handle: "https://buy.stripe.com.evil.example/test_abc" }],
    }));
    expect(res.status).toBe(400);
    const rows = await env.DB.prepare(
      "SELECT COUNT(*) AS c FROM link_blocks WHERE page_id='p1'",
    ).first<{ c: number }>();
    expect(rows?.c).toBe(0);
  });

  it("strips a leading $ from a cashtag before validating", async () => {
    const cookie = await createSession("u1", 0, SECRET, 3600_000);
    const res = await POST(ctx(cookie, { links: [{ type: "cashapp", handle: "$Jordan" }] }));
    expect(res.status).toBe(200);
    const row = await env.DB.prepare("SELECT payload FROM link_blocks WHERE page_id='p1'").first<{ payload: string }>();
    expect(JSON.parse(row!.payload)).toEqual({ type: "cashapp", handle: "Jordan" });
  });

  it("400s a bad venmo handle with a per-type friendly message and writes nothing", async () => {
    const cookie = await createSession("u1", 0, SECRET, 3600_000);
    const res = await POST(ctx(cookie, { links: [{ type: "venmo", handle: '"><script>' }] }));
    expect(res.status).toBe(400);
    expect((await res.json() as any).error).toMatch(/venmo/i);
    const rows = await env.DB.prepare("SELECT COUNT(*) AS c FROM link_blocks WHERE page_id='p1'").first<{ c: number }>();
    expect(rows?.c).toBe(0);
  });

  it("403s a lapsed (read_only) page so the client can show the frozen reason", async () => {
    await env.DB.prepare("UPDATE booth_pages SET status='read_only' WHERE id='p1'").run();
    const cookie = await createSession("u1", 0, SECRET, 3600_000);
    const res = await POST(ctx(cookie, { links: [{ title: "Etsy", url: "https://etsy.com/x" }] }));
    expect(res.status).toBe(403);
    expect((await res.json() as any).error).toBe("page not editable");
  });

  // Trust boundary: a crafted request can send a non-string or megabyte title.
  // Reject before the DB batch so it can't commit garbage that 500s the renderer.
  it("400s a non-string title without committing any rows", async () => {
    const cookie = await createSession("u1", 0, SECRET, 3600_000);
    const res = await POST(ctx(cookie, { links: [{ title: 123, url: "https://x.co/1" }] }));
    expect(res.status).toBe(400);
    const rows = await env.DB.prepare("SELECT COUNT(*) AS c FROM link_blocks WHERE page_id='p1'").first<{ c: number }>();
    expect(rows?.c).toBe(0);
  });

  it("400s an over-long title (>200 chars)", async () => {
    const cookie = await createSession("u1", 0, SECRET, 3600_000);
    const res = await POST(ctx(cookie, { links: [{ title: "x".repeat(201), url: "https://x.co/1" }] }));
    expect(res.status).toBe(400);
  });

  // Fair-use edit cap (0014): 30 link-saves per page per UTC calendar month.
  const monthKey = () => new Date().toISOString().slice(0, 7);

  it("allows the 30th save this month but 429s the 31st with error=edit_cap", async () => {
    const cookie = await createSession("u1", 0, SECRET, 3600_000);
    // 29 saves already this month → the next save is the 30th (allowed).
    await env.DB.prepare("UPDATE booth_pages SET edit_count=29, edit_month=? WHERE id='p1'").bind(monthKey()).run();

    const ok = await POST(ctx(cookie, { links: [{ title: "Etsy", url: "https://etsy.com/x" }] }));
    expect(ok.status).toBe(200);
    const after = await env.DB.prepare("SELECT edit_count FROM booth_pages WHERE id='p1'").first<{ edit_count: number }>();
    expect(after?.edit_count).toBe(30);

    const capped = await POST(ctx(cookie, { links: [{ title: "Etsy", url: "https://etsy.com/x" }] }));
    expect(capped.status).toBe(429);
    expect((await capped.json() as any).error).toBe("edit_cap");
  });

  it("resets the counter when the calendar month rolls over", async () => {
    const cookie = await createSession("u1", 0, SECRET, 3600_000);
    // Last month was maxed out; a save in the new month must be allowed and reset.
    await env.DB.prepare("UPDATE booth_pages SET edit_count=30, edit_month='2000-01' WHERE id='p1'").run();

    const res = await POST(ctx(cookie, { links: [{ title: "Etsy", url: "https://etsy.com/x" }] }));
    expect(res.status).toBe(200);
    const row = await env.DB.prepare("SELECT edit_count, edit_month FROM booth_pages WHERE id='p1'").first<{ edit_count: number; edit_month: string }>();
    expect(row?.edit_count).toBe(1);
    expect(row?.edit_month).toBe(monthKey());
  });

  it("writes nothing when the cap rejects the save", async () => {
    const cookie = await createSession("u1", 0, SECRET, 3600_000);
    await env.DB.prepare("UPDATE booth_pages SET edit_count=30, edit_month=? WHERE id='p1'").bind(monthKey()).run();
    // A pre-existing link proves the rejected save never ran the DELETE+INSERT batch.
    await env.DB.prepare("INSERT INTO link_blocks (id,page_id,type,position,payload,created_at) VALUES ('lb-old','p1','link',0,?,?)")
      .bind(JSON.stringify({ title: "Old", url: "https://old.co" }), Date.now()).run();

    const res = await POST(ctx(cookie, { links: [{ title: "New", url: "https://new.co" }] }));
    expect(res.status).toBe(429);

    const rows = await env.DB.prepare("SELECT payload FROM link_blocks WHERE page_id='p1'").all<{ payload: string }>();
    expect(rows.results.length).toBe(1);
    expect(rows.results[0].payload).toContain("Old"); // untouched
    const row = await env.DB.prepare("SELECT edit_count FROM booth_pages WHERE id='p1'").first<{ edit_count: number }>();
    expect(row?.edit_count).toBe(30); // counter not bumped on rejection
  });

  // A theme-only setting lives in booth_pages, but every links save re-renders the
  // KV blob — so the save path must carry the stored theme through, or editing a
  // link would silently strip a themed page back to the default look until KV expires.
  it("preserves the page's saved theme in the re-rendered KV blob", async () => {
    await env.DB.prepare("UPDATE booth_pages SET theme_accent='#ff5722', theme_bg='light' WHERE id='p1'").run();
    const cookie = await createSession("u1", 0, SECRET, 3600_000);
    const res = await POST(ctx(cookie, { links: [{ title: "Etsy", url: "https://etsy.com/x" }] }));
    expect(res.status).toBe(200);
    const blob = await env.KV.get(kvPageKey("jordan"));
    expect(blob).toContain("--accent: #ff5722");
    expect(blob).toContain("--bg: #F0F4E6");
  });

  // KV is a cache with self-heal-on-miss; D1 is the source of truth. A KV blip
  // after the D1 batch commits must NOT be reported as a total save failure.
  it("still returns ok when the KV write throws (D1 already committed)", async () => {
    const cookie = await createSession("u1", 0, SECRET, 3600_000);
    const orig = env.KV.put;
    (env.KV as any).put = () => Promise.reject(new Error("kv down"));
    try {
      const res = await POST(ctx(cookie, { links: [{ title: "Etsy", url: "https://etsy.com/x" }] }));
      expect(res.status).toBe(200);
      const rows = await env.DB.prepare("SELECT COUNT(*) AS c FROM link_blocks WHERE page_id='p1'").first<{ c: number }>();
      expect(rows?.c).toBe(1);
    } finally {
      (env.KV as any).put = orig;
    }
  });
});

// Multi-booth: a vendor with several booths edits one at a time via ?b. Save must
// hit exactly that booth, and a crafted ?b must never reach a booth they don't own.
describe("POST /api/links — booth scoping (?b)", () => {
  beforeEach(async () => {
    for (const t of ["link_blocks", "booth_pages", "users"]) await env.DB.exec(`DELETE FROM ${t}`);
    const now = Date.now();
    await env.DB.prepare("INSERT INTO users (id,email,created_at) VALUES (?,?,?),(?,?,?)")
      .bind("u1", "j@x.co", now, "u2", "k@x.co", now).run();
    await seedPage("p1", "u1", "jordan", "sub_1"); // u1 default (subscribed)
    await seedPage("p2", "u1", "second", null);    // u1's second booth
    await seedPage("p3", "u2", "kim", "sub_3");     // u2's booth — foreign to u1
  });

  it("saves to the selected booth, not the default one", async () => {
    const cookie = await createSession("u1", 0, SECRET, 3600_000);
    const res = await POST(ctx(cookie, { links: [{ title: "Etsy", url: "https://etsy.com/x" }] }, "?b=p2"));
    expect(res.status).toBe(200);
    expect(await linkCount("p2")).toBe(1);
    expect(await linkCount("p1")).toBe(0);
    // KV must be rewritten for the selected booth's slug.
    expect(await env.KV.get(kvPageKey("second"))).toContain("Etsy");
  });

  it("falls back to the owner's default booth when ?b is a page they don't own", async () => {
    const cookie = await createSession("u1", 0, SECRET, 3600_000);
    const res = await POST(ctx(cookie, { links: [{ title: "Etsy", url: "https://etsy.com/x" }] }, "?b=p3"));
    expect(res.status).toBe(200);
    // Wrote to u1's default (p1), and left the foreign booth p3 untouched.
    expect(await linkCount("p1")).toBe(1);
    expect(await linkCount("p3")).toBe(0);
  });
});
