import type { APIRoute } from "astro";
import { validateSlug, normalizeSlug, isSlugAvailable } from "../../lib/slug";
import { validateLinkBlocks } from "../../lib/render";
import { createBoothCheckout, stripeClient } from "../../lib/stripe";
import { isUniqueViolation } from "../../lib/d1";
import { ipLimited } from "../../lib/rate-limit";
import { targetUrl } from "../../lib/qr";
import { validateQrLook } from "../../lib/qr-look";
import { env } from "cloudflare:workers";

const HOLD_MS = 31 * 60 * 1000; // Stripe checkout window
// Reservation outlives the session by this buffer so a payment landing just before the
// deadline (with a delayed webhook) can't have its slug freed by a time-based path.
const RESV_BUFFER_MS = 5 * 60 * 1000;

export const POST: APIRoute = async ({ request }) => {

  // 32KB cap, mirroring /api/preview: without it a junk multi-MB snapshot
  // rides into the KV handoff blob (docs/cost-bounds.md).
  const MAX_BODY = 32 * 1024;
  const declared = parseInt(request.headers.get("content-length") ?? "0", 10);
  if (declared > MAX_BODY) {
    return new Response(JSON.stringify({ error: "request too large" }), { status: 413 });
  }
  let body: { slug?: string; snapshot?: unknown; plan?: string };
  try {
    const raw = await request.text();
    if (raw.length > MAX_BODY) {
      return new Response(JSON.stringify({ error: "request too large" }), { status: 413 });
    }
    body = JSON.parse(raw) as { slug?: string; snapshot?: unknown; plan?: string };
  } catch {
    return new Response(JSON.stringify({ error: "invalid request" }), { status: 400 });
  }

  if (typeof body.snapshot !== "object" || body.snapshot === null) {
    return new Response(JSON.stringify({ error: "invalid request" }), { status: 400 });
  }
  if (!env.PUBLIC_SITE_URL) return new Response(JSON.stringify({ error: "server misconfigured" }), { status: 500 });

  // Validate each link block (plain links AND payment handles) up-front so the
  // builder shows a specific reason before the Stripe redirect. Provision re-runs
  // the same validator when it writes rows, so a crafted handoff can't slip past.
  const snapshot = body.snapshot as { links?: unknown[]; qrStyle?: unknown; qrDark?: unknown; qrLight?: unknown; qrLogoKey?: unknown };
  const snapLinks = snapshot.links;
  if (Array.isArray(snapLinks)) {
    const validated = validateLinkBlocks(snapLinks, "strict");
    if (validated.error) {
      return new Response(JSON.stringify({ error: validated.error }), { status: 400 });
    }
    snapshot.links = validated.blocks;
  }

  const slug = normalizeSlug(body.slug ?? "");

  const valid = validateSlug(slug);
  if (!valid.ok) return new Response(JSON.stringify({ error: valid.reason }), { status: 400 });
  if (!(await isSlugAvailable(env.DB, slug))) {
    return new Response(JSON.stringify({ error: "slug taken" }), { status: 409 });
  }

  // Cheap per-IP abuse cap: 10 publishes/hour. Each publish holds a slug + mints a
  // Stripe session for free, so an open endpoint is scriptable to squat names. Key on
  // a hash (no raw-IP PII at rest) and fail-open — a D1 hiccup must never block a buyer.
  if (await ipLimited(env, request, "publish", 10)) {
    return new Response(JSON.stringify({ error: "Too many publishes — try again in an hour." }), { status: 429 });
  }

  // FOUNDER INVARIANT (plan-feat-look-step.md Task 5): "Your look" (WIZARD LOOK
  // STEP) rides the publish payload as qrStyle/qrDark/qrLight/qrLogoKey on the
  // snapshot — validated with the SAME gate /api/oneshot/checkout.ts uses (mirrored
  // in lib/qr-look.ts), against the booth's OWN printed target (stallco.de/<slug>),
  // BEFORE a slug is ever held or a Stripe session minted. A booth can never go
  // live with an unscannable look. The validated (not raw) fields are what get
  // stored in the KV handoff blob, so provision.ts never has to re-derive them.
  const hasLookInput = snapshot.qrStyle !== undefined || snapshot.qrDark !== undefined
    || snapshot.qrLight !== undefined || snapshot.qrLogoKey !== undefined;
  if (hasLookInput) {
    const look = await validateQrLook(env, targetUrl(env.PUBLIC_SITE_URL, slug), {
      style: snapshot.qrStyle, dark: snapshot.qrDark, light: snapshot.qrLight, logoKey: snapshot.qrLogoKey,
    });
    if (!look.ok) return new Response(JSON.stringify({ error: look.error }), { status: 400 });
    snapshot.qrStyle = look.qrStyle;
    snapshot.qrDark = look.qrDark;
    snapshot.qrLight = look.qrLight;
    snapshot.qrLogoKey = look.qrLogoKey;
  }

  const handoffToken = crypto.randomUUID();
  await env.KV.put(`handoff:${handoffToken}`, JSON.stringify(snapshot), { expirationTtl: 86400 });

  // The Stripe session dies at `sessionUntil` (31 min); the slug reservation frees a few
  // minutes later at `holdUntil`. Decoupling them by RESV_BUFFER_MS guarantees any time-based
  // release (the passive isSlugAvailable check + the pre-insert DELETE below) runs only after
  // the session is provably dead — so a payment made seconds before the deadline can't have its
  // slug snatched while its webhook is still in flight. The paid_unfulfilled/ops-watch backstop
  // covers anything that still slips.
  // 31 min, not 30: Stripe rejects expires_at under 30 min from creation, so we
  // sit just above the floor to survive request latency.
  const now = Date.now();
  const sessionUntil = now + HOLD_MS;
  const holdUntil = sessionUntil + RESV_BUFFER_MS;

  // Create the Stripe session FIRST so its id can be stored on the reservation.
  const plan = body.plan === "yearly" ? "yearly" : "monthly";
  const session = await createBoothCheckout(env, slug, handoffToken, plan, Math.floor(sessionUntil / 1000));

  // Time-based expiry release; Plan 4 replaces this with a Stripe-verified cleanup Worker
  // that confirms the session is actually unpaid before freeing (avoids freeing a paid-but-webhook-delayed slug).
  // Remove any expired reservation for this slug so the PK-collision doesn't block the INSERT below.
  await env.DB.prepare(
    "DELETE FROM slug_reservations WHERE slug = ? AND expires_at < ?"
  ).bind(slug, now).run();

  // Race lost between availability check and insert; expire the orphaned session
  // and 409. Two ways to lose: the conditional INSERT sees a page/tombstone
  // (changes===0), OR a concurrent LIVE reservation collides on the slug PRIMARY
  // KEY (D1 throws UNIQUE — the WHERE NOT EXISTS doesn't cover slug_reservations).
  const slugTaken = async () => {
    await stripeClient(env).checkout.sessions.expire(session.id).catch(() => {});
    return new Response(JSON.stringify({ error: "slug taken" }), { status: 409 });
  };

  // Conditional reservation INSERT: guards against active pages AND tombstones in one statement.
  let result;
  try {
    result = await env.DB.prepare(
      `INSERT INTO slug_reservations (slug,handoff_token,stripe_session_id,expires_at,created_at)
       SELECT ?1, ?2, ?3, ?4, ?5
       WHERE NOT EXISTS (SELECT 1 FROM booth_pages WHERE slug = ?1)
         AND NOT EXISTS (SELECT 1 FROM slug_tombstones WHERE slug = ?1)`
    ).bind(slug, handoffToken, session.id, holdUntil, now).run();
  } catch (e) {
    if (isUniqueViolation(e)) return slugTaken();
    throw e;
  }

  if (result.meta.changes === 0) return slugTaken();

  return Response.json({ checkoutUrl: session.url });
};
