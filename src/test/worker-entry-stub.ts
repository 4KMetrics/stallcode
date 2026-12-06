// ponytail: test-only Worker main. wrangler.toml sets `main = "src/worker.ts"` so
// the build/deploy pick up the native scheduled() handler — but the vitest pool
// injects `import "<main>"` into its test worker, and src/worker.ts pulls in the
// adapter's BUILD-ONLY `virtual:astro-cloudflare:config` (only exists during
// `astro build`, so it crashes the pool). We override the pool's `main` to this
// inert stub in vitest.config.ts. Tests import source modules directly and never
// fetch SELF, so this handler is never actually invoked.
export default {
  fetch(): Response {
    return new Response(null, { status: 404 });
  },
};
