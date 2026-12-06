import { Resend } from "resend";
import { renderQrPng } from "./qr-png";
import { renderQrPdf } from "./qr-pdf";
import { targetUrl } from "./qr";
import { getStyle, isFreeStyle, customStyle, isValidQrColorPair, type QrStyle } from "./styles";
import { decodeMatchesStyle, decodeMatchesStyleWithLogo } from "./print-qa";
import { validatePngLogo, ONESHOT_LOGO_AREA, type RgbaImage } from "./qr-logo";
import { emit } from "./telemetry";
import type { SavedQrLook } from "./qr-look";

const PLAIN_QR_LOOK: SavedQrLook = {
  qrStyle: null,
  qrDark: null,
  qrLight: null,
  qrLogoKey: null,
};

function savedStyle(look: SavedQrLook): QrStyle | undefined {
  if (look.qrLogoKey) throw new Error("saved logo delivery requires the branded renderer");
  if (look.qrDark !== null || look.qrLight !== null) {
    if (!isValidQrColorPair(look.qrDark, look.qrLight)) throw new Error("invalid saved QR color pair");
    return customStyle(look.qrDark!, look.qrLight!);
  }
  if (!look.qrStyle) return undefined;
  const style = getStyle(look.qrStyle);
  if (style.id !== look.qrStyle) throw new Error("invalid saved QR style");
  return style;
}

function siteOrigin(env: Env): string {
  const url = new URL(env.PUBLIC_SITE_URL);
  if (url.protocol !== "https:") throw new Error("PUBLIC_SITE_URL must use https");
  return url.origin;
}

function siteHost(env: Env): string {
  return new URL(siteOrigin(env)).host;
}

