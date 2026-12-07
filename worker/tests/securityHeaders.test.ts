// Every response carries the hardening headers: pages, assets, liveness and
// errors alike. The content policy is enforced.
import { describe, expect, it } from 'vitest';
import { NO_AUTH_URLS } from '../app/pageContext.js';
import { contentSecurityPolicy, withSecurityHeaders } from '../runtime/securityHeaders.js';
import worker from '../runtime/worker.js';
import { fakeEnv, req } from './helpers.js';

const ENFORCED = {
  'strict-transport-security': 'max-age=31536000; includeSubDomains',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'strict-origin-when-cross-origin',
  'x-frame-options': 'DENY',
  'content-security-policy': contentSecurityPolicy(NO_AUTH_URLS),
};

describe('security headers', () => {
  it.each(['/', '/healthz', '/readyz', '/no-such-page', '/static/css/fonts.css'])('%s carries them', async (path) => {
    const res = await worker.fetch(req(path), fakeEnv());
    for (const [name, value] of Object.entries(ENFORCED)) expect(res.headers.get(name), name).toBe(value);
    expect(res.headers.has('content-security-policy-report-only')).toBe(false);
  });

  it('a misconfigured worker still sends them', async () => {
    const res = await worker.fetch(req('/'), fakeEnv({ PREP_ENV: 'prod', PREP_TEST_MODE: '0', CLERK_ISSUER: 'https://half.example' }));
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
  });

  it('the policy admits the identity provider and Turnstile', () => {
    const csp = contentSecurityPolicy({
      ...NO_AUTH_URLS,
      clerkFrontendApiHost: 'clerk.example.test',
      signIn: 'https://accounts.example.test/sign-in?redirect_url=x',
      signUp: 'https://accounts.example.test/sign-up?redirect_url=x',
    });
    expect(csp).toContain("script-src 'self' https://clerk.example.test https://challenges.cloudflare.com;");
    expect(csp).toContain("connect-src 'self' https://clerk.example.test;");
    expect(csp).toContain('frame-src https://challenges.cloudflare.com;');
    expect(csp).toContain("form-action 'self' https://clerk.example.test https://accounts.example.test;");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain('report-uri /csp-report');
  });

  it('allows no inline script and no eval', () => {
    const csp = contentSecurityPolicy(NO_AUTH_URLS);
    expect(csp).toContain("script-src 'self' https://challenges.cloudflare.com;");
    expect(csp).toContain("form-action 'self';");
    expect(csp).not.toContain('unsafe-eval');
    expect(csp.match(/script-src[^;]*/)![0]).not.toContain('unsafe-inline');
  });

  it('a header the handler set wins', () => {
    const res = withSecurityHeaders(new Response('x', { headers: { 'referrer-policy': 'no-referrer' } }), NO_AUTH_URLS);
    expect(res.headers.get('referrer-policy')).toBe('no-referrer');
    expect(res.headers.get('x-frame-options')).toBe('DENY');
  });
});
