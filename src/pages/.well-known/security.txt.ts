import type { APIRoute } from "astro";

export const prerender = true;

// RFC 9116 security.txt — how to report a vulnerability. Closes the Cloudflare
// Security Center "security.txt not configured" insight. The canonical record
// lives on the single StallCode origin. Expires is required by the spec; bump it
// on the yearly review.
const body = `Contact: mailto:contact@stallco.de
Expires: 2027-07-06T00:00:00.000Z
Preferred-Languages: en
Canonical: https://stallco.de/.well-known/security.txt
`;

export const GET: APIRoute = () =>
  new Response(body, { headers: { "content-type": "text/plain; charset=utf-8" } });
