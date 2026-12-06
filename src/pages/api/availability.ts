import type { APIRoute } from "astro";
import { validateSlug, isSlugAvailable, normalizeSlug } from "../../lib/slug";
import { env } from "cloudflare:workers";

export const GET: APIRoute = async ({ url }) => {
  const raw = url.searchParams.get("slug") ?? "";
  const valid = validateSlug(raw);
  if (!valid.ok) {
    return Response.json({ available: false, reason: valid.reason });
  }
  const available = await isSlugAvailable(env.DB, normalizeSlug(raw));
  return Response.json({
    available,
    reason: available ? null : "That name is already taken.",
  });
};
