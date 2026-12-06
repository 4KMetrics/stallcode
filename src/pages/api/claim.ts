import type { APIRoute } from "astro";
import { hashToken, createSession, bumpProvisionalEpoch, currentEpoch, stampTosAccepted, VERIFIED_SESSION_TTL_MS } from "../../lib/auth";
import { env } from "cloudflare:workers";

// token is hex from generateMagicToken, but escape defensively at the HTML boundary.
const escAttr = (s: string) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");

// Brand-consistent shell for the claim interstitial — this is a real vendor's FIRST
// StallCode screen after paying (the email's sign-in link), so it must not look like
// a naked browser-default page. Mirrors the app's dark glass aesthetic; self-contained
// inline CSS because this is an API route, not an Astro page with the shared Layout.
function page(body: string, status = 200): Response {
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>StallCode sign-in</title>
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<style>
body{font-family:'Outfit',system-ui,sans-serif;background:#142418;color:#f5f0e0;min-height:100vh;display:flex;align-items:center;justify-content:center;margin:0;padding:24px}
.card{background:#1e3628;border:1px solid rgba(245,240,224,.12);border-radius:20px;padding:40px 32px;max-width:26rem;width:100%;text-align:center}
.brand{font-weight:700;font-size:15px;letter-spacing:-.01em;color:#8a9488;margin-bottom:24px}
h1{font-size:24px;font-weight:700;line-height:1.2;letter-spacing:-.02em;margin:0 0 12px}
p{color:#8a9488;font-size:15px;line-height:1.6;margin:0 0 24px}
button{font-family:inherit;font-size:16px;font-weight:800;color:#142418;background:#d8a030;border:none;border-radius:12px;padding:14px 32px;cursor:pointer;width:100%}
button:hover{box-shadow:0 6px 20px rgba(216,160,48,.35)}
a{color:#f0c040;text-decoration:none}
</style></head>
<body><div class="card"><div class="brand">StallCode</div>${body}</div></body></html>`,
    { status, headers: { "content-type": "text/html; charset=utf-8" } }
  );
}

// GET is INERT. Email-security scanners (Outlook SafeLinks, Mimecast, corporate
// gateways) prefetch links with GET; the old handler deleted the token and bumped
// session_epoch on that prefetch, consuming the link and evicting the buyer's live
// paid session. So GET only renders a one-button form — the token is consumed and
// the session minted in POST, which scanners never submit.
export const GET: APIRoute = async ({ url }) => {
  const token = url.searchParams.get("token") ?? "";
  return page(`<h1>Sign in to your dashboard</h1>
<p>One click and you're in — edit your booth page anytime.</p>
<form method="post" action="/api/claim">
<input type="hidden" name="token" value="${escAttr(token)}">
<button type="submit">Sign in</button>
</form>`);
};

export const POST: APIRoute = async ({ request }) => {
  const form = await request.formData();
  const token = String(form.get("token") ?? "");
  const hash = await hashToken(token);

  // Atomic single-use: delete-and-return in one statement so two concurrent submits
  // can't both mint a session, and an expired/consumed/garbage token returns no row.
  // Scope to claim links only: /api/claim mints a full session, so a future
  // magic_link_tokens purpose (unsubscribe, email-change, …) must not be redeemable here.
  const row = await env.DB.prepare(
    "DELETE FROM magic_link_tokens WHERE token_hash=? AND purpose='claim_handoff' AND expires_at>? RETURNING user_id"
  ).bind(hash, Date.now()).first<{ user_id: string }>();

  if (!row) {
    return page(`<h1>This link no longer works</h1>
<p>It may have expired or already been used. <a href="/app">Go to StallCode</a> to sign in with a code instead.</p>`, 400);
  }

  // Submitting the form proves mailbox possession. Bump ONLY provisional_epoch: evict any
  // self-asserted post-checkout session, but leave this user's verified sessions on other
  // devices signed in. session_epoch (logout-everywhere) is untouched.
  await bumpProvisionalEpoch(env, row.user_id);
  // The sign-in consent line was shown before this submit: record provable agreement.
  await stampTosAccepted(env, row.user_id);
  const epoch = await currentEpoch(env, row.user_id);
  const cookie = await createSession(row.user_id, epoch, env.SESSION_HMAC_SECRET, VERIFIED_SESSION_TTL_MS, "verified");
  return new Response(null, {
    status: 302,
    headers: {
      location: "/app",
      "set-cookie": `__Host-session=${cookie}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${VERIFIED_SESSION_TTL_MS / 1000}`,
    },
  });
};
