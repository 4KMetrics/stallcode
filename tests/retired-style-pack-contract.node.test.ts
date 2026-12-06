import { existsSync, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";

const root = new URL("../", import.meta.url);
const read = (path: string) =>
  readFileSync(new URL(path, root), "utf8");
const retiredSku = ["style", "pack"].join("_");
const retiredLogoHelper = ["logo", "KvKey"].join("");
const retiredProduct = /style[-_ ]?pack/i;
const retiredLogoQuery = /searchParams\.get\(\s*(['"])logo\1\s*\)/;

describe("retired style-pack source contract", () => {
  it("does not ship the retired purchase or KV logo endpoints", () => {
    for (const path of [
      "src/pages/api/buy-style-pack.ts",
      "tests/api/buy-style-pack.test.ts",
      "tests/api/webhooks/style-pack-refund.test.ts",
      "tests/api/qr-logo.test.ts",
    ]) {
      expect(existsSync(new URL(path, root)), path).toBe(false);
    }

    const qr = read("src/pages/api/qr.ts");
    expect(qr).not.toContain(retiredLogoHelper);
    expect(qr).not.toMatch(retiredLogoQuery);
    expect(qr).not.toContain("export const POST");
  });

  it("does not provision or fulfill the retired SKU", () => {
    const sourceFiles = execFileSync("git", ["ls-files", "src"], {
      encoding: "utf8",
    }).trim().split("\n").filter(Boolean);
    for (const file of sourceFiles) {
      expect(read(file), file).not.toMatch(retiredProduct);
    }
    expect(read("src/lib/provision.ts")).not.toContain(`${retiredSku}_unlocked`);
    expect(read("src/lib/comp-provision.ts")).not.toContain(
      `${retiredSku}_unlocked`,
    );
  });
});
