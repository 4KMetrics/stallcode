import type { APIRoute } from "astro";
import { env } from "cloudflare:workers";
import { provisionCompShop, type CompShopInput } from "../../../lib/comp-provision";
import { generateMagicToken, hashToken, timingSafeEqual } from "../../../lib/auth";

const CLAIM_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export const POST: APIRoute = async ({ request }) => {
  const auth = request.headers.get("authorization") ?? "";
  if (!env.ADMIN_SECRET || !timingSafeEqual(auth, `Bearer ${env.ADMIN_SECRET}`)) {
    return new Response("unauthorized", { status: 401 });
  }

  let body: Partial<CompShopInput>;
  try { body = await request.json() as Partial<CompShopInput>; }
  catch { return Response.json({ error: "invalid request" }, { status: 400 }); }

  if (!body.email || !body.slug || !body.name) {
    return Response.json({ error: "email, slug, name required" }, { status: 400 });
  }

  if (typeof body.name !== "string" || (body.tagline != null && typeof body.tagline !== "string")) {
    return Response.json({ error: "name/tagline must be strings" }, { status: 400 });
  }

  const links = body.links ?? [];
  if (!Array.isArray(links) || !links.every(l => l && typeof l.title === "string" && typeof l.url === "string")) {
    return Response.json({ error: "links must be an array of {title:string,url:string}" }, { status: 400 });
  }

  const input: CompShopInput = {
    email: body.email, slug: body.slug, name: body.name,
    tagline: body.tagline ?? "", links: links.slice(0, 10),
  };

  let result: { userId: string; slug: string };
  try { result = await provisionCompShop(env, input); }
  catch (e) { return Response.json({ error: String(e instanceof Error ? e.message : e) }, { status: 409 }); }

  let token: string;
  try {
    token = generateMagicToken();
    const now = Date.now();
    await env.DB.prepare(
      "INSERT INTO magic_link_tokens (token_hash,user_id,purpose,expires_at,created_at) VALUES (?,?,?,?,?)"
    ).bind(await hashToken(token), result.userId, "claim_handoff", now + CLAIM_TTL_MS, now).run();
  } catch (e) {
    return Response.json({ ok: false, slug: result.slug, error: "shop created but claim link mint failed; re-mint separately" }, { status: 500 });
  }

  return Response.json({
    ok: true,
    slug: result.slug,
    url: `${env.PUBLIC_SITE_URL}/${result.slug}`,
    claimUrl: `${env.PUBLIC_SITE_URL}/api/claim?token=${token}`,
  });
};
