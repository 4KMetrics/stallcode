import { describe, it, expect, vi, beforeEach } from "vitest";
import { env } from "cloudflare:test";

const sent: any[] = [];
vi.mock("../../src/lib/email", () => ({
  sendOtpEmail: vi.fn(async (_e: any, to: string, code: string) => {
    sent.push({ to, code });
  }),
}));

import { requestOtp, verifyOtp } from "../../src/lib/otp";

beforeEach(async () => {
  sent.length = 0;
  for (const t of ["otp_tokens", "booth_pages", "users"]) await env.DB.exec(`DELETE FROM ${t}`);
  await env.DB.prepare("INSERT INTO users (id,email,created_at) VALUES (?,?,?)").bind("u1", "jordan@example.com", Date.now()).run();
});

describe("otp", () => {
  it("emails a 6-digit code to an existing user and verifies it", async () => {
    await requestOtp(env as any, "jordan@example.com");
    expect(sent).toHaveLength(1);
    expect(sent[0].code).toMatch(/^\d{6}$/);
    const r = await verifyOtp(env as any, "jordan@example.com", sent[0].code);
    expect(r).toEqual({ userId: "u1" });
  });

  it("does not email or leak for an unknown address", async () => {
    await requestOtp(env as any, "stranger@example.com");
    expect(sent).toHaveLength(0);
  });

  it("rejects a wrong code and a reused code", async () => {
    await requestOtp(env as any, "jordan@example.com");
    expect(await verifyOtp(env as any, "jordan@example.com", "000000")).toBeNull();
    const ok = sent[0].code;
    expect(await verifyOtp(env as any, "jordan@example.com", ok)).toEqual({ userId: "u1" });
    expect(await verifyOtp(env as any, "jordan@example.com", ok)).toBeNull(); // already used
  });
});
