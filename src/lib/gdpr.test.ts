import { env } from "cloudflare:test";
import { describe, it, expect, beforeEach, vi } from "vitest";
import { deleteUser } from "./gdpr";
import { kvPageKey } from "./render";

const TABLES = [
  "otp_tokens", "magic_link_tokens", "oauth_accounts", "reminder_log",
  "scan_aggregates", "scan_events", "link_blocks", "purchases",
  "paid_unfulfilled", "one_shot_purchases", "booth_pages", "users",
];

async function seedUser(id: string, email: string, slug: string) {
  const now = Date.now();
  await env.DB.prepare("INSERT INTO users (id,email,created_at) VALUES (?,?,?)").bind(id, email, now).run();
  await env.DB.prepare("INSERT INTO booth_pages (id,user_id,slug,status,expires_at,created_at,updated_at) VALUES (?,?,?,?,?,?,?)")
    .bind(`page_${id}`, id, slug, "active", now + 86400000, now, now).run();
  await env.DB.batch([
    env.DB.prepare("INSERT INTO link_blocks (id,page_id,type,position,payload,created_at) VALUES (?,?,?,?,?,?)").bind(`lb_${id}`, `page_${id}`, "link", 0, "{}", now),
    env.DB.prepare("INSERT INTO scan_events (id,page_id,scanned_at) VALUES (?,?,?)").bind(`se_${id}`, `page_${id}`, now),
    env.DB.prepare("INSERT INTO scan_aggregates (page_id,day,total_scans) VALUES (?,?,?)").bind(`page_${id}`, "2026-07-02", 3),
    env.DB.prepare("INSERT INTO reminder_log (page_id,stage,sent_at) VALUES (?,?,?)").bind(`page_${id}`, "lapsed", now),
    env.DB.prepare("INSERT INTO purchases (id,user_id,page_id,sku,amount_cents,stripe_session_id,purchased_at) VALUES (?,?,?,?,?,?,?)").bind(`pu_${id}`, id, `page_${id}`, "base", 499, `cs_${id}`, now),
    env.DB.prepare("INSERT INTO oauth_accounts (provider,provider_user_id,user_id,created_at) VALUES (?,?,?,?)").bind("google", `g_${id}`, id, now),
    env.DB.prepare("INSERT INTO magic_link_tokens (token_hash,user_id,purpose,expires_at,created_at) VALUES (?,?,?,?,?)").bind(`mlt_${id}`, id, "claim", now + 1000, now),
    env.DB.prepare("INSERT INTO otp_tokens (token_hash,user_id,expires_at,used_at,attempts,created_at) VALUES (?,?,?,?,?,?)").bind(`otp_${id}`, id, now + 1000, null, 0, now),
    env.DB.prepare("INSERT INTO paid_unfulfilled (id,stripe_session_id,customer_email,metadata_json,status,created_at) VALUES (?,?,?,?,?,?)").bind(`puf_${id}`, `cs2_${id}`, email, "{}", "x", now),
  ]);
  await env.KV.put(kvPageKey(slug), "<html>page</html>");
  await env.KV.put(`page:${slug}`, "<html>legacy page</html>");
}

async function rowCounts(userId: string, email: string, slug: string) {
  const q = async (sql: string, ...b: unknown[]) => (await env.DB.prepare(sql).bind(...b).first<{ n: number }>())?.n ?? 0;
  return {
    users: await q("SELECT COUNT(*) n FROM users WHERE id=?", userId),
    pages: await q("SELECT COUNT(*) n FROM booth_pages WHERE user_id=?", userId),
    links: await q("SELECT COUNT(*) n FROM link_blocks WHERE page_id=?", `page_${userId}`),
    scans: await q("SELECT COUNT(*) n FROM scan_events WHERE page_id=?", `page_${userId}`),
    aggs: await q("SELECT COUNT(*) n FROM scan_aggregates WHERE page_id=?", `page_${userId}`),
    reminders: await q("SELECT COUNT(*) n FROM reminder_log WHERE page_id=?", `page_${userId}`),
    purchases: await q("SELECT COUNT(*) n FROM purchases WHERE user_id=?", userId),
    oauth: await q("SELECT COUNT(*) n FROM oauth_accounts WHERE user_id=?", userId),
    magic: await q("SELECT COUNT(*) n FROM magic_link_tokens WHERE user_id=?", userId),
    otp: await q("SELECT COUNT(*) n FROM otp_tokens WHERE user_id=?", userId),
    unfulfilled: await q("SELECT COUNT(*) n FROM paid_unfulfilled WHERE customer_email=?", email),
    kv: (await env.KV.get(kvPageKey(slug))) ? 1 : 0,
  };
}

