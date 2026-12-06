import { applyD1Migrations, env } from "cloudflare:test";
import { beforeAll } from "vitest";

// Apply all D1 migrations to the test database before any tests run.
// Migrations are read at config time (Node context) via readD1Migrations() in
// vitest.config.ts and serialized into the TEST_MIGRATIONS binding so they
// are accessible here in the Workers runtime context.
beforeAll(async () => {
  const migrations = JSON.parse(env.TEST_MIGRATIONS);
  await applyD1Migrations(env.DB, migrations);
});
