const enc = new TextEncoder();

function toHex(buf: ArrayBuffer): string {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function generateMagicToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function hashToken(token: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", enc.encode(token));
  return toHex(digest);
}

export async function hmac(data: string, secret: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(data));
  return toHex(sig);
}

export function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// The one reader for the auth cookie. The `__Host-` prefix is a browser-enforced
// guard: browsers only accept a `__Host-`-named cookie when it was set with Secure,
// Path=/, and NO Domain attribute — so a sibling *.4km.ai host can't plant a shadow
// cookie (Domain=4km.ai) to fixate a session. Every route reads through this so the
// name lives in exactly one place.
export function readSessionCookie(request: Request): string | null {
  const m = (request.headers.get("cookie") ?? "").match(/(?:^|;\s*)__Host-session=([^;]+)/);
  return m ? m[1] : null;
}

export type SessionKind = "verified" | "provisional";

// Verified sessions last a market season (spec 2026-07-18-vendor-auth-simplify §2):
// sign-in is a rare, per-device event. Revocation is the epoch levers below, not
// cookie expiry. Provisional (post-checkout, self-asserted email) sessions stay
// 30 days — see checkout/return.ts.
export const VERIFIED_SESSION_TTL_MS = 180 * 24 * 60 * 60 * 1000;

// Session cookie formats (versioned by dot-part count so old cookies keep working):
//   V2 (current): "<userId>.<epoch>.<expiryMs>.<kind>.<hmac>"  — 5 parts
//   V1 (legacy):  "<userId>.<epoch>.<expiryMs>.<hmac>"          — 4 parts
// `kind` records how the session was proven:
//   - "verified"    = mailbox/OAuth possession proven; `epoch` is the user's session_epoch
//                     at mint time (the logout-everywhere / compromise lever).
//   - "provisional" = minted post-checkout from a SELF-ASSERTED email that was never
//                     verified (see checkout/return.ts); `epoch` is provisional_epoch, so
//                     the FIRST real sign-in can evict it while leaving verified sessions
//                     on other devices alive. WHY evictable: the checkout email is
//                     self-asserted — someone could pay with an address they don't own, so
//                     that session must never outlive a genuine proof-of-possession login.
// `kind` is inside the HMAC payload, so a provisional cookie can't be edited into a
// verified one (nor downgraded to a legacy verified cookie) without breaking the sig.
// Legacy V1 cookies (minted before the split) still resolve and are treated as "verified"
// with today's session_epoch semantics — existing sign-ins are NOT logged out.
// Assumption: userId is a UUID (no dots), so the dot-split stays unambiguous (YAGNI).
export async function createSession(
  userId: string, epoch: number, secret: string, ttlMs: number, kind: SessionKind = "verified"
): Promise<string> {
  const expiry = Date.now() + ttlMs;
  const payload = `${userId}.${epoch}.${expiry}.${kind}`;
  const sig = await hmac(payload, secret);
  return `${payload}.${sig}`;
}

// Stateless crypto check only (HMAC + expiry). Returns the claimed userId, epoch and
// kind; the epoch is checked against the DB by resolveSession, which is what routes call.
export async function verifySession(cookie: string, secret: string): Promise<{ userId: string; epoch: number; kind: SessionKind } | null> {
  const parts = cookie.split(".");
  // V2: kind carried as its own signed field.
  if (parts.length === 5) {
    const [userId, epochStr, expiryStr, kind, sig] = parts;
    if (kind !== "verified" && kind !== "provisional") return null;
    const expected = await hmac(`${userId}.${epochStr}.${expiryStr}.${kind}`, secret);
    if (!timingSafeEqual(sig, expected)) return null;
    const exp = Number(expiryStr);
    const epoch = Number(epochStr);
    if (!Number.isInteger(epoch) || !Number.isFinite(exp) || Date.now() > exp) return null;
    return { userId, epoch, kind };
  }
  // V1 legacy: pre-split cookie with no kind field — treat as verified (session_epoch).
  if (parts.length === 4) {
    const [userId, epochStr, expiryStr, sig] = parts;
    const expected = await hmac(`${userId}.${epochStr}.${expiryStr}`, secret);
    if (!timingSafeEqual(sig, expected)) return null;
    const exp = Number(expiryStr);
    const epoch = Number(epochStr);
    if (!Number.isInteger(epoch) || !Number.isFinite(exp) || Date.now() > exp) return null;
    return { userId, epoch, kind: "verified" };
  }
  return null;
}

