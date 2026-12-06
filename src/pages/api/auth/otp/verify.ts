import type { APIRoute } from "astro";
import { env } from "cloudflare:workers";
import { verifyOtp, releaseOtp } from "../../../../lib/otp";
import { limited } from "../../../../lib/rate-limit";
import { createSession, bumpProvisionalEpoch, currentEpoch, hashToken, stampTosAccepted, VERIFIED_SESSION_TTL_MS } from "../../../../lib/auth";

const fail = () =>
  new Response(JSON.stringify({ ok: false }), {
    status: 400,
    headers: { "content-type": "application/json" },
  });

export const POST: APIRoute = async ({ request }) => {
  const { email, code } = (await request.json().catch(() => ({}))) as {
    email?: string;
    code?: string;
  };
  if (!email || !code) return fail();

  // Existence first, as in send.ts (the response is the wrong-code one either
  // way): a flood of random emails must not buy a D1 write each.
  const normalized = email.trim().toLowerCase();
  if (!(await env.DB.prepare("SELECT 1 FROM users WHERE email=?").bind(normalized).first())) return fail();

  // Per-email throttle across codes: 10 tries / 15 min. The per-code bound is
  // in verifyOtp, which counts every guess on the live code (5, then dead).
  // Hashed key: no PII at rest in the counter table.
  const rlKey = `otp_verify:${await hashToken(normalized)}`;
  if (await limited(env, rlKey, 10, 900)) {
    return new Response(JSON.stringify({ ok: false, error: "too_many_attempts" }), {
      status: 429,
      headers: { "content-type": "application/json" },
    });
  }

  const owner = await verifyOtp(env, email, code);
  if (!owner) return fail();

  let value: string;
  try {
    // Proof of mailbox possession. Bump ONLY provisional_epoch: evict the self-asserted
    // post-checkout (provisional) session, but leave this user's verified sessions on
    // other devices signed in. session_epoch (logout-everywhere) is untouched.
    await bumpProvisionalEpoch(env, owner.userId);
    // The sign-in consent line was shown before this verify: record provable agreement.
    await stampTosAccepted(env, owner.userId);
    const epoch = await currentEpoch(env, owner.userId);
    value = await createSession(owner.userId, epoch, env.SESSION_HMAC_SECRET, VERIFIED_SESSION_TTL_MS, "verified");
  } catch {
    // verifyOtp already burned the code; a D1 blip in the mint would otherwise strand
    // the (correct) code. Un-consume it so the user can retry the same code.
    await releaseOtp(env, email, code).catch(() => {});
    return new Response(JSON.stringify({ ok: false, error: "try_again" }), {
      status: 503,
      headers: { "content-type": "application/json" },
    });
  }

  // Clear the throttle on success; a failed clear only costs the user some headroom.
  await env.DB.prepare("DELETE FROM rate_limits WHERE key=?").bind(rlKey).run().catch(() => {});
  const maxAge = Math.floor(VERIFIED_SESSION_TTL_MS / 1000);
  return new Response(JSON.stringify({ ok: true }), {
    status: 200,
    headers: {
      "content-type": "application/json",
      "set-cookie": `__Host-session=${value}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${maxAge}`,
    },
  });
};
