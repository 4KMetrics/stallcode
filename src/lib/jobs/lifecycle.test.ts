import { env } from "cloudflare:test";
import { describe, it, expect, beforeEach } from "vitest";
import { runLifecycle } from "./lifecycle";
import { kvPageKey } from "../render";
const DAY = 24 * 60 * 60 * 1000;
async function seed(id: string, slug: string, status: string, expiresAt: number) {
  const now = Date.now();
  await env.DB.prepare("INSERT OR IGNORE INTO users (id,email,created_at) VALUES (?,?,?)").bind("u1","j@x.co",now).run();
  await env.DB.prepare("INSERT INTO booth_pages (id,user_id,slug,name,status,expires_at,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)")
    .bind(id,"u1",slug,"Jordan",status,expiresAt,now,now).run();
  await env.KV.put(kvPageKey(slug), "<html><body>live</body></html>");
  await env.KV.put(`page:${slug}`, "<html><body>legacy</body></html>");
}
describe("runLifecycle", () => {
  beforeEach(async () => { for (const t of ["slug_tombstones","scan_events","booth_pages","users"]) await env.DB.exec(`DELETE FROM ${t}`); });
  it("moves an expired active page to read_only", async () => {
    await seed("p1","a","active", Date.now() - DAY);
    await runLifecycle(env, Date.now());
    expect((await env.DB.prepare("SELECT status FROM booth_pages WHERE id='p1'").first<{status:string}>())?.status).toBe("read_only");
  });
  it("archives a read_only page past 180-day grace, tombstones the slug, clears its KV blob", async () => {
    await seed("p2","b","read_only", Date.now() - 181 * DAY);
    await runLifecycle(env, Date.now());
    const p = await env.DB.prepare("SELECT status, archived_snapshot FROM booth_pages WHERE id='p2'").first<{status:string;archived_snapshot:string|null}>();
    expect(p?.status).toBe("archived");
    expect(p?.archived_snapshot).not.toBeNull();
    expect((await env.DB.prepare("SELECT reason FROM slug_tombstones WHERE slug='b'").first<{reason:string}>())?.reason).toBe("archived_expired");
    // KV must be DELETED (not left holding an "offline stub"): a scan then misses KV and
    // falls through to the D1 path, which 404s the archived slug without logging a scan.
    expect(await env.KV.get(kvPageKey("b"))).toBeNull();
    expect(await env.KV.get("page:b")).toBeNull();
  });
  it("leaves a still-valid active page alone", async () => {
    await seed("p3","c","active", Date.now() + 30 * DAY);
    await runLifecycle(env, Date.now());
    expect((await env.DB.prepare("SELECT status FROM booth_pages WHERE id='p3'").first<{status:string}>())?.status).toBe("active");
  });
});
