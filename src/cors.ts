const HOST_LABELS = '(?:[a-z0-9-]+\\.)*[a-z0-9-]+';

function normaliseOrigin(origin: string): string {
  return origin.trim().replace(/\/+$/, '').toLowerCase();
}

function wildcardToRegExp(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^${escaped.replaceAll('*', HOST_LABELS)}$`);
}

/**
 * Accepts the `ALLOWED_ORIGINS` var as an array, or as a comma-separated string because
 * dashboard and `--var` overrides can only be strings. A `*` within an entry matches one or more
 * subdomain labels, so `https://*.example.com` matches `https://a.b.example.com` but not
 * `https://example.com`.
 */
export function createOriginMatcher(allowedOrigins: string | readonly string[] | undefined): (origin: string | null) => string {
  const entries = (typeof allowedOrigins === 'string' ? allowedOrigins.split(',') : (allowedOrigins ?? []))
    .map(normaliseOrigin)
    .filter(Boolean);

  if (entries.includes('*')) return () => '*';

  const exact = new Set(entries.filter((e) => !e.includes('*')));
  const wildcards = entries.filter((e) => e.includes('*')).map(wildcardToRegExp);

  return (origin) => {
    if (!origin) return '';
    const normalised = normaliseOrigin(origin);
    return exact.has(normalised) || wildcards.some((re) => re.test(normalised)) ? origin : '';
  };
}
