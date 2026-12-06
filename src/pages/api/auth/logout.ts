import type { APIRoute } from "astro";

// Clears the stateless session cookie and returns to the dashboard. No env
// needed — sessions are HMAC cookies, so logout is just an expired Set-Cookie.
export const POST: APIRoute = async () => {
  const h = new Headers({ location: "/app" });
  // Current cookie. `__Host-`-prefixed clears must themselves be Secure + Path=/.
  h.append("set-cookie", "__Host-session=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0");
  return new Response(null, { status: 302, headers: h });
};

export const GET = POST;
