import { encode } from "fast-png";
import { qrMatrix, QUIET_MODULES, PRINT_DPI, type PrintSizeIn } from "./qr-matrix";
import { rasterize } from "./qr-raster";
import type { QrStyle } from "./styles";
import { planLogoBox, stampLogo, type RgbaImage } from "./qr-logo";

export interface LogoRender { image: RgbaImage; areaFraction: number }

// Optional `logo` fuses a vendor image into the center. The box is budget-checked
// first (planLogoBox throws LogoBudgetError if it can't be guaranteed to scan), so
// a rendered PNG with a logo is one that already passed the deterministic damage
// counter; the decode gate then verifies the actual pixels.
export async function renderQrPng(
  url: string,
  sizeInches: PrintSizeIn | number,
  style?: QrStyle,
  logo?: LogoRender,
): Promise<Uint8Array> {
  const m = qrMatrix(url);
  const totalModules = m.size + QUIET_MODULES * 2;
  const targetPx = sizeInches * PRINT_DPI;
  const pxPerModule = Math.max(4, Math.round(targetPx / totalModules));
  const raster = rasterize(m, pxPerModule, style);
  if (logo) {
    const budget = planLogoBox(m, style?.ecLevel ?? "H", logo.areaFraction);
    stampLogo(raster, m.size, budget.window, logo.image, style?.light ?? [255, 255, 255]);
  }
  return encode({ width: raster.side, height: raster.side, data: new Uint8Array(raster.data.buffer), channels: 4 });
}
