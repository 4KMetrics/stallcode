import type { APIRoute } from "astro";
import { env } from "cloudflare:workers";
import { validateLinkBlock } from "../lib/render";
import { normalizeSlug, validateSlug } from "../lib/slug";
import { formatVCard } from "../lib/vcard";

type ContactRow = {
  name: string;
  status: string;
  payload: string;
};

function notFound(): Response {
  return new Response("Not found", { status: 404 });
}

export const GET: APIRoute = async ({ params }) => {
  const slug = normalizeSlug(params.slug ?? "");
  if (!validateSlug(slug).ok) return notFound();

  const row = await env.DB.prepare(
    `SELECT p.name, p.status, l.payload
     FROM booth_pages p
     JOIN link_blocks l ON l.page_id = p.id AND l.type = 'contact'
     WHERE p.slug = ?
     LIMIT 1`,
  ).bind(slug).first<ContactRow>();
  if (!row || (row.status !== "active" && row.status !== "read_only")) {
    return notFound();
  }

  let payload: unknown;
  try {
    payload = JSON.parse(row.payload);
  } catch {
    return notFound();
  }
  const validated = validateLinkBlock(payload);
  if (!validated.ok || validated.block.type !== "contact" || !validated.block.name) {
    return notFound();
  }

  const body = formatVCard({
    name: validated.block.name,
    ...(validated.block.phone ? { phone: validated.block.phone } : {}),
    ...(validated.block.email ? { email: validated.block.email } : {}),
    ...(validated.block.website ? { website: validated.block.website } : {}),
  }, row.name);

  return new Response(body, {
    headers: {
      "content-type": "text/vcard; charset=utf-8",
      "content-disposition": `attachment; filename="${slug}.vcf"`,
      "cache-control": "no-store",
      "x-robots-tag": "noindex, noarchive",
    },
  });
};
