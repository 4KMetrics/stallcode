import { describe, it, expect } from "vitest";
import { GET } from "../src/pages/robots.txt";

// The sitemap reference must point crawlers at the single canonical host.
describe("GET /robots.txt", () => {
  it("points the Sitemap directive at stallco.de only", async () => {
    const res = await GET({} as any);
    const body = await res.text();
    expect(body).toContain("Sitemap: https://stallco.de/sitemap.xml");
  });
});
