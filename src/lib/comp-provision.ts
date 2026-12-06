import { isUniqueViolation } from "./d1";
import { validateLinkBlock, kvPageKey, renderBoothHtml, type BoothBlob, type BoothLink } from "./render";
import { normalizeSlug, validateSlug, isSlugAvailable } from "./slug";

export interface CompShopInput {
  email: string;
  slug: string;
  name: string;
  tagline: string;
  links: { title: string; url: string }[];
}

// Far enough out that the (currently disabled) lifecycle never archives a comp shop.
const HUNDRED_YEARS_MS = 100 * 365 * 24 * 60 * 60 * 1000;

export async function provisionCompShop(env: Env, input: CompShopInput): Promise<{ userId: string; slug: string }> {
  const slug = normalizeSlug(input.slug);
  const v = validateSlug(slug);
  if (!v.ok) throw new Error(`invalid slug: ${v.reason ?? slug}`);

  if (!(await isSlugAvailable(env.DB, slug))) {
    throw new Error(`slug unavailable: ${slug}`);
  }

  // Validate + normalize every link block up-front (same rule as the links API /
  // provision) so a malformed row is rejected here, before any DB write — rather
  // than relying on renderBoothHtml to crash on it downstream.
  const normalized: BoothLink[] = [];
  for (const l of input.links) {
    const v = validateLinkBlock(l);
    if (!v.ok) throw new Error(`invalid link: ${v.error}`);
    normalized.push(v.block);
  }

  const now = Date.now();

  // Normalize like provisionFromCheckout — lowercasing users.email is load-bearing:
  // OTP/OAuth match lowercased and GDPR erasure keys on it, so a mixed-case comp
  // email here would lock the user out and silently miss on deletion.
  const email = input.email.trim().toLowerCase();

  const newUserId = crypto.randomUUID();
  await env.DB.prepare("INSERT OR IGNORE INTO users (id,email,created_at) VALUES (?,?,?)")
    .bind(newUserId, email, now).run();
  const userRow = await env.DB.prepare("SELECT id FROM users WHERE email=?")
    .bind(email).first<{ id: string }>();
  const userId = userRow!.id;

  const pageId = crypto.randomUUID();
  const stmts = [
    env.DB.prepare(
      `INSERT INTO booth_pages (id,user_id,slug,name,tagline,avatar_url,theme,status,expires_at,handoff_token,created_at,updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`
    ).bind(pageId, userId, slug, input.name, input.tagline, null, "default", "active", now + HUNDRED_YEARS_MS, null, now, now),
    ...normalized.map((l, i) =>
      env.DB.prepare("INSERT INTO link_blocks (id,page_id,type,position,payload,created_at) VALUES (?,?,?,?,?,?)")
        .bind(crypto.randomUUID(), pageId, l.type ?? "link", i, JSON.stringify(l), now)
    ),
  ];

  const blob: BoothBlob = {
    slug,
    name: input.name,
    tagline: input.tagline,
    avatarUrl: null,
    links: normalized,
    status: "active",
  };
  // Render before committing to D1 — if render throws, no DB rows are written.
  const html = renderBoothHtml(blob);

  try {
    await env.DB.batch(stmts);
  } catch (err) {
    if (isUniqueViolation(err)) {
      throw new Error(`slug unavailable: ${slug}`);
    }
    throw err;
  }

  await env.KV.put(kvPageKey(slug), html);

  return { userId, slug };
}
