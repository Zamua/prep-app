/**
 * Browser hardening headers, set on every response the worker answers.
 *
 * Framing is refused outright (`frame-ancestors 'none'` plus the legacy
 * `X-Frame-Options` for browsers that predate it). The content policy is
 * enforced and admits script files only: no inline script, no inline event
 * handler, no eval. Violations are posted to the report sink.
 */
import type { AuthUrls } from '../app/pageContext.js';
import { CSP_REPORT_PATH } from './cspReport.js';

/** The identity provider's frontend API host serves clerk-js and answers its
 * API calls. Its hosted pages are form targets too: a form posted on an
 * expired session redirects to sign-in, and `form-action` covers redirects.
 * Card markdown may link images anywhere, hence `https:` images. */
export function contentSecurityPolicy(urls: AuthUrls): string {
  const clerk = urls.clerkFrontendApiHost ? ` https://${urls.clerkFrontendApiHost}` : '';
  const hosted = [urls.signIn, urls.signUp].flatMap((u) => (u && /^https:\/\//.test(u) ? [` ${new URL(u).origin}`] : []));
  const formTargets = [...new Set([clerk, ...hosted])].join('');
  const turnstile = ' https://challenges.cloudflare.com';
  return [
    "default-src 'self'",
    `script-src 'self'${clerk}${turnstile}`,
    `connect-src 'self'${clerk}`,
    "img-src 'self' data: https:",
    "style-src 'self' 'unsafe-inline'",
    "font-src 'self'",
    `frame-src${turnstile}`,
    "worker-src 'self' blob:",
    "manifest-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    `form-action 'self'${formTargets}`,
    "frame-ancestors 'none'",
    `report-uri ${CSP_REPORT_PATH}`,
  ].join('; ');
}

export function securityHeaders(urls: AuthUrls): Record<string, string> {
  return {
    'strict-transport-security': 'max-age=31536000; includeSubDomains',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'strict-origin-when-cross-origin',
    'x-frame-options': 'DENY',
    'content-security-policy': contentSecurityPolicy(urls),
  };
}

/** A copy of `res` carrying the headers; a header the handler already set
 * wins, so a route can loosen or tighten its own policy. */
export function withSecurityHeaders(res: Response, urls: AuthUrls): Response {
  const out = new Response(res.body, res);
  for (const [name, value] of Object.entries(securityHeaders(urls))) {
    if (!out.headers.has(name)) out.headers.set(name, value);
  }
  return out;
}
