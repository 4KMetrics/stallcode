import { defineConfig } from "astro/config";
import cloudflare from "@astrojs/cloudflare";

export default defineConfig({
  output: "server",
  adapter: cloudflare({ platformProxy: { enabled: true }, imageService: "compile" }),
  site: "https://stallco.de",
  // Astro 7 changed the default to "jsx" (strips whitespace between inline
  // elements); `true` keeps the Astro 6 behavior per the v7 upgrade guide.
  compressHTML: true,
});
