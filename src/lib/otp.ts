import { sendOtpEmail } from "./email";

const TTL_MS = 15 * 60 * 1000;
const MAX_ATTEMPTS = 5;

async function sha256Hex(s: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function otpKey(email: string, code: string): Promise<string> {
  return sha256Hex(`${email.trim().toLowerCase()}:${code}`);
}

function sixDigits(): string {
  const n = crypto.getRandomValues(new Uint32Array(1))[0] % 1_000_000;
  return n.toString().padStart(6, "0");
}

// The live code at rest: AES-256-GCM under OTP_ENC_KEY (64-hex → 32-byte key),
// packed base64(12-byte iv || ciphertext). Encryption (not the lookup hash)
// exists ONLY so a resend can re-send the same code verbatim — a DB-only leak
// still reveals nothing, and anyone holding worker secrets already owns
// SESSION_HMAC_SECRET (can forge sessions outright), so no new trust assumption.
async function encKey(env: Env): Promise<CryptoKey> {
  const bytes = new Uint8Array(env.OTP_ENC_KEY.match(/../g)!.map((h) => parseInt(h, 16)));
  return crypto.subtle.importKey("raw", bytes, "AES-GCM", false, ["encrypt", "decrypt"]);
}

async function encryptCode(env: Env, code: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await encKey(env), new TextEncoder().encode(code)));
  const packed = new Uint8Array(iv.length + ct.length);
  packed.set(iv);
  packed.set(ct, iv.length);
  return btoa(String.fromCharCode(...packed));
}

async function decryptCode(env: Env, packed: string): Promise<string> {
  const raw = Uint8Array.from(atob(packed), (c) => c.charCodeAt(0));
  const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: raw.slice(0, 12) }, await encKey(env), raw.slice(12));
  return new TextDecoder().decode(pt);
}

/**
 * If a user with `email` exists, ensure exactly one live code and email it.
 * Idempotent resend (spec §1): if a live (unexpired, unused) code already
 * exists it is decrypted and re-sent verbatim with its remaining lifetime
 * unchanged; otherwise a fresh 6-digit code is minted, replacing any
 * expired/used/guessed-out/legacy row. Always returns void and silently no-ops for
 * unknown addresses — no account enumeration.
 */
export async function requestOtp(env: Env, email: string): Promise<void> {
  const user = await env.DB.prepare("SELECT id FROM users WHERE email=?")
    .bind(email.trim().toLowerCase())
    .first<{ id: string }>();
  if (!user) return; // silent — no enumeration
  // Idempotent resend (spec §1): one live code per user; a re-request re-sends
  // the SAME code with its remaining lifetime. The old delete-then-mint turned
  // a page reload into a lockout (the code in the inbox silently died).
  const live = await env.DB.prepare(
    "SELECT code_enc FROM otp_tokens WHERE user_id=? AND used_at IS NULL AND expires_at > ? AND attempts < ? AND code_enc IS NOT NULL"
  ).bind(user.id, Date.now(), MAX_ATTEMPTS).first<{ code_enc: string }>();
  if (live) {
    let code: string | null = null;
    try {
      code = await decryptCode(env, live.code_enc);
    } catch { /* key rotated / corrupt row — fall through and mint fresh */ }
    if (code !== null) {
      // A send failure here must propagate (same as the fresh-mint path below) so a
      // transient provider outage can't be mistaken for "row is bad" and fall through
      // to deleting a still-valid code that's already decrypted and correct.
      await sendOtpEmail(env, email, code);
      return;
    }
  }
  const code = sixDigits();
  const hash = await otpKey(email, code);
  // Replace everything (expired, used, legacy) — the fresh mint is the only live code.
  await env.DB.prepare("DELETE FROM otp_tokens WHERE user_id=?").bind(user.id).run();
  await env.DB.prepare(
    "INSERT OR REPLACE INTO otp_tokens (token_hash, user_id, expires_at, used_at, attempts, created_at, code_enc) VALUES (?,?,?,?,?,?,?)"
  ).bind(hash, user.id, Date.now() + TTL_MS, null, 0, Date.now(), await encryptCode(env, code)).run();
  await sendOtpEmail(env, email, code);
}

/**
 * Validate a code against the user's one live code. Every guess — right or
 * wrong — is counted on that row in a single atomic UPDATE before the compare,
 * so parallel guessing can't outrun the cap: after 5 guesses the code is dead
 * and {@link requestOtp} mints a fresh one. On success mark `used_at` and
 * return the userId. If the caller's session mint then fails, call
 * {@link releaseOtp} to un-consume the code so the user can retry it instead
 * of being stranded with a burned code.
 */
export async function verifyOtp(env: Env, email: string, code: string): Promise<{ userId: string } | null> {
  const user = await env.DB.prepare("SELECT id FROM users WHERE email=?")
    .bind(email.trim().toLowerCase())
    .first<{ id: string }>();
  if (!user) return null;
  const counted = await env.DB.prepare(
    "UPDATE otp_tokens SET attempts = attempts + 1 WHERE user_id=? AND used_at IS NULL AND expires_at > ? AND attempts < ? RETURNING token_hash"
  ).bind(user.id, Date.now(), MAX_ATTEMPTS).all<{ token_hash: string }>();
  const hash = await otpKey(email, code);
  if (!counted.results.some((r) => r.token_hash === hash)) return null;
  // `used_at IS NULL` again: of two parallel submissions of the right code, only one wins.
  const used = await env.DB.prepare(
    "UPDATE otp_tokens SET used_at=? WHERE token_hash=? AND used_at IS NULL RETURNING user_id"
  ).bind(Date.now(), hash).first<{ user_id: string }>();
  return used ? { userId: used.user_id } : null;
}

/**
 * Un-consume a code verifyOtp just burned, when the session mint afterward failed.
 * Refunds that attempt too — a server-side failure must not spend the user's guesses.
 */
export async function releaseOtp(env: Env, email: string, code: string): Promise<void> {
  const hash = await otpKey(email, code);
  await env.DB.prepare("UPDATE otp_tokens SET used_at=NULL, attempts = MAX(attempts - 1, 0) WHERE token_hash=?").bind(hash).run();
}