// Uint8Array → base64 for Resend's attachment `content` (Workers has no Buffer).
// Chunked so a big PNG can't blow the argument-count limit of String.fromCharCode.
function toBase64(bytes: Uint8Array): string {
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

// "StallCode <hello@stallco.de>" → "hello@stallco.de". Every outbound email is
// reply-able to a monitored inbox — a vendor stuck at their stall must have a
// human to reach (whole-product trust, not just deliverability hygiene).
export function supportAddress(env: Env): string {
  return env.EMAIL_FROM.match(/<(.+)>/)?.[1] ?? env.EMAIL_FROM;
}

// `renewable=false` is the self-cancel confirmation: the vendor chose to leave, so
// drop the "renew to keep it live" push (a false promise anyway — there's no rebind
// flow) and just point them at the dashboard.
export async function sendRenewalEmail(env: Env, to: string, slug: string, stageMessage: string, renewUrl: string, renewable = true): Promise<void> {
  const resend = new Resend(env.RESEND_API_KEY);
  const host = siteHost(env);
  const cta = renewable
    ? `<p><a href="${renewUrl}">Open your dashboard to renew</a> and keep it live.</p>`
    : `<p>You can <a href="${renewUrl}">open your dashboard</a> anytime — your page stays viewable until it's archived.</p>`;
  await resend.emails.send({
    from: env.EMAIL_FROM,
    to,
    replyTo: supportAddress(env),
    subject: `Your booth page (${host}/${slug}) — ${stageMessage}`,
    html: `<p>Your booth page <strong>${host}/${slug}</strong> ${stageMessage}.</p>
${cta}
<p>Questions? Just reply to this email.</p>`,
  });
}

// 7-day heads-up before a yearly auto-renewal charges the card. Seasonal vendors
// forget an annual sub exists; a silent $50 charge a year later reads as fraud and
// becomes a dispute. The notice doubles as a value reminder and routes cancellation
// to the portal instead of the card issuer.
export async function sendPreRenewalEmail(env: Env, to: string, slug: string, amountCents: number, manageUrl: string, unsubscribeUrl: string): Promise<void> {
  const resend = new Resend(env.RESEND_API_KEY);
  const host = siteHost(env);
  const amount = `$${(amountCents / 100).toFixed(amountCents % 100 === 0 ? 0 : 2)}`;
  await resend.emails.send({
    from: env.EMAIL_FROM,
    to,
    replyTo: supportAddress(env),
    subject: `Your StallCode page renews in 7 days (${amount}/year)`,
    headers: { "List-Unsubscribe": `<${unsubscribeUrl}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" },
    text: `Your booth page ${host}/${slug} renews automatically in about 7 days for ${amount}.

Nothing to do if you want to keep it live — your QR code keeps working as-is.

Want to cancel or switch plans? Manage billing here: ${manageUrl}

Questions? Just reply to this email.
Stop reminder emails: ${unsubscribeUrl}`,
    html: `<p>Your booth page <strong>${host}/${slug}</strong> renews automatically in about 7 days for <strong>${amount}</strong>.</p>
<p>Nothing to do if you want to keep it live — your QR code keeps working as-is.</p>
<p><a href="${manageUrl}">Manage billing</a> to cancel or switch plans. Questions? Just reply to this email.</p>
<p style="color:#888;font-size:12px"><a href="${unsubscribeUrl}">Stop reminder emails</a></p>`,
  });
}

// `accountCreated` gates the sign-in copy: a brand-new account got the instant-login
// grant ("already signed in on the pay device"), but a buyer whose email ALREADY had
// an account landed on claimed=pending and is NOT signed in — for them the claim link
// is the primary "sign in here" action, not a backup, so the false-branch copy drops
// the misleading "no action needed" line.
export async function sendClaimEmail(
  env: Env,
  to: string,
  slug: string,
  claimUrl: string,
  accountCreated = true,
  qrLook: SavedQrLook = PLAIN_QR_LOOK,
): Promise<void> {
  const resend = new Resend(env.RESEND_API_KEY);
  const host = siteHost(env);
  const page = `${host}/${slug}`;
  const target = targetUrl(env.PUBLIC_SITE_URL, slug);
  // Remote <img> renders in Gmail without cid complexity on the canonical origin.
  const appHost = siteOrigin(env);
  const imgSrc = `${appHost}/api/qr?slug=${encodeURIComponent(slug)}&format=png&size=4`;

  // The just-live vendor's QR, generated in-worker so the claim email is one click
  // from a printable code (inline img + PNG/PDF attachments). Generation failure must
  // NOT kill this money-path email → send without attachments and leave a trace.
  let attachments: { filename: string; content: string; contentType: string }[] | undefined;
  let qrReady = false;
  try {
    let logoImage: RgbaImage | undefined;
    if (qrLook.qrLogoKey) {
      const obj = await env.QR_ASSETS.get(qrLook.qrLogoKey);
      if (!obj) throw new Error("saved QR logo is missing");
      logoImage = validatePngLogo(new Uint8Array(await obj.arrayBuffer()));
      if (!decodeMatchesStyleWithLogo(target, undefined, logoImage, ONESHOT_LOGO_AREA)) {
        throw new Error("saved QR logo failed the delivery decode gate");
      }
    }
    const style = logoImage ? undefined : savedStyle(qrLook);
    const logo = logoImage ? { image: logoImage, areaFraction: ONESHOT_LOGO_AREA } : undefined;
    const [png, pdf] = await Promise.all([
      renderQrPng(target, 4, style, logo),
      renderQrPdf(target, { sizeInches: 4, label: "framed", style, logo }),
    ]);
    attachments = [
      { filename: `stallcode-qr-${slug}-4in.png`, content: toBase64(png), contentType: "image/png" },
      { filename: `stallcode-qr-${slug}-4in.pdf`, content: toBase64(pdf), contentType: "application/pdf" },
    ];
    qrReady = true;
  } catch (e) {
    emit(env, undefined, { event_type: "email", outcome: "qr_attach_failed", kind: "claim", slug, error: String(e) });
  }

  const attachNote = attachments
    ? `Attached: your QR as a print-ready PNG and a framed 4" PDF — print either and pin it at your stall.\n\n`
    : "";
  const inlineQr = qrReady
    ? `<p><img src="${imgSrc}" alt="QR code for ${page}" width="180" height="180" style="display:block;border:0"/><br><em>Print this code — it scans to ${page}</em></p>`
    : "";

  const signInIntroText = accountCreated
    ? `You're already signed in to edit it on the device you paid on — no action needed there.`
    : `You already have a StallCode account, so we didn't sign you in automatically on the device you paid on.`;
  const claimLineText = accountCreated
    ? `Keep this email as a backup: if you ever need to get back into your dashboard from another device, open this link:`
    : `Sign in here to claim and edit your page:`;
  const signInIntroHtml = accountCreated
    ? `<p>You're <strong>already signed in</strong> to edit it on the device you paid on — no action needed there.</p>`
    : `<p>You already have a StallCode account, so we didn't sign you in automatically on the device you paid on.</p>`;
  const claimLineHtml = accountCreated
    ? `<p>Keep this email as a backup: if you ever need to get back into your dashboard from <strong>another device</strong>, <a href="${claimUrl}">use this link to sign in</a>.</p>`
    : `<p><a href="${claimUrl}">Sign in here to claim and edit your page</a>.</p>`;

  await resend.emails.send({
    from: env.EMAIL_FROM,
    to,
    replyTo: supportAddress(env),
    subject: accountCreated ? "Your StallCode backup sign-in link" : "Sign in to claim your StallCode page",
    text: `Your booth page ${page} is live.

${signInIntroText}

${attachNote}${claimLineText}
${claimUrl}

This link is valid for 7 days. If you didn't buy this, you can ignore this email.

Questions? Just reply to this email.`,
    html: `<p>Your booth page <strong>${page}</strong> is live.</p>
${signInIntroHtml}
${inlineQr}
${claimLineHtml}
<p>This link is valid for 7 days. If you didn't buy this, you can ignore this email.</p>
<p>Questions? Just reply to this email.</p>`,
    ...(attachments ? { attachments } : {}),
  });
}

// One-shot QR delivery (TASK #27). The buyer paid once for a STATIC QR of their OWN url —
// no hosted page, nothing of ours in the loop after this. Reuses the claim email's QR
// machinery (inline img + PNG/PDF attachments), but encodes the BUYER's url, not a slug.
// `manageUrl` is the /oneshot/done page (session_id is the bearer credential) where they can
// re-download and grab the SVG. Always carries the booth upsell: the one thing this QR can
// never do is change where it points — that's what a booth is for.
export async function sendOneShotEmail(
  env: Env, to: string, targetUrl: string, manageUrl: string, styleId?: string,
  // LOOK PERSISTENCE (Task 3 fix, founder-directed): the buyer's colors flow into the
  // email exactly like every other delivery surface. Precedence logo > custom pair >
  // style_id > plain — same order as /api/oneshot/qr's paid path.
  colors?: { dark: string; light: string },
  // "My logo" (Task 4 UI): R2 key (oneshot-pending/<uuid>.png), already verified +
  // decode-gated at checkout. Re-verified here anyway (defense in depth, same
  // posture as the color pair above) — an R2 object can vanish between purchase
  // and delivery even though nothing here deletes it today.
  logoKey?: string
): Promise<void> {
  const resend = new Resend(env.RESEND_API_KEY);
  const appHost = siteOrigin(env);

  // Logo always renders on plain — precedence logo > custom pair > style_id > plain
  // (checkout.ts already enforces this at purchase time; mirrored here so a stale/
  // tampered colors arg can never ride alongside a real logo purchase).
  let logoImage: RgbaImage | undefined;
  let logoFailed = false;
  if (logoKey) {
    try {
      const obj = await env.QR_ASSETS.get(logoKey);
      if (!obj) throw new Error("saved QR logo is missing");
      logoImage = validatePngLogo(new Uint8Array(await obj.arrayBuffer()));
      if (!decodeMatchesStyleWithLogo(targetUrl, undefined, logoImage, ONESHOT_LOGO_AREA)) {
        throw new Error("saved QR logo failed the delivery decode gate");
      }
    } catch (e) {
      logoImage = undefined;
      logoFailed = true;
      emit(env, undefined, { event_type: "email", outcome: "qr_logo_delivery_failed", kind: "one_shot", error: String(e) });
    }
  }

  let style: QrStyle | undefined;
  if (logoKey) {
    style = undefined; // plain beneath the logo
  } else if (colors && isValidQrColorPair(colors.dark, colors.light)) {
    style = customStyle(colors.dark, colors.light);
  } else if (styleId && !isFreeStyle(styleId)) {
    style = getStyle(styleId);
  }
  // plain (or absent/invalid) stays byte-identical to before: style === undefined.

  // Re-verify the decode gate here too — "fulfillment re-verifies at delivery" applies
  // to the email exactly like /api/oneshot/qr's paid path and the booth render path.
  // Should be unreachable (checkout + the webhook's own copy already gate this pair/
  // style) — but an email can't 422, so on failure: skip the styled PNG/PDF attachment
  // entirely (never ship a file we can't verify scans, same posture as a hard render
  // exception below) and leave a telemetry trace. Never throw — this is a money-path
  // send. Never replace the purchased look with a plain inline QR.
  const decodeFailed = logoFailed || (!logoImage && style !== undefined && !decodeMatchesStyle(targetUrl, style));
  if (decodeFailed && !logoFailed) {
    emit(env, undefined, { event_type: "email", outcome: "qr_decode_failed", kind: "one_shot", style_id: style!.id });
  }
  const imgStyle = decodeFailed ? undefined : style;
  const styleQs = logoImage
    ? ""
    : imgStyle
      ? imgStyle.id === "custom"
        ? `&dark=${encodeURIComponent(colors!.dark)}&light=${encodeURIComponent(colors!.light)}`
        : `&style=${imgStyle.id}`
      : "";
  const logoQs = logoImage ? `&logo_key=${encodeURIComponent(logoKey!)}` : "";
  // Ungated preview endpoint renders the inline <img> without a cid round-trip.
  const imgSrc = `${appHost}/api/oneshot/qr?url=${encodeURIComponent(targetUrl)}&format=png&size=4${styleQs}${logoQs}`;
  const boothUrl = `${appHost}/oneshot`;
  const esc = (s: string) =>
    s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#x27;");
  const safeTarget = esc(targetUrl);
  const inlineQr = decodeFailed
    ? ""
    : `<p><img src="${imgSrc}" alt="QR code for ${safeTarget}" width="180" height="180" style="display:block;border:0"/></p>`;

  // Generation failure must NOT kill this money-path email → send without attachments and
  // leave a trace (same contract as sendClaimEmail). A decode-gate failure gets the exact
  // same treatment: no attachment, not a silent downgrade to a different look than the
  // buyer actually purchased.
  let attachments: { filename: string; content: string; contentType: string }[] | undefined;
  if (!decodeFailed) {
    try {
      const logo = logoImage ? { image: logoImage, areaFraction: ONESHOT_LOGO_AREA } : undefined;
      const [png, pdf] = await Promise.all([
        logoImage ? renderQrPng(targetUrl, 4, undefined, logo) : renderQrPng(targetUrl, 4, style),
        renderQrPdf(targetUrl, { sizeInches: 4, label: "framed", style: logoImage ? undefined : style, logo }),
      ]);
      attachments = [
        { filename: "stallcode-qr-4in.png", content: toBase64(png), contentType: "image/png" },
        { filename: "stallcode-qr-4in.pdf", content: toBase64(pdf), contentType: "application/pdf" },
      ];
    } catch (e) {
      emit(env, undefined, { event_type: "email", outcome: "qr_attach_failed", kind: "one_shot", error: String(e) });
    }
  }

  const attachNote = attachments
    ? `Attached: your QR as a print-ready PNG and a framed 4" PDF — print either and it scans straight to your link.\n\n`
    : "";
  const upsell = `Want to change where it points later without reprinting? That's a booth — $4.99/mo: ${boothUrl}`;

  await resend.emails.send({
    from: env.EMAIL_FROM,
    to,
    replyTo: supportAddress(env),
    subject: "Your QR code is ready",
    text: `Your QR code is ready. It scans straight to:
${targetUrl}

${attachNote}Need the SVG or another size? Download any format here (keep this link — it's your receipt): ${manageUrl}

Heads up: this is a static code — it points at that link forever and can't be changed later. ${upsell}

Questions? Just reply to this email.`,
    html: `<p>Your QR code is ready. It scans straight to <a href="${safeTarget}">${safeTarget}</a>.</p>
${inlineQr}
<p><a href="${esc(manageUrl)}">Download the PNG, SVG or PDF</a> — keep this link, it's your receipt.</p>
<p style="color:#888;font-size:13px">Heads up: this is a <strong>static</strong> code — it points at that link forever and can't be changed later. Want to change where it points without reprinting? <a href="${boothUrl}">That's a booth — $4.99/mo</a>.</p>
<p>Questions? Just reply to this email.</p>`,
    ...(attachments ? { attachments } : {}),
  });
}

// Monthly retention nudge: proves the QR is working so the vendor keeps paying.
// Marketing-shaped (GDPR Art.21), so it carries a working unsubscribe and is
// skipped entirely for opted-out users (filtered in scan-report.ts).
export async function sendScanReportEmail(env: Env, to: string, slug: string, scanCount: number, dashboardUrl: string, unsubscribeUrl: string): Promise<void> {
  const resend = new Resend(env.RESEND_API_KEY);
  const host = siteHost(env);
  const s = scanCount === 1 ? "scan" : "scans";
  await resend.emails.send({
    from: env.EMAIL_FROM,
    to,
    replyTo: supportAddress(env),
    subject: `Your booth got ${scanCount} ${s} this month 📈`,
    headers: { "List-Unsubscribe": `<${unsubscribeUrl}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" },
    text: `Your StallCode page ${host}/${slug} was scanned ${scanCount} ${s} in the last 30 days — that many people reached your links straight from your booth.

Update your links or grab a fresh QR anytime (same code, always current): ${dashboardUrl}

Stop these monthly reports: ${unsubscribeUrl}`,
    html: `<p>Your StallCode page <strong>${host}/${slug}</strong> was scanned <strong>${scanCount} ${s}</strong> in the last 30 days.</p>
<p>That's ${scanCount} ${s} people who reached your links straight from your booth.</p>
<p><a href="${dashboardUrl}">Update your links or download a fresh QR</a> — same code, always current.</p>
<p style="color:#888;font-size:12px"><a href="${unsubscribeUrl}">Stop these monthly reports</a></p>`,
  });
}

export async function sendOtpEmail(env: Env, to: string, code: string): Promise<void> {
  const resend = new Resend(env.RESEND_API_KEY);
  const { error } = await resend.emails.send({
    from: env.EMAIL_FROM,
    to,
    replyTo: supportAddress(env),
    subject: `Your StallCode sign-in code: ${code}`,
    text: `Your StallCode sign-in code is ${code}. It expires in 15 minutes. If you didn't request this, ignore this email.`,
    html: `<p>Your StallCode sign-in code is <strong style="font-size:20px">${code}</strong>.</p><p>It expires in 15 minutes. If you didn't request this, you can ignore this email.</p>`,
  });
  if (error) throw new Error(`resend: ${error.name}: ${error.message}`);
}

// Operator alert (ops-watch cron): customers who paid and got nothing, or refunds
// that failed. Nags daily until the rows are resolved — for a solo operator the
// repeat IS the escalation policy.
export async function sendOpsAlertEmail(env: Env, subject: string, body: string): Promise<void> {
  const resend = new Resend(env.RESEND_API_KEY);
  await resend.emails.send({
    from: env.EMAIL_FROM,
    to: env.OPS_ALERT_EMAIL ?? supportAddress(env),
    subject: `[stallcode-ops] ${subject}`,
    text: body,
  });
}
