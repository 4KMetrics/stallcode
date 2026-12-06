type VCardContact = {
  name: string;
  phone?: string;
  email?: string;
  website?: string;
};

const encoder = new TextEncoder();

function escapeText(value: string): string {
  return value
    .replaceAll("\\", "\\\\")
    .replace(/\r\n|\r|\n/g, "\\n")
    .replaceAll(",", "\\,")
    .replaceAll(";", "\\;");
}

function foldLine(line: string): string {
  const chunks: string[] = [];
  let chunk = "";
  let bytes = 0;
  let limit = 75;

  for (const codePoint of line) {
    const size = encoder.encode(codePoint).byteLength;
    if (bytes + size > limit) {
      chunks.push(chunk);
      chunk = codePoint;
      bytes = size;
      limit = 74;
    } else {
      chunk += codePoint;
      bytes += size;
    }
  }
  chunks.push(chunk);
  return chunks.join("\r\n ");
}

export function formatVCard(contact: VCardContact, organization: string): string {
  const name = escapeText(contact.name);
  const lines = [
    "BEGIN:VCARD",
    "VERSION:3.0",
    `N:${name};;;;`,
    `FN:${name}`,
    `ORG:${escapeText(organization)}`,
    ...(contact.phone ? [`TEL;TYPE=CELL:${escapeText(contact.phone)}`] : []),
    ...(contact.email ? [`EMAIL;TYPE=INTERNET:${escapeText(contact.email)}`] : []),
    ...(contact.website ? [`URL:${escapeText(contact.website)}`] : []),
    "END:VCARD",
  ];
  return `${lines.map(foldLine).join("\r\n")}\r\n`;
}
