import { qrMatrix, QUIET_MODULES } from "./qr-matrix";
import { DOT_RADIUS, ROUND_RADIUS } from "./qr-raster";
import { isFinderModule, type QrStyle, type RGB } from "./styles";
import { planLogoBox } from "./qr-logo";

export function targetUrl(baseUrl: string, slug: string): string {
  return `${baseUrl.replace(/\/$/, "")}/${slug}`;
}

// A logo for the SVG path: the original PNG bytes, embedded as a data URI. Same
// budget-approved centered box as the raster path.
export interface SvgLogo { pngDataUri: string; areaFraction: number }

function hex([r, g, b]: RGB): string { return "#" + [r, g, b].map((v) => v.toString(16).padStart(2, "0")).join(""); }

// circle, rounded 0.3 corner radius). One SVG element per dark module; finders
// stay square.

// Build the styled QR as vector SVG straight from the matrix so the same shape +
// palette axes the PNG/PDF honour apply here too (the qrcode lib only emits square
// modules). Async signature kept for callers; qrMatrix is sync.
export async function generateQrSvg(url: string, style?: QrStyle, logo?: SvgLogo): Promise<string> {
  const m = qrMatrix(url);
  const shape = style?.moduleShape ?? "square";
  const dark = hex(style?.dark ?? [0, 0, 0]);
  const light = hex(style?.light ?? [255, 255, 255]);
  const gradTo = style?.gradientBottom;
  const total = m.size + QUIET_MODULES * 2;

  const defs = gradTo
    ? `<defs><linearGradient id="qrgrad" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="0" y2="${total}"><stop offset="0%" stop-color="${dark}"/><stop offset="100%" stop-color="${hex(gradTo)}"/></linearGradient></defs>`
    : "";
  const fill = gradTo ? "url(#qrgrad)" : dark;

  const parts: string[] = [];
  for (let r = 0; r < m.size; r++) {
    for (let c = 0; c < m.size; c++) {
      if (!m.isDark(r, c)) continue;
      const x = c + QUIET_MODULES;
      const y = r + QUIET_MODULES;
      const asShape = shape === "square" || isFinderModule(r, c, m.size) ? "square" : shape;
      if (asShape === "dots") {
        parts.push(`<circle cx="${x + 0.5}" cy="${y + 0.5}" r="${DOT_RADIUS}"/>`);
      } else if (asShape === "rounded") {
        parts.push(`<rect x="${x}" y="${y}" width="1" height="1" rx="${ROUND_RADIUS}"/>`);
      } else {
        parts.push(`<rect x="${x}" y="${y}" width="1" height="1"/>`);
      }
    }
  }

  // Logo: knock out the budget-approved centered window to light + a 1-module quiet
  // border, then place the logo image inside. planLogoBox throws if it can't be
  // guaranteed to scan, so a returned SVG is always within EC budget.
  let logoLayer = "";
  if (logo) {
    const b = planLogoBox(m, style?.ecLevel ?? "H", logo.areaFraction);
    const w = b.window;
    const x = w.col0 + QUIET_MODULES;
    const y = w.row0 + QUIET_MODULES;
    const s = w.side;
    const inset = 1; // quiet border in modules
    logoLayer =
      `<rect x="${x}" y="${y}" width="${s}" height="${s}" fill="${light}"/>` +
      `<image x="${x + inset}" y="${y + inset}" width="${s - 2 * inset}" height="${s - 2 * inset}" ` +
      `preserveAspectRatio="xMidYMid meet" href="${logo.pngDataUri}"/>`;
  }

  // crispEdges keeps square modules pixel-sharp; shaped modules need antialiasing.
  const rendering = shape === "square" ? ` shape-rendering="crispEdges"` : "";
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}"${rendering}>` +
    defs +
    `<rect width="${total}" height="${total}" fill="${light}"/>` +
    `<g fill="${fill}">${parts.join("")}</g>` +
    logoLayer +
    `</svg>`
  );
}
