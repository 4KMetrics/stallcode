import { getStyle, customStyle, isValidQrColorPair, type QrStyle } from "./styles";
import { qrMatrix } from "./qr-matrix";
import { moduleSizeOk, decodeMatchesStyle, decodeMatchesStyleWithLogo } from "./print-qa";
import { validatePngLogo, isOneshotLogoKey, ONESHOT_LOGO_AREA, LogoUploadError, LogoBudgetError } from "./qr-logo";

// Shared "founder invariant" gate for a booth's QR look (plan-feat-look-step.md
// Task 5) — a straight mirror of /api/oneshot/checkout.ts's own look gate, factored
// out so /api/publish (pre-payment, wizard) and the dashboard's look-save endpoint
// (post-payment, owner) enforce the EXACT same rule instead of two copies drifting.
// Precedence: logo > custom pair > style_id > plain — a request carrying more than
// one look signal renders the highest-precedence one, never a blend.

export type QrLookInput = {
  style?: unknown;
  dark?: unknown;
  light?: unknown;
  logoKey?: unknown;
};

export type SavedQrLook = {
  qrStyle: string | null;
  qrDark: string | null;
  qrLight: string | null;
  qrLogoKey: string | null;
};

export type QrLookResult =
  | ({ ok: true } & SavedQrLook)
  | { ok: false; error: string };

export function lookQueryString(input: {
  style?: string | null;
  dark?: string | null;
  light?: string | null;
  logoKey?: string | null;
}): string {
  if (input.logoKey) return `&logo_key=${encodeURIComponent(input.logoKey)}`;
  if (input.dark && input.light) {
    return `&dark=${encodeURIComponent(input.dark)}&light=${encodeURIComponent(input.light)}`;
  }
  if (input.style) return `&style=${encodeURIComponent(input.style)}`;
  return "";
}

export async function validateQrLook(env: Env, target: string, input: QrLookInput): Promise<QrLookResult> {
  const style = typeof input.style === "string" ? input.style : undefined;
  const dark = typeof input.dark === "string" ? input.dark : undefined;
  const light = typeof input.light === "string" ? input.light : undefined;
  const logoKeyRaw = typeof input.logoKey === "string" ? input.logoKey : undefined;
  const wantsCustom = style === "custom" || (style === undefined && dark !== undefined && light !== undefined);

  // "My logo": a logo look always renders on PLAIN colors/shape — a request that
  // somehow carries both a logo and a color choice renders the logo, discarding
  // the color choice, never the reverse (matches checkout.ts precedence exactly).
  if (logoKeyRaw !== undefined) {
    if (!isOneshotLogoKey(logoKeyRaw)) return { ok: false, error: "invalid logo" };
    const obj = await env.QR_ASSETS.get(logoKeyRaw);
    if (!obj) return { ok: false, error: "That logo upload has expired — upload it again." };
    const bytes = new Uint8Array(await obj.arrayBuffer());
    let logoImage;
    try {
      logoImage = validatePngLogo(bytes);
    } catch (e) {
      if (e instanceof LogoUploadError) return { ok: false, error: e.message };
      throw e;
    }
    try {
      if (!decodeMatchesStyleWithLogo(target, undefined, logoImage, ONESHOT_LOGO_AREA)) {
        return {
          ok: false,
          error: "That logo can't produce a reliable code for this link — try a smaller/simpler logo or a shorter link.",
        };
      }
    } catch (e) {
      if (e instanceof LogoBudgetError) return { ok: false, error: e.message };
      throw e;
    }
    return { ok: true, qrStyle: null, qrDark: null, qrLight: null, qrLogoKey: logoKeyRaw };
  }

  let st: QrStyle;
  if (wantsCustom) {
    if (!isValidQrColorPair(dark, light)) {
      return {
        ok: false,
        error: "Pick a dark/light color pair with at least 4.5:1 contrast and dark ink on a light background.",
      };
    }
    st = customStyle(dark as string, light as string);
  } else {
    st = getStyle(style ?? "plain");
  }

  if (!moduleSizeOk(qrMatrix(target).size, 4, st.moduleShape)) {
    return { ok: false, error: "That link is too long for this style — shorten it or pick a squarer style." };
  }
  if (!decodeMatchesStyle(target, st)) {
    return { ok: false, error: "That style can't produce a reliable code for this link — pick another." };
  }

  return {
    ok: true,
    qrStyle: wantsCustom ? null : st.id === "plain" ? null : st.id,
    qrDark: wantsCustom ? (dark as string) : null,
    qrLight: wantsCustom ? (light as string) : null,
    qrLogoKey: null,
  };
}
