// Single source of the D1/SQLite constraint-error convention. D1 surfaces UNIQUE
// violations only as message text; if the wording ever changes, this is the one
// place to fix.
export function isUniqueViolation(err: unknown): boolean {
  return err instanceof Error && err.message.includes("UNIQUE");
}
