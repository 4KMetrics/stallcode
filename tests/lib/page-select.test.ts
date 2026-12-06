import { env } from "cloudflare:test";
import { describe, it, expect, beforeEach } from "vitest";
import { selectUserPageId } from "../../src/lib/page-select";

// booth id → (user_id, created_at offset, has-subscription). The default booth is
// subscribed-first, then newest; ownership on ?b is validated against user_id.
async function seed() {
  const now = Date.now();
  await env.DB.prepare("INSERT INTO users (id,email,created_at) VALUES (?,?,?),(?,?,?)")
    .bind("u1", "a@x.co", now, "u2", "b@x.co", now).run();
  const rows: [string, string, number, string | null][] = [
    ["p_old_sub", "u1", now - 3000, "sub_old"], // u1: paid, oldest
    ["p_new_free", "u1", now - 1000, null],      // u1: comp, newest, no sub
    ["p_other", "u2", now, "sub_other"],          // u2's booth — foreign to u1
  ];
  for (const [id, uid, created, sub] of rows) {
    await env.DB.prepare(
      "INSERT INTO booth_pages (id,user_id,slug,name,status,expires_at,stripe_subscription_id,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)"
    ).bind(id, uid, id, id, "active", created + 1e10, sub, created, created).run();
  }
}

describe("selectUserPageId", () => {
  beforeEach(async () => {
    for (const t of ["booth_pages", "users"]) await env.DB.exec(`DELETE FROM ${t}`);
    await seed();
  });

  it("honors a ?b that the user owns", async () => {
    expect(await selectUserPageId(env.DB, "u1", "p_new_free")).toBe("p_new_free");
  });

  it("ignores a ?b that belongs to another user and falls back to the default booth", async () => {
    // p_other is u2's — a crafted ?b must never resolve it for u1.
    expect(await selectUserPageId(env.DB, "u1", "p_other")).toBe("p_old_sub");
  });

  it("ignores a bogus ?b and falls back to the default booth", async () => {
    expect(await selectUserPageId(env.DB, "u1", "does-not-exist")).toBe("p_old_sub");
  });

  it("defaults to the subscribed booth even when a free booth is newer", async () => {
    // No ?b: subscribed-first ordering must beat created_at, so the paid booth wins.
    expect(await selectUserPageId(env.DB, "u1", null)).toBe("p_old_sub");
  });

  it("returns null when the user owns no pages", async () => {
    await env.DB.exec("DELETE FROM booth_pages");
    expect(await selectUserPageId(env.DB, "u1", "p_old_sub")).toBeNull();
  });
});
