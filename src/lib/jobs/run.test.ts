import { describe, it, expect, vi, beforeEach } from "vitest";

// Pure dispatch test: stub every job to record its name (no DB / Stripe / email),
// stub telemetry to a no-op. Asserts cron string → right jobs, in order, and that
// one job throwing doesn't skip the rest of the tick.
const calls: string[] = [];
vi.mock("./lifecycle", () => ({ runLifecycle: vi.fn(async () => void calls.push("lifecycle")) }));
vi.mock("./renewals", () => ({ runRenewals: vi.fn(async () => void calls.push("renewals")) }));
vi.mock("./aggregate", () => ({ runScanAggregation: vi.fn(async () => void calls.push("aggregate")) }));
vi.mock("./cleanup", () => ({ runReservationCleanup: vi.fn(async () => void calls.push("cleanup")) }));
vi.mock("./scan-report", () => ({ runScanReport: vi.fn(async () => void calls.push("scan-report")) }));
vi.mock("./ops-watch", () => ({ runOpsWatch: vi.fn(async () => { calls.push("ops-watch"); return 0; }) }));
vi.mock("../telemetry", () => ({ emit: vi.fn() }));

import { runScheduled } from "./run";
import { runRenewals } from "./renewals";

const env = {} as Env;
const ctx = { waitUntil: () => {} } as unknown as ExecutionContext;
const tick = (cron: string) =>
  runScheduled({ cron, scheduledTime: Date.now(), noRetry() {} } as ScheduledController, env, ctx);

beforeEach(() => {
  calls.length = 0;
  vi.mocked(runRenewals).mockImplementation(async () => void calls.push("renewals"));
});

describe("runScheduled cron dispatch", () => {
  it("hourly (0 * * * *) → cleanup", async () => {
    await tick("0 * * * *");
    expect(calls).toEqual(["cleanup"]);
  });
  it("3:30 (30 3 * * *) → aggregate", async () => {
    await tick("30 3 * * *");
    expect(calls).toEqual(["aggregate"]);
  });
  it("9am (0 9 * * *) → lifecycle, renewals, ops-watch in order", async () => {
    await tick("0 9 * * *");
    expect(calls).toEqual(["lifecycle", "renewals", "ops-watch"]);
  });
  it("monthly (0 10 1 * *) → scan-report", async () => {
    await tick("0 10 1 * *");
    expect(calls).toEqual(["scan-report"]);
  });
  it("unknown cron → no jobs", async () => {
    await tick("* * * * *");
    expect(calls).toEqual([]);
  });
  it("one job throwing does not skip the rest of the tick", async () => {
    vi.mocked(runRenewals).mockImplementationOnce(async () => {
      calls.push("renewals");
      throw new Error("boom");
    });
    await tick("0 9 * * *");
    expect(calls).toEqual(["lifecycle", "renewals", "ops-watch"]);
  });
});
