import { describe, expect, it, vi } from "vitest";

type VCardContact = {
  name: string;
  phone?: string;
  email?: string;
  website?: string;
};

type VCardModule = {
  formatVCard(contact: VCardContact, organization: string): string;
};

async function loadVCard(): Promise<Partial<VCardModule>> {
  return vi.importActual<VCardModule>("./vcard").catch(() => ({}));
}

async function format(contact: VCardContact, organization = "Jordan's Flowers"): Promise<string> {
  const { formatVCard } = await loadVCard();
  expect(formatVCard).toBeTypeOf("function");
  return formatVCard!(contact, organization);
}

describe("formatVCard", () => {
  it("emits vCard 3.0 in contract order with CRLF only and supplied fields only", async () => {
    const card = await format({
      name: "Jordan Rivera",
      phone: "+1 (425) 555-0123",
    });

    expect(card).toBe(
      "BEGIN:VCARD\r\n"
      + "VERSION:3.0\r\n"
      + "N:Jordan Rivera;;;;\r\n"
      + "FN:Jordan Rivera\r\n"
      + "ORG:Jordan's Flowers\r\n"
      + "TEL;TYPE=CELL:+1 (425) 555-0123\r\n"
      + "END:VCARD\r\n",
    );
    expect(card.replaceAll("\r\n", "")).not.toMatch(/[\r\n]/);
    expect(card).not.toContain("EMAIL;TYPE=INTERNET");
    expect(card).not.toContain("\r\nURL:");
  });

  it("escapes text delimiters and embedded line breaks without property injection", async () => {
    const card = await format(
      {
        name: "Rivera; Jordan,\r\nBEGIN:EVIL\\card",
        email: "jordan@example.com",
        website: "https://example.com/a,b;c",
      },
      "Flowers; Gifts,\nEND:VCARD",
    );

    expect(card).toContain("N:Rivera\\; Jordan\\,\\nBEGIN:EVIL\\\\card;;;;\r\n");
    expect(card).toContain("FN:Rivera\\; Jordan\\,\\nBEGIN:EVIL\\\\card\r\n");
    expect(card).toContain("ORG:Flowers\\; Gifts\\,\\nEND:VCARD\r\n");
    expect(card).toContain("URL:https://example.com/a\\,b\\;c\r\n");
    expect(card).not.toContain("\r\nBEGIN:EVIL");
    expect(card.match(/\r\nEND:VCARD\r\n/g)).toHaveLength(1);
  });

  it("folds every physical line at 75 UTF-8 octets without splitting Unicode code points", async () => {
    const name = "店".repeat(40);
    const card = await format({ name, email: "shop@example.com" }, "花".repeat(40));
    const physicalLines = card.slice(0, -2).split("\r\n");

    expect(physicalLines.some((line) => line.startsWith(" "))).toBe(true);
    for (const line of physicalLines) {
      expect(new TextEncoder().encode(line).byteLength).toBeLessThanOrEqual(75);
    }
    const unfolded = card.replaceAll("\r\n ", "");
    expect(unfolded).toContain(`N:${name};;;;\r\n`);
    expect(unfolded).toContain(`FN:${name}\r\n`);
    expect(unfolded).toContain(`ORG:${"花".repeat(40)}\r\n`);
  });
});
