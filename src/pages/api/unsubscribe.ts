import type { APIRoute } from "astro";
import { env } from "cloudflare:workers";
import { hmac, timingSafeEqual } from "../../lib/auth";
import { supportAddress } from "../../lib/email";

// Marketing-email opt-out (monthly scan report, pre-renewal reminder), linked from
// those emails and their List-Unsubscribe headers. Authenticated by an HMAC over the
// user id so the link can't be forged for other users. Transactional email (OTP,
// claim, lapse notice) is never affected.
//
// GET  — human clicking the footer link: shows a confirmation page without writing.
// POST — RFC 8058 one-click (providers send `List-Unsubscribe=One-Click`) opts out;
//        confirmation submits the opt-out, while action=resubscribe opts back in.

function styledPage(title: string, bodyHtml: string, status = 200): Response {
  return new Response(
    `<!doctype html><meta charset="utf-8"><title>${title}</title>
<body style="font-family:system-ui;max-width:32rem;margin:4rem auto;padding:0 1rem">
${bodyHtml}
</body>`,
    { status, headers: { "content-type": "text/html; charset=utf-8" } }
  );
}

// A bad/rotated signature used to return bare "bad signature" text — users believed
// they had unsubscribed, kept getting mail, and hit "report spam". Give them a route back.
function errorPage(status: number): Response {
  // Must never throw — this page IS the user's recourse. Fall back to plain "reply to
  // any email" if EMAIL_FROM is somehow unset rather than 500ing on supportAddress.
  const support = env.EMAIL_FROM ? supportAddress(env) : "";
  const contact = support
    ? `write to <a href="mailto:${support}">${support}</a>`
    : `reply to any StallCode email`;
  return styledPage(
    "This link no longer works",
    `<h1>This link no longer works</h1>
<p>It may have expired. To update your email preferences, ${contact} and we'll sort it out by hand.</p>`,
    status
  );
}

async function authUser(url: URL): Promise<string | null> {
  const userId = url.searchParams.get("u") ?? "";
  const sig = url.searchParams.get("sig") ?? "";
  if (!userId || !sig) return null;
  const expected = await hmac(userId, env.SESSION_HMAC_SECRET);
  return timingSafeEqual(sig, expected) ? userId : null;
}

function unsubscribedPage(u: string, sig: string): Response {
  return styledPage(
    "Unsubscribed",
    `<h1>You're unsubscribed</h1>
<p>No more monthly scan reports. You'll still get essential account email —
sign-in codes, receipts, a heads-up before any annual renewal charge, and a
notice if your page lapses.</p>
<p>Changed your mind?</p>
<form method="post" action="/api/unsubscribe?u=${encodeURIComponent(u)}&sig=${encodeURIComponent(sig)}">
  <input type="hidden" name="action" value="resubscribe">
  <button type="submit" style="font-size:1rem;padding:0.5rem 1rem;cursor:pointer">Resubscribe</button>
</form>`
  );
}

function unsubscribeConfirmationPage(u: string, sig: string): Response {
  return styledPage(
    "Unsubscribe",
    `<h1>Unsubscribe from monthly scan reports?</h1>
<p>You'll still get essential account emails.</p>
<form method="post" action="/api/unsubscribe?u=${encodeURIComponent(u)}&amp;sig=${encodeURIComponent(sig)}">
  <button type="submit" style="font-size:1rem;padding:0.5rem 1rem;cursor:pointer">Unsubscribe</button>
</form>`
  );
}

function resubscribedPage(): Response {
  return styledPage(
    "Resubscribed",
    `<h1>You're resubscribed</h1>
<p>Monthly scan reports are switched back on. You can unsubscribe again anytime from
the link at the bottom of those emails.</p>`
  );
}

async function setOptOut(userId: string, value: 0 | 1): Promise<void> {
  await env.DB.prepare("UPDATE users SET email_opt_out=? WHERE id=?").bind(value, userId).run();
}

export const GET: APIRoute = async ({ url }) => {
  const userId = await authUser(url);
  if (!userId) return errorPage(url.searchParams.get("u") && url.searchParams.get("sig") ? 403 : 400);
  return unsubscribeConfirmationPage(url.searchParams.get("u")!, url.searchParams.get("sig")!);
};

export const POST: APIRoute = async ({ url, request }) => {
  const userId = await authUser(url);
  if (!userId) return errorPage(url.searchParams.get("u") && url.searchParams.get("sig") ? 403 : 400);
  // Default POST (incl. RFC 8058 `List-Unsubscribe=One-Click`) opts out; only the
  // explicit Resubscribe button opts back in.
  const form = await request.formData().catch(() => null);
  if (form?.get("action") === "resubscribe") {
    await setOptOut(userId, 0);
    return resubscribedPage();
  }
  await setOptOut(userId, 1);
  return unsubscribedPage(url.searchParams.get("u")!, url.searchParams.get("sig")!);
};
