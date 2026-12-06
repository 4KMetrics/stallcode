/// <reference types="astro/client" />
/// <reference types="@cloudflare/vitest-plugin/types" />

// Augment Cloudflare.Env with all bindings (both wrangler.toml bindings and secrets).
// cloudflare:test exports `env` as `Cloudflare.Env`, so this makes `env.DB`, `env.KV`,
// `env.TEST_MIGRATIONS`, etc. all type-check correctly in test files.
declare namespace Cloudflare {
  interface Env {
    DB: D1Database;
    KV: KVNamespace;
    QR_ASSETS: R2Bucket;
    PUBLIC_SITE_URL: string;
    STRIPE_SECRET_KEY: string;
    STRIPE_WEBHOOK_SECRET: string;
    RESEND_API_KEY: string;
    EMAIL_FROM: string;
    SESSION_HMAC_SECRET: string;
    CF_API_TOKEN: string;
    CF_ZONE_ID: string;
    CRON_SECRET: string;
    ADMIN_SECRET: string;
    OTP_ENC_KEY: string;
    /** Where ops-watch alerts go; falls back to the EMAIL_FROM address if unset */
    OPS_ALERT_EMAIL?: string;
    /** Grafana Cloud Loki push endpoint + Basic-auth creds. All three unset → telemetry no-ops. */
    GRAFANA_LOKI_URL?: string;
    GRAFANA_LOKI_USER?: string;
    GRAFANA_LOKI_TOKEN?: string;
    /** Test-only: serialized D1Migration[] injected by vitest.config.ts for applyD1Migrations() */
    TEST_MIGRATIONS: string;
  }
}

// Env is a type alias for Cloudflare.Env so that lib functions typed as `(env: Env, ...)`
// accept the `cloudflare:test` env (typed as `Cloudflare.Env`) without casting.
type Env = Cloudflare.Env;

declare namespace App {
  interface Locals {
    // Astro v6 @astrojs/cloudflare: env via `import { env } from "cloudflare:workers"`,
    // execution context via `locals.cfContext` (locals.runtime.* was removed).
    cfContext: ExecutionContext;
  }
}
