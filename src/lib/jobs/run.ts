import { runLifecycle } from "./lifecycle";
import { runRenewals } from "./renewals";
import { runScanAggregation } from "./aggregate";
import { runReservationCleanup } from "./cleanup";
import { runScanReport } from "./scan-report";
import { runOpsWatch } from "./ops-watch";
import { emit } from "../telemetry";

// runOpsWatch returns its unresolved paid_unfulfilled count; the rest return void.
export const JOBS: Record<string, (env: Env, now: number) => Promise<void | number>> = {
  lifecycle: runLifecycle,
  renewals: runRenewals,
  aggregate: runScanAggregation,
  cleanup: runReservationCleanup,
  "scan-report": runScanReport,
  "ops-watch": runOpsWatch,
};

// Run ONE named job, timed, emitting exactly one `cron` telemetry event
// (outcome ok|failed, duration_ms, and ops-watch's unresolved_count). Shared by
// the HTTP endpoint (src/pages/api/cron/[job].ts) and the native Cron Triggers
// scheduled() handler (src/worker.ts) so the emit shape is defined once.
// Rethrows on failure: the HTTP path lets it 500; the scheduled path catches
// per-job (see runScheduled) so one failure doesn't skip the rest.
export async function runJob(name: string, env: Env, ctx: ExecutionContext | undefined): Promise<void> {
  const job = JOBS[name];
  if (!job) throw new Error(`unknown cron job: ${name}`);
  const start = Date.now();
  let outcome = "failed";
  let unresolvedCount: number | undefined;
  try {
    const result = await job(env, Date.now());
    if (name === "ops-watch" && typeof result === "number") unresolvedCount = result;
    outcome = "ok";
  } finally {
    emit(env, ctx, {
      event_type: "cron",
      outcome,
      job: name,
      duration_ms: Date.now() - start,
      ...(unresolvedCount !== undefined ? { unresolved_count: unresolvedCount } : {}),
    });
  }
}

// cron string → jobs to run, mapping .github/workflows/cron.yml exactly (now retired):
//   hourly   cleanup · 3:30 aggregate · 9am lifecycle+renewals+ops-watch · monthly scan-report.
const CRON_JOBS: Record<string, string[]> = {
  "0 * * * *": ["cleanup"],
  "30 3 * * *": ["aggregate"],
  "0 9 * * *": ["lifecycle", "renewals", "ops-watch"],
  "0 10 1 * *": ["scan-report"],
};

// Native Cloudflare Cron Triggers entry: maps controller.cron to its jobs and runs
// them sequentially, each in its own try/catch so one failure doesn't skip the rest
// (matching the per-curl independence the GitHub Actions workflow had). A failed job
// has already emitted outcome:"failed" via runJob; the failure is visible in the CF
// dashboard (Workers → Cron) and in telemetry — no separate alert channel needed.
export async function runScheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
  for (const name of CRON_JOBS[controller.cron] ?? []) {
    try {
      await runJob(name, env, ctx);
    } catch (e) {
      console.error(`scheduled: job "${name}" failed for cron "${controller.cron}"`, e);
    }
  }
}
