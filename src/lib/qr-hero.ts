import { encode } from "fast-png";
import { qrMatrix, QUIET_MODULES } from "./qr-matrix";
import { rasterize } from "./qr-raster";
import { HERO_DARK, HERO_LIGHT } from "./styles";

// The landing hero is a REAL StallCode: scanning the homepage lands on the live
// example booth on the one canonical origin.
export const HERO_TARGET = "https://stallco.de/example";

// Screen render, not print: fixed px/module sized for a ~500px retina image.
export const HERO_PX_PER_MODULE = 14;

export function heroStyle(theme: "dark" | "light") {
  return theme === "light" ? HERO_LIGHT : HERO_DARK;
}

export function renderHeroQrPng(theme: "dark" | "light"): Uint8Array {
  const m = qrMatrix(HERO_TARGET);
  const { data, side } = rasterize(m, HERO_PX_PER_MODULE, heroStyle(theme));
  return encode({ width: side, height: side, data: new Uint8Array(data.buffer), channels: 4 });
}

export function heroSidePx(): number {
  return (qrMatrix(HERO_TARGET).size + QUIET_MODULES * 2) * HERO_PX_PER_MODULE;
}
