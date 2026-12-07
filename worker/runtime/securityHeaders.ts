/**
 * Browser hardening headers, set on every response the worker answers.
 *
 * Framing is refused outright (`frame-ancestors 'none'` plus the legacy
 * `X-Frame-Options` for browsers that predate it). The full content policy
 * ships as Report-Only: the templates still carry inline scripts and event
 * handlers, so enforcing `script-src` would break pages until those move to
 * nonces or files. The browser reports violations to the console meanwhile.
 */

/** The policy a page should eventually be held to. `clerkHost` is the
 * identity provider's frontend API host, which serves clerk-js and answers
 * its API calls; null when no provider is configured. */
export function contentSecurityPolicy(clerkHost: string | null): string {
  const clerk = clerkHost ? ` https://${clerkHost}` : '';
  const turnstile = ' https://challenges.cloudflare.com';
  return [
    "default-src 'self'",
    `script-src 'self'${clerk}${turnstile}`,
    `connect-src 'self'${clerk}`,
    "img-src 'self' data: https://img.clerk.com",
    "style-src 'self' 'unsafe-inline'",
    "font-src 'self'",
    `frame-src${turnstile}`,
    "worker-src 'self' blob:",
    "manifest-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join('; ');
}

export function securityHeaders(clerkHost: string | null): Record<string, string> {
  return {
    'strict-transport-security': 'max-age=31536000; includeSubDomains',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'strict-origin-when-cross-origin',
    'x-frame-options': 'DENY',
    'content-security-policy': "frame-ancestors 'none'",
    'content-security-policy-report-only': contentSecurityPolicy(clerkHost),
  };
}

/** A copy of `res` carrying the headers; a header the handler already set
 * wins, so a route can loosen or tighten its own policy. */
export function withSecurityHeaders(res: Response, clerkHost: string | null): Response {
  const out = new Response(res.body, res);
  for (const [name, value] of Object.entries(securityHeaders(clerkHost))) {
    if (!out.headers.has(name)) out.headers.set(name, value);
  }
  return out;
}
