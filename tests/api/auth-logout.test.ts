import { it, expect } from "vitest";

// The logout route needs no env (Astro v6 global `cloudflare:workers` env is used
// elsewhere, but logout just clears the cookie). Handlers are typed APIRoute, so
// the test context can be empty.
import { POST, GET } from "../../src/pages/api/auth/logout";

it("clears only the current session cookie and redirects to /app", async () => {
  const res = await POST({} as any);
  expect(res.status).toBe(302);
  expect(res.headers.get("location")).toBe("/app");
  const setCookie = res.headers.get("set-cookie") ?? "";
  expect(setCookie).toBe(
    "__Host-session=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0",
  );
});

it("exposes GET as an alias of POST", async () => {
  expect(GET).toBe(POST);
  const res = await GET({} as any);
  expect(res.status).toBe(302);
  expect(res.headers.get("set-cookie") ?? "").toMatch(/__Host-session=;.*Max-Age=0/);
});
