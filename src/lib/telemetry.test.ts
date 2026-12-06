import { describe, it, expect, vi, afterEach } from "vitest";
import { emit, redactPii } from "./telemetry";

const ENV = {
  GRAFANA_LOKI_URL: "https://loki.test/loki/api/v1/push",
  GRAFANA_LOKI_USER: "12345",
  GRAFANA_LOKI_TOKEN: "glc_token",
} as unknown as Env;

// Captures promises handed to ctx.waitUntil so tests can await the push.
function capturingCtx() {
  const promises: Promise<unknown>[] = [];
  return {
    ctx: { waitUntil: (p: Promise<unknown>) => promises.push(p) } as unknown as ExecutionContext,
    settle: () => Promise.allSettled(promises),
  };
}

afterEach(() => vi.restoreAllMocks());

describe("emit", () => {
  it("is a silent no-op when Grafana env is unset (never calls fetch)", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const { ctx, settle } = capturingCtx();
    emit({} as Env, ctx, { event_type: "webhook", outcome: "provisioned" });
    await settle();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("pushes a well-formed Loki stream: tiny labels, everything else in the body", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("", { status: 204 }));
    const { ctx, settle } = capturingCtx();
    emit(ENV, ctx, { event_type: "webhook", outcome: "provisioned", stripe_session_id: "cs_1", duration_ms: 12 });
    await settle();

    expect(fetchSpy).toHaveBeenCalledOnce();
    const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(ENV.GRAFANA_LOKI_URL);
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>).authorization).toMatch(/^Basic /);

    const payload = JSON.parse(init.body as string);
    const stream = payload.streams[0];
    // Labels are exactly the four-item bounded set — no high-cardinality fields.
    expect(stream.stream).toEqual({ service: "stallcode", env: "prod", event_type: "webhook", outcome: "provisioned" });
    const [ts, line] = stream.values[0];
    expect(ts).toMatch(/^\d+$/); // nanosecond epoch string
    // High-cardinality context lives in the line body, fully queryable.
    expect(JSON.parse(line)).toMatchObject({ event_type: "webhook", outcome: "provisioned", stripe_session_id: "cs_1", duration_ms: 12 });
  });

  it("never throws even if fetch rejects (telemetry can't break a money path)", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("network down"));
    const { ctx, settle } = capturingCtx();
    expect(() => emit(ENV, ctx, { event_type: "cron", outcome: "ok" })).not.toThrow();
    const results = await settle();
    expect(results[0].status).toBe("fulfilled"); // the rejection was swallowed
  });

  it("degrades to fire-and-forget when ctx is absent and still never throws", () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(""));
    expect(() => emit(ENV, undefined, { event_type: "email", outcome: "failed", kind: "claim" })).not.toThrow();
  });

  it("redacts email addresses from the pushed line (PII firewall: error strings echo recipients)", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("", { status: 204 }));
    const { ctx, settle } = capturingCtx();
    emit(ENV, ctx, {
      event_type: "email", outcome: "failed", kind: "claim",
      error: "ResendError: failed to deliver to vendor+test@example.com (bounced)",
    });
    await settle();

    const [, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
    const line = JSON.parse(init.body as string).streams[0].values[0][1];
    expect(line).not.toContain("vendor+test@example.com");
    expect(line).toContain("[email-redacted]");
    // Redaction must not corrupt the JSON line — it stays queryable.
    expect(JSON.parse(line)).toMatchObject({ event_type: "email", outcome: "failed" });
  });
});

describe("redactPii", () => {
  it("redacts every email, leaves everything else byte-identical", () => {
    expect(redactPii('a@b.co then x.y+z@sub.domain.org end')).toBe("[email-redacted] then [email-redacted] end");
    expect(redactPii('{"slug":"hopes-cookies","duration_ms":12}')).toBe('{"slug":"hopes-cookies","duration_ms":12}');
  });
});
