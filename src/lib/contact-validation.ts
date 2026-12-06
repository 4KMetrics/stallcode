export interface ContactBlock {
  type: "contact";
  name: string;
  phone?: string;
  email?: string;
  website?: string;
}

export type ContactValidation =
  | { ok: true; block: ContactBlock }
  | { ok: false; field: "name" | "phone" | "email" | "website"; error: string };

// Self-contained by design: the same function is called by the server and
// serialized into the two synchronous owner-editor scripts below.
export function validateContactBlock(raw: unknown): ContactValidation {
  const r = raw && typeof raw === "object"
    ? raw as { type?: unknown; name?: unknown; phone?: unknown; email?: unknown; website?: unknown }
    : {};
  const name = typeof r.name === "string" ? r.name.trim() : "";
  if (name.length < 1 || name.length > 100) {
    return { ok: false, field: "name", error: "Contact name must be 1–100 characters." };
  }

  for (const field of ["phone", "email", "website"] as const) {
    if (r[field] !== undefined && typeof r[field] !== "string") {
      return { ok: false, field, error: "Invalid contact details." };
    }
  }
  const phone = typeof r.phone === "string" ? r.phone.trim() : "";
  const email = typeof r.email === "string" ? r.email.trim() : "";
  const website = typeof r.website === "string" ? r.website.trim() : "";

  if (phone && (
    phone.length < 7
    || phone.length > 30
    || !/^[\d +().-]+$/.test(phone)
    || (phone.match(/\d/g)?.length ?? 0) < 7
  )) {
    return {
      ok: false,
      field: "phone",
      error: "Phone must contain 7–30 valid characters and at least seven digits.",
    };
  }
  if (email && (email.length > 254 || !/^[^@\s]+@[^@\s]+$/.test(email))) {
    return {
      ok: false,
      field: "email",
      error: "Email must be a valid address of at most 254 characters.",
    };
  }
  if (website) {
    let validWebsite = website.length <= 2048 && /^https?:\/\//i.test(website);
    try {
      const url = new URL(website);
      validWebsite = validWebsite && (url.protocol === "http:" || url.protocol === "https:");
    } catch {
      validWebsite = false;
    }
    if (!validWebsite) {
      return {
        ok: false,
        field: "website",
        error: "Website must be a valid http:// or https:// URL.",
      };
    }
  }
  if (!phone && !email && !website) {
    return { ok: false, field: "phone", error: "Contact needs a phone, email, or website." };
  }
  return {
    ok: true,
    block: {
      type: "contact",
      name,
      ...(phone ? { phone } : {}),
      ...(email ? { email } : {}),
      ...(website ? { website } : {}),
    },
  };
}

// Classic scripts execute in document order, so both pages install this
// immutable validator immediately before their existing inline editor script.
// No eval/new Function and no async module/global timing dependency.
export const CONTACT_VALIDATION_CLIENT_SCRIPT =
  `Object.defineProperty(globalThis,"StallCodeContactValidation",{value:Object.freeze({validate:${validateContactBlock.toString()}}),writable:false,configurable:false});`;
