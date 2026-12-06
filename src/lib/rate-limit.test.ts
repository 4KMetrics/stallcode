import { describe, it, expect } from "vitest";
import { env } from "cloudflare:test";
import { ipLimited } from "./rate-limit";

const req = (ip?: string) =>
  new Request("https://stallco.de/api/qr", ip ? { headers: { "CF-Connecting-IP": ip } } : undefined);

describe("ipLimited", () => {
  it("allows under the cap, blocks at the cap", async () => {
    for (let i = 0; i < 3; i++) {
      expect(await ipLimited(env, req("1.2.3.4"), "test_a", 3)).toBe(false);
    }
    expect(await ipLimited(env, req("1.2.3.4"), "test_a", 3)).toBe(true);
  });

  it("keys per IP — another IP is unaffected", async () => {
    for (let i = 0; i < 3; i++) await ipLimited(env, req("5.6.7.8"), "test_b", 3);
    expect(await ipLimited(env, req("5.6.7.8"), "test_b", 3)).toBe(true);
    expect(await ipLimited(env, req("9.9.9.9"), "test_b", 3)).toBe(false);
  });

  it("parallel requests cannot outrun the cap", async () => {
    const results = await Promise.all(
      Array.from({ length: 20 }, () => ipLimited(env, req("7.7.7.7"), "test_parallel", 3))
    );
    expect(results.filter((blocked) => !blocked)).toHaveLength(3);
  });

  it("a blocked key is allowed again once its window has expired", async () => {
    for (let i = 0; i < 4; i++) await ipLimited(env, req("8.8.4.4"), "test_window", 3);
    expect(await ipLimited(env, req("8.8.4.4"), "test_window", 3)).toBe(true);
    await env.DB.prepare("UPDATE rate_limits SET expires_at=? WHERE key LIKE 'test_window_rl:%'").bind(Date.now() - 1).run();
    expect(await ipLimited(env, req("8.8.4.4"), "test_window", 3)).toBe(false);
    const row = await env.DB.prepare("SELECT count FROM rate_limits WHERE key LIKE 'test_window_rl:%'").first<{ count: number }>();
    expect(row?.count).toBe(1); // a fresh window, not the old count carried over
  });

  it("fails OPEN with no IP header (never blocks a real customer)", async () => {
    expect(await ipLimited(env, req(), "test_c", 0)).toBe(false);
  });
});
