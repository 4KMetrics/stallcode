import { describe, it, expect, vi, beforeEach } from "vitest";
import { env } from "cloudflare:test";

// requestOtp emails the code; capture it here instead of hitting Resend.
const sent: { to: string; code: string }[] = [];
vi.mock("./email", () => ({
  sendOtpEmail: vi.fn(async (_e: unknown, to: string, code: string) => {
    sent.push({ to, code });
  }),
}));

import { requestOtp, verifyOtp, releaseOtp } from "./otp";
import { sendOtpEmail } from "./email";

beforeEach(async () => {
  sent.length = 0;
  for (const t of ["otp_tokens", "users"]) await env.DB.exec(`DELETE FROM ${t}`);
  await env.DB.prepare("INSERT INTO users (id,email,created_at) VALUES (?,?,?)").bind("u1", "a@x.co", Date.now()).run();
});

describe("otp release-on-mint-failure (retry safety)", () => {
  it("releaseOtp un-consumes a burned code so the same code verifies again", async () => {
    await requestOtp(env, "a@x.co");
    const code = sent[0].code;
    expect(await verifyOtp(env, "a@x.co", code)).toEqual({ userId: "u1" }); // consumes
    expect(await verifyOtp(env, "a@x.co", code)).toBeNull(); // now burned
    await releaseOtp(env, "a@x.co", code); // simulate rollback after a failed session mint
    expect(await verifyOtp(env, "a@x.co", code)).toEqual({ userId: "u1" }); // usable again
  });
});

describe("wrong-guess cap (brute-force bound on the live code)", () => {
  it("five wrong guesses kill the code — the right code no longer verifies", async () => {
    await requestOtp(env, "a@x.co");
    for (let i = 0; i < 5; i++) expect(await verifyOtp(env, "a@x.co", "x" + i)).toBeNull();
    expect(await verifyOtp(env, "a@x.co", sent[0].code)).toBeNull();
  });

  it("parallel wrong guesses cannot outrun the cap", async () => {
    await requestOtp(env, "a@x.co");
    await Promise.all(Array.from({ length: 25 }, (_, i) => verifyOtp(env, "a@x.co", "x" + i)));
    const row = await env.DB.prepare("SELECT attempts FROM otp_tokens WHERE user_id=?").bind("u1").first<{ attempts: number }>();
    expect(row?.attempts).toBe(5);
    expect(await verifyOtp(env, "a@x.co", sent[0].code)).toBeNull();
  });

  it("four wrong guesses leave the code usable", async () => {
    await requestOtp(env, "a@x.co");
    for (let i = 0; i < 4; i++) await verifyOtp(env, "a@x.co", "x" + i);
    expect(await verifyOtp(env, "a@x.co", sent[0].code)).toEqual({ userId: "u1" });
  });

  it("a re-request after the code is exhausted mints a fresh code that works", async () => {
    await requestOtp(env, "a@x.co");
    for (let i = 0; i < 5; i++) await verifyOtp(env, "a@x.co", "x" + i);
    await requestOtp(env, "a@x.co");
    expect(sent[1].code).not.toBe(sent[0].code);
    expect(await verifyOtp(env, "a@x.co", sent[1].code)).toEqual({ userId: "u1" });
  });

  it("releaseOtp refunds the attempt a failed session mint spent", async () => {
    await requestOtp(env, "a@x.co");
    const code = sent[0].code;
    for (let i = 0; i < 4; i++) await verifyOtp(env, "a@x.co", "x" + i);
    expect(await verifyOtp(env, "a@x.co", code)).toEqual({ userId: "u1" }); // 5th attempt, correct
    await releaseOtp(env, "a@x.co", code); // session mint failed — not the user's fault
    expect(await verifyOtp(env, "a@x.co", code)).toEqual({ userId: "u1" });
  });

  it("a wrong guess against one account never spends another account's attempts", async () => {
    await env.DB.prepare("INSERT INTO users (id,email,created_at) VALUES (?,?,?)").bind("u2", "b@x.co", Date.now()).run();
    await requestOtp(env, "a@x.co");
    for (let i = 0; i < 5; i++) await verifyOtp(env, "b@x.co", "x" + i);
    expect(await verifyOtp(env, "a@x.co", sent[0].code)).toEqual({ userId: "u1" });
  });
});

