import { env, createExecutionContext } from "cloudflare:test";
import { describe, it, expect, vi } from "vitest";
vi.mock("../../src/lib/jobs/lifecycle", () => ({ runLifecycle: vi.fn(async () => {}) }));
vi.mock("../../src/lib/jobs/renewals", () => ({ runRenewals: vi.fn(async () => {}) }));
vi.mock("../../src/lib/jobs/aggregate", () => ({ runScanAggregation: vi.fn(async () => {}) }));
vi.mock("../../src/lib/jobs/cleanup", () => ({ runReservationCleanup: vi.fn(async () => {}) }));
import { POST } from "../../src/pages/api/cron/[job]";
import { runLifecycle } from "../../src/lib/jobs/lifecycle";
function ctx(job: string, auth: string | null) {
  const headers = new Headers();
  if (auth) headers.set("authorization", auth);
  return { params: { job }, request: new Request("https://stallco.de/api/cron/" + job, { method: "POST", headers }),
    locals: { runtime: { env: { ...env, CRON_SECRET: "s3cr3t" }, ctx: createExecutionContext() } } } as any;
}
describe("POST /api/cron/[job]", () => {
  it("401s without the bearer secret", async () => {
    expect((await POST(ctx("lifecycle", null))).status).toBe(401);
    expect((await POST(ctx("lifecycle", "Bearer wrong"))).status).toBe(401);
  });
  it("404s an unknown job", async () => { expect((await POST(ctx("nope", "Bearer s3cr3t"))).status).toBe(404); });
  it("runs a known job with the right secret", async () => {
    const res = await POST(ctx("lifecycle", "Bearer s3cr3t"));
    expect(res.status).toBe(200);
    expect(runLifecycle).toHaveBeenCalledOnce();
  });
});
