import { describe, it, expect } from "vitest";
import { GET } from "../src/pages/sitemap.xml";

// Owner decision (2026-08-02): stallco.de is the single canonical host.
describe("GET /sitemap.xml", () => {
  it("emits stallco.de <loc> URLs", async () => {
    const res = await GET({} as any);
    expect(res.headers.get("content-type")).toContain("application/xml");
    const xml = await res.text();
    expect(xml).toContain("<loc>https://stallco.de/</loc>");
    expect(xml).toContain("<loc>https://stallco.de/new</loc>");
    expect(xml).toContain("<loc>https://stallco.de/guides</loc>");
  });
});
