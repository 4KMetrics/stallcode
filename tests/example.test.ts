import { describe, it, expect } from "vitest";
import { GET } from "../src/pages/example";

describe("GET /example (live demo booth page)", () => {
  it("renders a full HTML booth page with the sample vendor's content", async () => {
    const res = await GET({} as any);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    const html = await res.text();
    // content is HTML-escaped by renderBoothHtml, so assert on plain substrings
    expect(html).toContain("Honey");
    expect(html).toContain("Order for weekend pickup");
    expect(html).toContain("Riverside Market");
    expect(html.toLowerCase()).toContain("<!doctype html>");
  });
});
