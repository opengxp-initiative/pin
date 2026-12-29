/**
 * The one form in which Pin compares and stores email addresses: Unicode NFKC (so compatibility variants such as
 * full-width letters fold together), then lower case. Sign-in linking, SCIM and administrators' edits all use it,
 * and migration 0022's unique index uses the same expression (`lower(normalize(email, NFKC))`).
 */
export const normalizeEmail = (value: string) => value.trim().normalize('NFKC').toLowerCase();

/** The stored address of a record in normalised form, or '' when it has none. */
export const emailKey = (value: unknown) => (typeof value === 'string' ? normalizeEmail(value) : '');
