import { env } from "cloudflare:test";
import { describe, it, expect, beforeEach } from "vitest";
import { normalizeSlug, validateSlug, isSlugAvailable, RESERVED_SLUGS } from "./slug";

describe("normalizeSlug", () => {
  it("lowercases and trims", () => {
    expect(normalizeSlug("  Jordan  ")).toBe("jordan");
  });
});

describe("validateSlug", () => {
  it("accepts alphanumeric, dash, underscore up to 40 chars", () => {
    expect(validateSlug("jordans-candle_co")).toEqual({ ok: true });
  });
  it("rejects empty", () => {
    expect(validateSlug("").ok).toBe(false);
  });
  it("rejects > 40 chars", () => {
    expect(validateSlug("a".repeat(41)).ok).toBe(false);
  });
  it("rejects illegal characters", () => {
    expect(validateSlug("hi there!").ok).toBe(false);
  });
  it("rejects reserved words", () => {
    expect(validateSlug("admin").ok).toBe(false);
    expect(RESERVED_SLUGS.has("api")).toBe(true);
  });
  it("reserves every top-level application and infrastructure route", () => {
    for (const slug of [
      "acceptable-use", "api", "app", "checkout", "example", "guides", "new",
      "oneshot", "privacy", "terms", "_astro", "cdn-cgi", "icons",
    ]) {
      expect(validateSlug(slug).ok, slug).toBe(false);
    }
  });
});

describe("isSlugAvailable", () => {
  beforeEach(async () => {
    await env.DB.exec("DELETE FROM booth_pages");
    await env.DB.exec("DELETE FROM slug_reservations");
    await env.DB.exec("DELETE FROM slug_tombstones");
    await env.DB.exec("DELETE FROM users");
  });

  it("returns true for a fresh slug", async () => {
    expect(await isSlugAvailable(env.DB, "jordan")).toBe(true);
  });

  it("returns false when an active page holds the slug", async () => {
    const now = Date.now();
    await env.DB.prepare("INSERT INTO users (id,email,created_at) VALUES (?,?,?)").bind("u1", "a@b.co", now).run();
    await env.DB.prepare(
      "INSERT INTO booth_pages (id,user_id,slug,status,expires_at,created_at,updated_at) VALUES (?,?,?,?,?,?,?)"
    ).bind("p1", "u1", "jordan", "active", now + 1, now, now).run();
    expect(await isSlugAvailable(env.DB, "jordan")).toBe(false);
  });

  it("returns false when a reservation holds the slug", async () => {
    const now = Date.now();
    await env.DB.prepare(
      "INSERT INTO slug_reservations (slug,handoff_token,stripe_session_id,expires_at,created_at) VALUES (?,?,?,?,?)"
    ).bind("jordan", "tok", "sess", now + 1000, now).run();
    expect(await isSlugAvailable(env.DB, "jordan")).toBe(false);
  });

  it("returns false when the slug is tombstoned (never reuse printed QR slugs)", async () => {
    await env.DB.prepare(
      "INSERT INTO slug_tombstones (slug,reason,tombstoned_at) VALUES (?,?,?)"
    ).bind("jordan", "archived_expired", Date.now()).run();
    expect(await isSlugAvailable(env.DB, "jordan")).toBe(false);
  });

  it("returns true when the only reservation is EXPIRED (frees the slug after 24h)", async () => {
    const past = Date.now() - 1000; // expired 1 second ago
    await env.DB.prepare(
      "INSERT INTO slug_reservations (slug,handoff_token,stripe_session_id,expires_at,created_at) VALUES (?,?,?,?,?)"
    ).bind("jordan", "tok-expired", "cs_expired", past, past - 86400000).run();
    expect(await isSlugAvailable(env.DB, "jordan")).toBe(true);
  });

  it("returns false when a FUTURE reservation holds the slug", async () => {
    const future = Date.now() + 86400000;
    await env.DB.prepare(
      "INSERT INTO slug_reservations (slug,handoff_token,stripe_session_id,expires_at,created_at) VALUES (?,?,?,?,?)"
    ).bind("jordan", "tok-future", "cs_future", future, Date.now()).run();
    expect(await isSlugAvailable(env.DB, "jordan")).toBe(false);
  });
});
