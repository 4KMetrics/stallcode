import type { APIRoute } from "astro";
import { env } from "cloudflare:workers";
import { ipLimited } from "../../../lib/rate-limit";
import { validatePngLogo, LogoUploadError, MAX_LOGO_BYTES, ONESHOT_LOGO_PREFIX } from "../../../lib/qr-logo";

// "My logo" (plan-feat-look-step.md Task 4): anonymous, pre-purchase upload — no
// account, no booth, so this is public + ipLimited rather than owner-scoped like
// /api/qr's logo upload. The client already transcoded ANY image type to PNG via
// canvas (founder directive 2026-07-19); the server trusts nothing about that and
// re-validates from raw bytes exactly like the dashboard path (validatePngLogo:
// magic-sniffed, size/dimension-capped, actually decoded). Quarantined in R2
// (env.QR_ASSETS) under a fresh uuid — never a client-suppliable key — so a
// request can never read or overwrite another upload.
// ponytail: no R2 lifecycle rule — an uploaded-then-abandoned logo lives forever.
// Add a TTL/cleanup pass if storage cost ever becomes worth the added complexity.
export const POST: APIRoute = async ({ request }) => {
  if (await ipLimited(env, request, "oneshot_logo", 10, 3600)) {
    return json({ error: "too many uploads — try again soon" }, 429);
  }

  // Content-Length is the cheap first net — advisory only (a client can omit or lie
  // about it), so it can't be the actual bound. Stream-cap the body itself (mirrors
  // theme-from-site.ts's fetchCapped): abort and refuse the instant bytes-read
  // exceeds the cap, so a hostile/unbounded body is never fully buffered — bounded
  // only by ipLimited above until this cancels it.
  const declared = parseInt(request.headers.get("content-length") ?? "0", 10);
  if (declared > MAX_LOGO_BYTES) return json({ error: "logo too large (max 512KB)" }, 413);

  if (!request.body) return json({ error: "empty upload" }, 400);
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let oversized = false;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > MAX_LOGO_BYTES) { oversized = true; break; }
    chunks.push(value);
  }
  await reader.cancel().catch(() => {});
  if (oversized) return json({ error: `logo too large (max ${MAX_LOGO_BYTES} bytes)` }, 400);

  const buf = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { buf.set(c, off); off += c.length; }

  let image;
  try {
    image = validatePngLogo(buf);
  } catch (e) {
    if (e instanceof LogoUploadError) return json({ error: e.message }, 400);
    throw e;
  }

  const key = `${ONESHOT_LOGO_PREFIX}${crypto.randomUUID()}.png`;
  await env.QR_ASSETS.put(key, buf);
  return json({ key, width: image.width, height: image.height }, 200);
};

function json(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
}