describe("idempotent resend (spec §1: one live code, resent verbatim)", () => {
  it("a re-request re-sends the identical code and keeps a single row", async () => {
    await requestOtp(env, "a@x.co");
    await requestOtp(env, "a@x.co");
    expect(sent.length).toBe(2);
    expect(sent[1].code).toBe(sent[0].code); // same code, sent again
    const count = await env.DB.prepare("SELECT COUNT(*) n FROM otp_tokens WHERE user_id=?").bind("u1").first<{ n: number }>();
    expect(count?.n).toBe(1);
    expect(await verifyOtp(env, "a@x.co", sent[0].code)).toEqual({ userId: "u1" }); // first email's code works
  });

  it("a resend does not extend the clock — expiry is set by the first send", async () => {
    await requestOtp(env, "a@x.co");
    const before = await env.DB.prepare("SELECT expires_at FROM otp_tokens WHERE user_id=?").bind("u1").first<{ expires_at: number }>();
    await requestOtp(env, "a@x.co");
    const after = await env.DB.prepare("SELECT expires_at FROM otp_tokens WHERE user_id=?").bind("u1").first<{ expires_at: number }>();
    expect(after?.expires_at).toBe(before?.expires_at);
  });

  it("an expired code is replaced by a fresh one and the old one is dead", async () => {
    await requestOtp(env, "a@x.co");
    await env.DB.prepare("UPDATE otp_tokens SET expires_at=? WHERE user_id=?").bind(Date.now() - 1000, "u1").run();
    await requestOtp(env, "a@x.co");
    expect(sent[1].code).not.toBe(sent[0].code);
    expect(await verifyOtp(env, "a@x.co", sent[0].code)).toBeNull();
    expect(await verifyOtp(env, "a@x.co", sent[1].code)).toEqual({ userId: "u1" });
  });

  it("a used code is never resent — a fresh one is minted (single-use absolute)", async () => {
    await requestOtp(env, "a@x.co");
    expect(await verifyOtp(env, "a@x.co", sent[0].code)).toEqual({ userId: "u1" });
    await requestOtp(env, "a@x.co");
    expect(sent[1].code).not.toBe(sent[0].code);
  });

  it("stores ciphertext, not the plaintext code", async () => {
    await requestOtp(env, "a@x.co");
    const row = await env.DB.prepare("SELECT code_enc FROM otp_tokens WHERE user_id=?").bind("u1").first<{ code_enc: string }>();
    expect(row?.code_enc).toBeTruthy();
    expect(row!.code_enc).not.toContain(sent[0].code);
  });

  it("a legacy row without code_enc is replaced, not resent", async () => {
    await requestOtp(env, "a@x.co");
    await env.DB.prepare("UPDATE otp_tokens SET code_enc=NULL WHERE user_id=?").bind("u1").run();
    await requestOtp(env, "a@x.co");
    expect(sent[1].code).not.toBe(sent[0].code);
    expect(await verifyOtp(env, "a@x.co", sent[1].code)).toEqual({ userId: "u1" });
  });

  it("propagates a sender failure on resend without killing the live code", async () => {
    await requestOtp(env, "a@x.co");
    // sendOtpEmail now translates Resend's resolved error result into this
    // rejection; requestOtp must preserve that provider-boundary contract.
    vi.mocked(sendOtpEmail).mockRejectedValueOnce(new Error("smtp down"));
    await expect(requestOtp(env, "a@x.co")).rejects.toThrow("smtp down");
    // The live row survived: a later resend re-sends the ORIGINAL code.
    await requestOtp(env, "a@x.co");
    expect(sent[1].code).toBe(sent[0].code);
    expect(await verifyOtp(env, "a@x.co", sent[0].code)).toEqual({ userId: "u1" });
  });

  it("a decrypt failure (key rotation) mints fresh instead of resending", async () => {
    await requestOtp(env, "a@x.co");
    await env.DB.prepare("UPDATE otp_tokens SET code_enc=? WHERE user_id=?").bind("not-valid-ciphertext", "u1").run();
    await requestOtp(env, "a@x.co");
    expect(sent[1].code).not.toBe(sent[0].code);
    expect(await verifyOtp(env, "a@x.co", sent[1].code)).toEqual({ userId: "u1" });
  });
});