describe("deleteUser (GDPR erasure cascade)", () => {
  beforeEach(async () => { for (const t of TABLES) await env.DB.exec(`DELETE FROM ${t}`); });

  it("removes every row and KV blob for the user", async () => {
    await seedUser("u1", "a@x.co", "alice");
    const before = await rowCounts("u1", "a@x.co", "alice");
    expect(Object.values(before).every((n) => n === 1)).toBe(true); // fully seeded

    const { deletedPages } = await deleteUser(env, "u1");
    expect(deletedPages).toBe(1);

    const after = await rowCounts("u1", "a@x.co", "alice");
    expect(Object.values(after).every((n) => n === 0)).toBe(true); // fully erased
    expect(await env.KV.get("page:alice")).toBeNull();
  });

  it("leaves other users untouched", async () => {
    await seedUser("u1", "a@x.co", "alice");
    await seedUser("u2", "b@x.co", "bob");
    await deleteUser(env, "u1");
    const bob = await rowCounts("u2", "b@x.co", "bob");
    expect(Object.values(bob).every((n) => n === 1)).toBe(true);
  });

  it("is a no-op for an unknown user", async () => {
    const { deletedPages } = await deleteUser(env, "nope");
    expect(deletedPages).toBe(0);
  });

  it("deletes the booth's uploaded logo and its legacy KV logo blob", async () => {
    await seedUser("u1", "a@x.co", "alice");
    const key = "oneshot-pending/booth-logo.png";
    await env.DB.prepare("UPDATE booth_pages SET qr_logo_key=? WHERE id=?").bind(key, "page_u1").run();
    await env.QR_ASSETS.put(key, new Uint8Array([1, 2, 3]));
    await env.KV.put("logo:page_u1", "legacy");

    await deleteUser(env, "u1");

    expect(await env.QR_ASSETS.get(key)).toBeNull();
    expect(await env.KV.get("logo:page_u1")).toBeNull();
  });

  it("redacts the user's one-shot purchases, keeps the payment skeleton, and deletes their logo", async () => {
    await seedUser("u1", "a@x.co", "alice");
    const key = "oneshot-pending/oneshot-logo.png";
    await env.QR_ASSETS.put(key, new Uint8Array([1, 2, 3]));
    // Stripe hands back the email as the buyer typed it; accounts are stored lowercased.
    await env.DB.prepare(
      "INSERT INTO one_shot_purchases (id,stripe_session_id,payment_intent,email,url,sku,refunded,logo_key,created_at) VALUES (?,?,?,?,?,?,0,?,?)"
    ).bind("os1", "cs_os1", "pi_os1", "A@X.co", "https://alice.example/menu", "one_shot", key, 1).run();

    await deleteUser(env, "u1");

    const row = await env.DB.prepare(
      "SELECT email, url, logo_key, stripe_session_id, payment_intent FROM one_shot_purchases WHERE id='os1'"
    ).first();
    expect(row).toEqual({ email: "", url: "", logo_key: null, stripe_session_id: "cs_os1", payment_intent: "pi_os1" });
    expect(await env.QR_ASSETS.get(key)).toBeNull();
  });

  it("redacts a paid_unfulfilled row whose email was stored with capitals", async () => {
    await seedUser("u1", "a@x.co", "alice");
    await env.DB.prepare("UPDATE paid_unfulfilled SET customer_email='A@X.co' WHERE id='puf_u1'").run();

    await deleteUser(env, "u1");

    const row = await env.DB.prepare("SELECT customer_email FROM paid_unfulfilled WHERE id='puf_u1'").first();
    expect(row).toEqual({ customer_email: null });
  });

  it("erases nothing when a logo cannot be deleted, so the request can be retried", async () => {
    await seedUser("u1", "a@x.co", "alice");
    await env.DB.prepare("UPDATE booth_pages SET qr_logo_key='oneshot-pending/stuck.png' WHERE id='page_u1'").run();
    const del = vi.spyOn(env.QR_ASSETS, "delete").mockRejectedValueOnce(new Error("R2 unavailable"));

    try {
      await expect(deleteUser(env, "u1")).rejects.toThrow("R2 unavailable");
    } finally {
      del.mockRestore();
    }

    // The rows that name the logo are still there: nothing is orphaned.
    const page = await env.DB.prepare("SELECT qr_logo_key FROM booth_pages WHERE id='page_u1'").first();
    expect(page).toEqual({ qr_logo_key: "oneshot-pending/stuck.png" });
    expect((await rowCounts("u1", "a@x.co", "alice")).users).toBe(1);
  });

  it("names the cached page keys it could not delete, since the rows that derive them are gone", async () => {
    await seedUser("u1", "a@x.co", "alice");
    const realDelete = env.KV.delete.bind(env.KV);
    const del = vi.spyOn(env.KV, "delete").mockImplementation((key: string) =>
      key === kvPageKey("alice") ? Promise.reject(new Error("KV unavailable")) : realDelete(key));

    let result;
    try {
      result = await deleteUser(env, "u1");
    } finally {
      del.mockRestore();
    }

    expect(result.failedCachePurges).toEqual([kvPageKey("alice")]);
    expect((await rowCounts("u1", "a@x.co", "alice")).users).toBe(0);
    expect(await env.KV.get("page:alice")).toBeNull(); // the other generations still went
  });
});
