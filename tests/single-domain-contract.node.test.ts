import { existsSync, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";

const read = (path: string) =>
  readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

describe("single-domain source contract", () => {
  it("has no split PUBLIC_APP_URL configuration or runtime dependency", () => {
    const files = [
      "wrangler.toml",
      "vitest.config.ts",
      "src/env.d.ts",
      "src/worker.ts",
      "src/lib/email.ts",
      "src/lib/stripe.ts",
      "src/lib/jobs/renewals.ts",
      "src/lib/jobs/scan-report.ts",
      "src/pages/api/admin/provision.ts",
      "src/pages/api/qr-look.ts",
      "src/pages/api/webhooks/stripe.ts",
    ];
    for (const file of files)
      expect(read(file), file).not.toContain("PUBLIC_APP_URL");
  });

  it("uses StallCode for the Worker identity and exposes only stallco.de", () => {
    const config = read("wrangler.toml");
    expect(config).toMatch(/^name = "stallcode"$/m);
    expect(
      [...config.matchAll(/^pattern = "([^"]+)"$/gm)].map((match) => match[1]),
    ).toEqual(["stallco.de"]);
  });

  it("contains no former hostname or service identity in tracked files", () => {
    const formerHost = ["qr", "4km", "ai"].join(".");
    const formerService = ["qr", "4km", "ai"].join("-");
    const files = execFileSync("git", ["ls-files", "-z"], { encoding: "utf8" })
      .split("\0")
      .filter(Boolean);
    for (const file of files) {
      const url = new URL(`../${file}`, import.meta.url);
      if (!existsSync(url)) continue;
      const contents = readFileSync(url);
      expect(contents.includes(Buffer.from(formerHost)), file).toBe(false);
      expect(contents.includes(Buffer.from(formerService)), file).toBe(false);
    }
  });
});
