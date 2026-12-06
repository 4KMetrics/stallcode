import type { APIRoute } from "astro";

export const prerender = true;

// Allow crawling of the marketing surfaces; keep crawlers out of the app/auth/api
// routes (dashboard, sign-in, JSON endpoints — no indexable content there).
// stallco.de is the only public origin.
const body = `User-agent: *
Allow: /
Disallow: /app
Disallow: /api/

Sitemap: https://stallco.de/sitemap.xml
`;

export const GET: APIRoute = () =>
  new Response(body, {
    headers: { "content-type": "text/plain; charset=utf-8" },
  });