// Full session resolution WITH revocation: valid signature, unexpired, AND the token's
// epoch is not behind the user's current epoch FOR ITS KIND — verified vs session_epoch,
// provisional vs provisional_epoch. This is what every authenticated route must call
// (not bare verifySession). A verified sign-in bumps only provisional_epoch (killing
// provisionals, sparing verified sessions); logout-everywhere bumps both.
export async function resolveSession(env: Env, cookie: string): Promise<{ userId: string } | null> {
  const s = await verifySession(cookie, env.SESSION_HMAC_SECRET);
  if (!s) return null;
  const row = await env.DB.prepare("SELECT session_epoch, provisional_epoch FROM users WHERE id=?")
    .bind(s.userId).first<{ session_epoch: number; provisional_epoch: number }>();
  if (!row) return null;
  const floor = s.kind === "provisional" ? row.provisional_epoch : row.session_epoch;
  if (s.epoch < floor) return null;
  return { userId: s.userId };
}

// The user's current session_epoch, to stamp a freshly minted VERIFIED session. A
// verified sign-in reads (not bumps) this, so sessions on other devices survive.
export async function currentEpoch(env: Env, userId: string): Promise<number> {
  const row = await env.DB.prepare("SELECT session_epoch FROM users WHERE id=?")
    .bind(userId).first<{ session_epoch: number }>();
  return row?.session_epoch ?? 0;
}

// The user's current provisional_epoch, to stamp a freshly minted PROVISIONAL (post-
// checkout) session. Any later verified sign-in bumps this, evicting the session.
export async function currentProvisionalEpoch(env: Env, userId: string): Promise<number> {
  const row = await env.DB.prepare("SELECT provisional_epoch FROM users WHERE id=?")
    .bind(userId).first<{ provisional_epoch: number }>();
  return row?.provisional_epoch ?? 0;
}

// Verified sign-in lever (OTP / Google / magic-link): bump ONLY provisional_epoch, which
// evicts the self-asserted post-checkout session while leaving this user's verified
// sessions on other devices signed in. session_epoch is deliberately untouched.
export async function bumpProvisionalEpoch(env: Env, userId: string): Promise<void> {
  await env.DB.prepare("UPDATE users SET provisional_epoch = provisional_epoch + 1 WHERE id=?").bind(userId).run();
}

// Logout-everywhere / account-compromise lever: bump BOTH epochs so EVERY session dies —
// verified ones (checked vs session_epoch) and provisional ones (checked vs
// provisional_epoch) alike. Returns the new session_epoch to stamp a fresh session.
export async function bumpSessionEpoch(env: Env, userId: string): Promise<number> {
  await env.DB.prepare(
    "UPDATE users SET session_epoch = session_epoch + 1, provisional_epoch = provisional_epoch + 1 WHERE id=?"
  ).bind(userId).run();
  return currentEpoch(env, userId);
}

// Provable ToS consent: stamp (epoch ms) the moment the user first agreed to the
// Terms, so the agreement can be evidenced if disputed. Called from every path that
// passed a consent line (checkout-publish + each sign-in). The IS NULL guard makes
// first-consent-wins — a later sign-in never overwrites the original agreement time.
// No-op for an unknown/absent userId (e.g. an OTP owner not yet persisted).
export async function stampTosAccepted(env: Env, userId: string): Promise<void> {
  await env.DB.prepare(
    "UPDATE users SET tos_accepted_at=? WHERE id=? AND tos_accepted_at IS NULL"
  ).bind(Date.now(), userId).run();
}
