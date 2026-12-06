import { defineConfig, devices } from "@playwright/test";

// Client-side smoke suite. The 205 vitest tests hit real D1/KV server-side but
// never render a page in a browser, so a CSS-only regression (the confirm modal
// showing on load) shipped clean. This covers exactly that blind spot.
const PORT = 8788;
// HTTPS locally so the dashboard's `__Host-` (Secure) session cookie is accepted +
// sent by BOTH engines — WebKit refuses Secure cookies over http even on 127.0.0.1
// (Chromium allows it), which otherwise silently signs the authed tests out.
const baseURL = process.env.E2E_BASE_URL ?? `https://127.0.0.1:${PORT}`;

export default defineConfig({
  testDir: "./e2e",
  retries: 1,
  reporter: "list",
  // Serial: the dashboard spec seeds ONE shared local-D1 fixture (fixed ids) and one
  // test mutates a booth's theme. Running chromium + webkit (or files) in parallel
  // would race on that row. The suite is ~40s across both engines — not worth
  // per-worker seed isolation. ponytail: revisit only if the suite gets slow.
  workers: 1,
  use: {
    baseURL,
    trace: "on-first-retry",
    ignoreHTTPSErrors: true, // wrangler dev's self-signed local cert
  },
  // Both engines: a client-JS regression that only bites WebKit (Safari) shipped
  // clean under Chromium-only — the whole-inline-script death the founder hit on
  // Safari. Keep webkit permanently so CI covers Safari.
  projects: [
    { name: "chromium", use: { ...devices["Desktop Chrome"] } },
    { name: "webkit", use: { ...devices["Desktop Safari"] } },
  ],

  // Serve the BUILT worker via Miniflare (real local D1/KV, no cloud auth).
  // Assumes `npm run build` + `npm run migrate:local` already ran — `npm run e2e`
  // chains them, and CI runs them as explicit steps. Skipped when E2E_BASE_URL
  // points at an already-running server elsewhere.
  webServer: process.env.E2E_BASE_URL
    ? undefined
    : {
        // `--persist-to` defaults relative to the CONFIG file (dist/server/), but
        // `migrate:local` writes to the repo-root .wrangler/state — point dev at
        // the same dir so the migrated D1 (booth_pages etc.) is actually visible.
        // style_pack (the OLD $5-unlock style picker) no longer gates anything an
        // e2e spec exercises (plan-feat-look-step.md Task 5 replaced the dashboard
        // section it used to guard) — the flag stays dark server-side, as prod does.
        command: `npx wrangler dev --config dist/server/wrangler.json --persist-to .wrangler/state --port ${PORT} --ip 127.0.0.1 --local-protocol https`,
        url: baseURL,
        timeout: 120_000,
        ignoreHTTPSErrors: true, // self-signed local cert on the readiness probe
        reuseExistingServer: !process.env.CI,
        env: { WRANGLER_SEND_METRICS: "false" },
      },
});
