import type { APIRoute } from "astro";
import { timingSafeEqual } from "../../../lib/auth";
import { JOBS, runJob } from "../../../lib/jobs/run";
import { env } from "cloudflare:workers";

// MANUAL / OPS trigger path. Scheduling is now native Cloudflare Cron Triggers
// (src/worker.ts → scheduled()), which need no HTTP and no secret. These POST
// endpoints stay as the on-demand way to run a single job (ops re-run, backfill,
// debugging) — CRON_SECRET-authenticated. The timed-run + telemetry emit is shared
// with the scheduled handler via runJob() in src/lib/jobs/run.ts.
export const POST: APIRoute = async ({ params, request, locals }) => {
  const auth = request.headers.get("authorization") ?? "";
  if (!env.CRON_SECRET || !timingSafeEqual(auth, `Bearer ${env.CRON_SECRET}`)) return new Response("unauthorized", { status: 401 });
  const name = params.job ?? "";
  if (!(name in JOBS)) return new Response("unknown job", { status: 404 });

  // runJob rethrows on failure (after emitting outcome:"failed") → Astro 500.
  await runJob(name, env, locals.cfContext);
  return Response.json({ ok: true, job: name });
};
