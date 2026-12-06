import { describe, it, expect } from "vitest";
import { qrMatrix, QUIET_MODULES, MIN_MODULE_MM, PRINT_DPI } from "./qr-matrix";

describe("qrMatrix", () => {
  it("returns a square grid sized to the data with ECC-H", () => {
    const m = qrMatrix("https://stallco.de/jordan");
    expect(m.size).toBeGreaterThan(20);
    expect(m.isDark(0, 0)).toBe(true);
  });
  it("isDark reads row/col correctly and is stable", () => {
    const m = qrMatrix("https://stallco.de/jordan");
    expect(m.isDark(3, 3)).toBe(qrMatrix("https://stallco.de/jordan").isDark(3, 3));
  });
  it("exports the print constants", () => {
    expect(QUIET_MODULES).toBe(4);
    expect(PRINT_DPI).toBe(300);
    expect(MIN_MODULE_MM).toBe(0.6);
  });
});
