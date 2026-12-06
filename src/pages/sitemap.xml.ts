import type { APIRoute } from "astro";

export const prerender = true;

// Hand-rolled sitemap: lists only the marketing/indexable surfaces. Vendor booth
// pages (stallco.de/<slug>) are deliberately excluded — they're customer pages, not
// content we want indexed. Keep this list in sync when adding a guide.
// Single canonical host (owner decision 2026-08-02).
const base = "https://stallco.de";
const updated = "2026-08-02";

const routes: { path: string; priority: string }[] = [
  { path: "/", priority: "1.0" },
  { path: "/new", priority: "0.9" },
  { path: "/oneshot", priority: "0.8" },
  { path: "/guides", priority: "0.7" },
  { path: "/guides/qr-code-for-craft-fair-booth", priority: "0.7" },
  { path: "/guides/update-qr-code-without-reprinting", priority: "0.7" },
  { path: "/guides/free-qr-code-that-doesnt-expire", priority: "0.7" },
  { path: "/guides/cheap-dynamic-qr-code-no-subscription", priority: "0.7" },
  { path: "/guides/linktree-alternative-for-market-vendors", priority: "0.7" },
  { path: "/guides/qr-code-menu-for-food-stand", priority: "0.7" },
  { path: "/guides/questions-vendors-ask", priority: "0.7" },
  { path: "/terms", priority: "0.3" },
  { path: "/privacy", priority: "0.3" },
  { path: "/acceptable-use", priority: "0.3" },
];

export const GET: APIRoute = () => {
  const urls = routes
    .map(
      (r) =>
        `  <url><loc>${base}${r.path}</loc><lastmod>${updated}</lastmod><priority>${r.priority}</priority></url>`
    )
    .join("\n");
  const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>\n`;
  return new Response(xml, {
    headers: { "content-type": "application/xml; charset=utf-8" },
  });
};
