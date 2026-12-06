import type { APIRoute } from "astro";
import { env } from "cloudflare:workers";
import { ownerFromCheckoutSession } from "../../lib/checkout-session";
import { createSession, currentProvisionalEpoch } from "../../lib/auth";
import { ipLimited } from "../../lib/rate-limit";

const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

const pending = () => new Response(null, { status: 302, headers: { location: "/app?claimed=pending" } });

export const GET: APIRoute = async ({ url, request }) => {
  const sessionId = url.searchParams.get("session_id") ?? "";
  // Every lookup is an unauthenticated Stripe API call for whatever id the
  // caller supplies. Bound it per IP so the route cannot be used to burn the
  // account's Stripe rate limit; a real buyer lands here once per checkout.
  if (await ipLimited(env, request, "cs_lookup", 30)) return pending();
  // Inline provisioning (D1/KV writes inside ownerFromCheckoutSession) can throw at the
  // worst possible moment — right after the customer paid. The webhook still provisions
  // and emails the claim link, so degrade to the pending dashboard, never a raw 500.
  let owner: { userId: string } | null = null;
  try {
    owner = await ownerFromCheckoutSession(env, sessionId);
  } catch {
    owner = null;
  }
  if (!owner) {
    // Webhook may not have run yet, or unpaid/invalid. Land them on the
    // dashboard, which shows the "setting up / check your email" state.
    return pending();
  }

  // Provisional instant session from a SELF-ASSERTED checkout email (never verified).
  // Stamp the current provisional_epoch and mint kind='provisional' so the first real
  // sign-in (OTP / Google / claim) evicts it — the buyer could have paid with an address
  // they don't own, so this session must never outlive a proof-of-possession login.
  const epoch = await currentProvisionalEpoch(env, owner.userId);
  const value = await createSession(owner.userId, epoch, env.SESSION_HMAC_SECRET, SESSION_TTL_MS, "provisional");
  return new Response(null, {
    status: 302,
    headers: {
      location: "/app?welcome=1",
      "set-cookie": `__Host-session=${value}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${SESSION_TTL_MS / 1000}`,
    },
  });
};
