/**
 * Strict institutional email parser.
 * Returns the canonical (lowercase, trimmed) address, or null when it is not exactly
 * `local-part@<domain>`. Never uses a suffix check, so `a@knit.ac.in.example.com` and
 * `a@sub.knit.ac.in` are rejected. Plus-addressing, quoted local parts and consecutive
 * dots are rejected so one mailbox cannot own several accounts.
 */
export function parseCollegeEmail(input: unknown, domain: string): string | null {
  if (typeof input !== 'string') return null;
  const value = input.trim().toLowerCase();
  if (value.length === 0 || value.length > 254) return null;
  const parts = value.split('@');
  if (parts.length !== 2) return null;
  const [local, host] = parts as [string, string];
  if (host !== domain.toLowerCase()) return null;
  if (local.includes('..')) return null;
  if (!/^[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?$/.test(local)) return null;
  return `${local}@${host}`;
}
