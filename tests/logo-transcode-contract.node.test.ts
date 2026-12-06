import { existsSync, readFileSync, readdirSync } from "node:fs";
import { extname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("../", import.meta.url));
const read = (path: string) => readFileSync(join(root, path), "utf8");

function sourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return [".astro", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"].includes(extname(path))
      ? [relative(root, path)]
      : [];
  });
}

const componentPath = "src/components/LogoTranscodeScript.astro";
const pagePaths = [
  "src/pages/oneshot.astro",
  "src/pages/new.astro",
  "src/pages/app/index.astro",
] as const;

describe("shared classic-inline logo transcoder", () => {
  it("has exactly one implementation and no page-local copy", () => {
    const componentExists = existsSync(join(root, componentPath));
    expect(componentExists).toBe(true);

    const paths = sourceFiles(join(root, "src"));
    const implementations = paths.filter((path) =>
      /function transcodeToPng\s*\(/.test(read(path))
    );
    expect(implementations).toEqual([componentPath]);
    for (const path of pagePaths) {
      const source = read(path);
      expect(source).not.toMatch(/const MAX_LOGO_DIM\s*=\s*1024/);
      expect(source).not.toMatch(/function transcodeToPng\s*\(/);
    }
  });

  it("loads the classic-inline helper before each unchanged consumer", () => {
    const component = existsSync(join(root, componentPath))
      ? read(componentPath)
      : "";
    expect(component).toMatch(/<script\s+is:inline>/);
    expect(component).toContain("window.MAX_LOGO_DIM = MAX_LOGO_DIM");
    expect(component).toContain("window.transcodeToPng = transcodeToPng");

    for (const path of [componentPath, ...pagePaths]) {
      const source = read(path);
      if (path !== componentPath) {
        expect(source).toContain("import LogoTranscodeScript");
        const helperAt = source.indexOf("<LogoTranscodeScript />");
        const consumerAt = source.indexOf("transcodeToPng(file, MAX_LOGO_DIM)");
        expect(helperAt, `${path} renders the helper`).toBeGreaterThan(-1);
        expect(consumerAt, `${path} keeps the existing call`).toBeGreaterThan(-1);
        expect(helperAt, `${path} loads helper before its consumer`).toBeLessThan(consumerAt);
      }

      const inlineBodies = [...source.matchAll(
        /<script\b[^>]*(?:is:inline|define:vars)[^>]*>([\s\S]*?)<\/script>/g,
      )].map((match) => match[1]);
      expect(inlineBodies.some((body) => /^\s*import\s/m.test(body))).toBe(false);
    }
  });
});
