import {
  cloudflareTest,
  readD1Migrations,
} from "@cloudflare/vitest-plugin";
import path from "node:path";
import { configDefaults, defineConfig } from "vitest/config";

const migrations = await readD1Migrations(
  path.join(import.meta.dirname, "migrations")
);

// Two projects run under one `npx vitest run`:
//  - "workers": the whole suite in the Cloudflare workers pool (the deploy runtime).
//  - "node":    the *.node.test.ts dual-decode matrix, which needs zxing-wasm — a
//               ~1MB WASM the workerd pool can't instantiate (it resolves relative
//               to its Node package). See src/lib/qr-logo-verify.node.test.ts.
export default defineConfig({
  test: {
    projects: [
      {
        plugins: [
          cloudflareTest({
            wrangler: { configPath: "./wrangler.toml" },
            // Override the wrangler `main` (= src/worker.ts, the deploy entry) with an
            // inert stub: worker.ts imports the adapter's build-only virtual module and
            // can't load in the pool. See src/test/worker-entry-stub.ts.
            main: "./src/test/worker-entry-stub.ts",
            miniflare: {
              d1Databases: ["DB"],
              kvNamespaces: ["KV"],
              r2Buckets: ["QR_ASSETS"],
              bindings: {
                SESSION_HMAC_SECRET: "test-hmac-secret-do-not-use-in-prod",
                PUBLIC_SITE_URL: "https://stallco.de",
                // Routes read secrets from the global `cloudflare:workers` env (Astro v6),
                // so cron auth must be a real test binding, not injected via locals.
                CRON_SECRET: "s3cr3t",
                ADMIN_SECRET: "admin-test-secret",
                // 32-byte AES key as hex — test-only value.
                OTP_ENC_KEY: "6f1d2b3c4a5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f708192a3b4c5d6e7f8",
                // Serialized migrations for applyD1Migrations() in test-setup.ts
                TEST_MIGRATIONS: JSON.stringify(migrations),
              },
            },
          }),
        ],
        test: {
          name: "workers",
          setupFiles: ["./src/test-setup.ts"],
          // Playwright's e2e/*.spec.ts import @playwright/test, which crashes the
          // workers-pool runtime. Those run under `npm run e2e`, never vitest.
          // *.node.test.ts belongs to the node project below. .claude/worktrees
          // holds leftover workflow-agent checkouts — their test copies (with
          // their own node_modules) must not run in this repo's suite.
          exclude: [...configDefaults.exclude, "e2e/**", "**/*.node.test.ts", ".claude/**"],
        },
      },
      {
        test: {
          name: "node",
          environment: "node",
          include: ["**/*.node.test.ts"],
          // Same worktree shield as the workers project: the glob above would
          // otherwise sweep stale .claude/worktrees copies into the run.
          exclude: [...configDefaults.exclude, ".claude/**"],
        },
      },
    ],
  },
});
