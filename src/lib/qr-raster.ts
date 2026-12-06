import { type QrMatrix, QUIET_MODULES } from "./qr-matrix";
import { type QrStyle, type RGB, type ModuleShape, isFinderModule } from "./styles";

export interface Raster { data: Uint8ClampedArray; side: number; }

const PLAIN_DARK: RGB = [0, 0, 0];
const PLAIN_LIGHT: RGB = [255, 255, 255];

// Ink coverage of the shaped modules. Two independent measurements converged
// here: the engine's scannability matrix showed dots at 0.44–0.48 decode only
// marginally and flip on some payloads, and the hero pipeline measured jsQR's
// decode cliff at exactly 0.50 — so dots render at 0.52 (slight overlap,
// visibly round, margin above both findings). Rounded only bites the four
// corners at 0.3*module radius, keeping >90% ink.
export const DOT_RADIUS = 0.52;
export const ROUND_RADIUS = 0.3;

function lerp(a: number, b: number, t: number): number { return Math.round(a + (b - a) * t); }

// A px×px on/off mask for a shape, built once per rasterize (pxPerModule is
// constant) and reused for every module — the shape math never enters the
// per-pixel hot loop.
function shapeMask(shape: ModuleShape, px: number): Uint8Array {
  const mask = new Uint8Array(px * px);
  const c = px / 2;
  for (let y = 0; y < px; y++) {
    for (let x = 0; x < px; x++) {
      const fx = x + 0.5, fy = y + 0.5;
      let on = true;
      if (shape === "dots") {
        const r = px * DOT_RADIUS;
        on = (fx - c) ** 2 + (fy - c) ** 2 <= r * r;
      } else if (shape === "rounded") {
        const rad = px * ROUND_RADIUS;
        const ax = Math.min(fx, px - fx), ay = Math.min(fy, px - fy);
        on = !(ax < rad && ay < rad && (rad - ax) ** 2 + (rad - ay) ** 2 > rad * rad);
      }
      mask[y * px + x] = on ? 1 : 0;
    }
  }
  return mask;
}

// Signed distance to a rounded rectangle centered at (cx, cy). Negative inside.
function roundRectSDF(px: number, py: number, cx: number, cy: number, halfW: number, halfH: number, rad: number): number {
  const qx = Math.abs(px - cx) - (halfW - rad);
  const qy = Math.abs(py - cy) - (halfH - rad);
  const ax = Math.max(qx, 0), ay = Math.max(qy, 0);
  return Math.hypot(ax, ay) + Math.min(Math.max(qx, qy), 0) - rad;
}

// The three 7x7 finder patterns sit at these module corners.
function finderOrigins(size: number): Array<[number, number]> {
  return [[0, 0], [0, size - 7], [size - 7, 0]];
}

export function rasterize(m: QrMatrix, pxPerModule: number, style?: QrStyle): Raster {
  const dark = style?.dark ?? PLAIN_DARK;
  const light = style?.light ?? PLAIN_LIGHT;
  const gradTo = style?.gradientBottom;
  const shape: ModuleShape = style?.moduleShape ?? "square";
  const mask = shape === "square" ? null : shapeMask(shape, pxPerModule);
  // Vendor styles: finders stay solid squares (scanner lock-on). Hero surfaces
  // opt into SDF-rounded eyes via finderShape — decode-gated in qr-hero.test.ts
  // and physically scan-proven.
  const roundedFinders = style?.finderShape === "rounded";

  const modules = m.size + QUIET_MODULES * 2;
  const side = modules * pxPerModule;
  const data = new Uint8ClampedArray(side * side * 4);
  for (let i = 0; i < data.length; i += 4) {
    data[i] = light[0]; data[i + 1] = light[1]; data[i + 2] = light[2]; data[i + 3] = 255;
  }
  const colorAtRow = (r: number): RGB => {
    if (!gradTo) return dark;
    const t = r / Math.max(1, m.size - 1);
    return [lerp(dark[0], gradTo[0], t), lerp(dark[1], gradTo[1], t), lerp(dark[2], gradTo[2], t)];
  };
  const put = (x: number, y: number, col: RGB) => {
    const i = (y * side + x) * 4;
    data[i] = col[0]; data[i + 1] = col[1]; data[i + 2] = col[2];
  };

  for (let r = 0; r < m.size; r++) {
    const col = colorAtRow(r);
    for (let c = 0; c < m.size; c++) {
      if (!m.isDark(r, c)) continue;
      const finder = isFinderModule(r, c, m.size);
      if (roundedFinders && finder) continue; // drawn whole as SDF glyphs below
      const solid = !mask || finder;
      const x0 = (c + QUIET_MODULES) * pxPerModule;
      const y0 = (r + QUIET_MODULES) * pxPerModule;
      for (let dy = 0; dy < pxPerModule; dy++) {
        for (let dx = 0; dx < pxPerModule; dx++) {
          if (!solid && !mask![dy * pxPerModule + dx]) continue;
          put(x0 + dx, y0 + dy, col);
        }
      }
    }
  }

  if (roundedFinders) {
    // Styled finder eyes: rounded outer ring (7x7, 1-module stroke) + rounded
    // 3x3 center. Same geometry phones expect, softened corners.
    const mpx = pxPerModule;
    for (const [fr, fc] of finderOrigins(m.size)) {
      const x0 = (fc + QUIET_MODULES) * mpx, y0 = (fr + QUIET_MODULES) * mpx;
      const cx = x0 + 3.5 * mpx, cy = y0 + 3.5 * mpx;
      const col = colorAtRow(fr + 3);
      for (let dy = 0; dy < 7 * mpx; dy++)
        for (let dx = 0; dx < 7 * mpx; dx++) {
          const px = x0 + dx + 0.5, py = y0 + dy + 0.5;
          const outer = roundRectSDF(px, py, cx, cy, 3.5 * mpx, 3.5 * mpx, 1.75 * mpx);
          const innerCut = roundRectSDF(px, py, cx, cy, 2.5 * mpx, 2.5 * mpx, 1.15 * mpx);
          const center = roundRectSDF(px, py, cx, cy, 1.5 * mpx, 1.5 * mpx, 0.7 * mpx);
          if ((outer <= 0 && innerCut > 0) || center <= 0) put(x0 + dx, y0 + dy, col);
        }
    }
  }

  return { data, side };
}
