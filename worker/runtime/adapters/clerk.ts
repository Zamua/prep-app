// Clerk sessions: RS256 verification over WebCrypto with a single-flight
// JWKS that outlives a failed refetch, the two token sources, the dormant-session read and the hosted URLs.
// No SDK: the session JWT is the whole credential.
import { IdentityUnavailable, type Clock, type Identity, type IdentityProvider, type SignInUrls } from '../../app/ports.js';
import type { AccountDeleter } from '../../app/settings/account.js';
import { b64Decode, b64uDecodeText } from '../../domain/base64.js';
import { parseCookieHeader } from '../../domain/cookies.js';

export const SESSION_COOKIE = '__session';
export const CLIENT_UAT_COOKIE = '__client_uat';
/** Clerk's own default tolerance for a client clock that drifts. */
export const CLOCK_SKEW_MS = 5000;

export interface ClerkEnv {
  CLERK_ISSUER?: string;
  CLERK_JWKS_URL?: string;
  CLERK_AUTHORIZED_PARTIES?: string;
  CLERK_ACCOUNTS_URL?: string;
  CLERK_PUBLISHABLE_KEY?: string;
  CLERK_SECRET_KEY?: string;
}

export interface ClerkConfig {
  issuer: string;
  jwksUrl: string;
  authorizedParties: readonly string[];
  accountsUrl: string;
  publishableKey: string;
  secretKey: string;
}

export class ClerkConfigError extends Error {}

const trimmed = (v: string | undefined) => (v ?? '').trim();

/** Every required var, or the first missing one named. */
export function clerkConfig(env: ClerkEnv): ClerkConfig {
  const need = (name: keyof ClerkEnv): string => {
    const value = trimmed(env[name]);
    if (!value) throw new ClerkConfigError(`${name} must be set when the identity provider is clerk`);
    return value;
  };
  // Checked in declaration order so the message names the first gap.
  const issuer = need('CLERK_ISSUER');
  const jwksUrl = need('CLERK_JWKS_URL');
  const parties = need('CLERK_AUTHORIZED_PARTIES')
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);
  if (parties.length === 0) throw new ClerkConfigError('CLERK_AUTHORIZED_PARTIES must name at least one origin');
  return {
    issuer,
    jwksUrl,
    authorizedParties: parties,
    accountsUrl: need('CLERK_ACCOUNTS_URL').replace(/\/+$/, ''),
    // ClerkJS never bootstraps without it, so session recovery cannot run
    // and the reauth page loops. A deploy missing it must not take traffic.
    publishableKey: need('CLERK_PUBLISHABLE_KEY'),
    secretKey: trimmed(env.CLERK_SECRET_KEY),
  };
}

export interface Jwk {
  kid?: string;
  kty?: string;
  alg?: string;
  n?: string;
  e?: string;
  use?: string;
}

export type JwtPayload = Record<string, unknown>;

const RSA = { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' } as const;

/** Per URL per isolate: the last key set a fetch returned, and the fetch in flight. */
const knownKeys = new Map<string, Jwk[]>();
const inflightKeys = new Map<string, Promise<Jwk[]>>();
const JWKS_TIMEOUT_MS = 5000;

export function resetJwksCache(): void {
  knownKeys.clear();
  inflightKeys.clear();
}

async function fetchJwks(url: string, fetchImpl: typeof fetch, attempt: number): Promise<Jwk[]> {
  let status: number | null = null;
  try {
    const res = await fetchImpl(url, { signal: AbortSignal.timeout(JWKS_TIMEOUT_MS) });
    status = res.status;
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = (await res.json()) as { keys?: Jwk[] };
    if (!body.keys?.length) throw new Error('no keys in the response');
    return body.keys;
  } catch (e) {
    const kind = e instanceof Error ? e.name : typeof e;
    // A parse error quotes the body it choked on.
    const message = kind === 'SyntaxError' ? 'invalid JSON' : String(e instanceof Error ? e.message : e).slice(0, 200);
    console.warn(JSON.stringify({ event: 'jwks-fetch-failed', attempt, status, kind, message }));
    throw e;
  }
}

/**
 * A fresh key set, or IdentityUnavailable. Concurrent callers share the first
 * attempt. The retry is the caller's own fetch: the shared one can fail for
 * reasons that belong to the request that started it.
 */
async function refreshJwks(url: string, fetchImpl: typeof fetch): Promise<Jwk[]> {
  let shared = inflightKeys.get(url);
  if (!shared) {
    shared = fetchJwks(url, fetchImpl, 1);
    inflightKeys.set(url, shared);
    const done = () => void inflightKeys.delete(url);
    shared.then(done, done);
  }
  let keys: Jwk[];
  try {
    keys = await shared;
  } catch {
    try {
      keys = await fetchJwks(url, fetchImpl, 2);
    } catch {
      throw new IdentityUnavailable('the signing keys could not be fetched');
    }
  }
  knownKeys.set(url, keys);
  return keys;
}

/** `unknown` when the set holds no key that settles the question. */
async function checkSignature(keys: Jwk[], kid: string | null, signed: string, signature: Uint8Array): Promise<'ok' | 'bad' | 'unknown'> {
  const match = keys.filter((k) => k.kty === 'RSA' && (kid === null || k.kid === undefined || k.kid === kid));
  const data = new TextEncoder().encode(signed) as unknown as BufferSource;
  for (const jwk of match) {
    let key: CryptoKey;
    try {
      key = await crypto.subtle.importKey('jwk', { kty: 'RSA', n: jwk.n, e: jwk.e, alg: 'RS256', ext: true }, RSA, false, ['verify']);
    } catch {
      continue;
    }
    if (await crypto.subtle.verify(RSA.name, key, signature as unknown as BufferSource, data)) return 'ok';
  }
  // A known kid that did not verify is a bad token, not a stale cache.
  return kid !== null && match.some((k) => k.kid === kid) ? 'bad' : 'unknown';
}

function decodeSegment(segment: string): JwtPayload | null {
  const json = b64uDecodeText(segment);
  if (json === null) return null;
  try {
    const parsed: unknown = JSON.parse(json);
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as JwtPayload) : null;
  } catch {
    return null;
  }
}

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const asString = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);

type RefusalDetail = Record<string, string | boolean>;

/** Why a presented session was not accepted. Never the token or who it names. */
function refused(reason: string, detail: RefusalDetail = {}): null {
  console.warn(JSON.stringify({ event: 'session-refused', reason, ...detail }));
  return null;
}

/**
 * Verifies a Clerk session JWT. A credential that is present but fails any
 * check answers null, exactly as a missing one does: a forged token is an
 * unauthenticated request, not an error the forger can trigger. A token that
 * cannot be checked for want of keys throws IdentityUnavailable instead.
 */
export class ClerkVerifier {
  constructor(
    private readonly config: ClerkConfig,
    private readonly clock: Clock,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  /** `seen` is what the caller knows about the request, for the refusal line. */
  async verify(token: string, seen: RefusalDetail = {}): Promise<JwtPayload | null> {
    const parts = token.split('.');
    if (parts.length !== 3) return refused('malformed', seen);
    const [rawHeader, rawPayload, rawSignature] = parts as [string, string, string];
    const header = decodeSegment(rawHeader);
    const payload = decodeSegment(rawPayload);
    if (!header || !payload) return refused('malformed', seen);
    if (header['alg'] !== 'RS256') return refused('algorithm', seen);
    // Before the signature, so a dead token is refused without needing keys.
    const claim = this.badClaim(payload);
    if (claim) return refused(claim, claim === 'expired' ? { ...seen, pastExpiry: this.pastExpiry(payload) } : seen);
    const signature = b64Decode(rawSignature.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (rawSignature.length % 4)) % 4));
    if (!signature) return refused('malformed', seen);
    const kid = asString(header['kid']);
    if (!(await this.signatureOk(kid, `${rawHeader}.${rawPayload}`, signature))) return refused('signature', seen);
    return payload;
  }

  /** Coarse, to tell a refresh that was late from a tab that slept. */
  private pastExpiry(payload: JwtPayload): string {
    const exp = num(payload['exp']);
    if (exp === null) return 'no-exp';
    const seconds = this.clock.now().getTime() / 1000 - exp;
    return seconds < 30 ? '<30s' : seconds < 120 ? '<120s' : '120s+';
  }

  private async signatureOk(kid: string | null, signed: string, signature: Uint8Array): Promise<boolean> {
    const known = knownKeys.get(this.config.jwksUrl);
    if (known) {
      const verdict = await checkSignature(known, kid, signed, signature);
      if (verdict !== 'unknown') return verdict === 'ok';
    }
    const fresh = await refreshJwks(this.config.jwksUrl, this.fetchImpl);
    return (await checkSignature(fresh, kid, signed, signature)) === 'ok';
  }

  private badClaim(payload: JwtPayload): string | null {
    if (asString(payload['iss']) !== this.config.issuer) return 'issuer';
    if (!asString(payload['sub'])) return 'subject';
    const now = this.clock.now().getTime();
    const exp = num(payload['exp']);
    if (exp === null || exp * 1000 + CLOCK_SKEW_MS <= now) return 'expired';
    const nbf = num(payload['nbf']);
    if (nbf !== null && nbf * 1000 - CLOCK_SKEW_MS > now) return 'not-yet-valid';
    const azp = asString(payload['azp']);
    if (azp !== null && !this.config.authorizedParties.includes(azp)) return 'authorized-party';
    return null;
  }
}

/** `sub`, plus whatever the session template happens to carry. */
export function identityFromClaims(payload: JwtPayload): Identity {
  return {
    subject: String(payload['sub']),
    kind: 'clerk',
    email: asString(payload['email']) ?? asString(payload['primary_email']),
    displayName: asString(payload['name']) ?? asString(payload['full_name']) ?? asString(payload['username']),
    profilePicUrl: asString(payload['picture']) ?? asString(payload['image_url']),
  };
}

/** Query-string encoding: unreserved characters pass, a space becomes `+`. */
export function formUrlEncode(value: string): string {
  let out = '';
  for (const byte of new TextEncoder().encode(value)) {
    const ch = String.fromCharCode(byte);
    if (/[A-Za-z0-9_.\-~]/.test(ch)) out += ch;
    else if (ch === ' ') out += '+';
    else out += `%${byte.toString(16).toUpperCase().padStart(2, '0')}`;
  }
  return out;
}

/** The frontend API host encoded in the publishable key, or null. */
export function frontendApiHost(publishableKey: string): string | null {
  const pk = (publishableKey || '').trim();
  if (!pk || !pk.includes('_')) return null;
  const encoded = pk.split('_').slice(2).join('_');
  const raw = b64Decode(encoded + '='.repeat((4 - (encoded.length % 4)) % 4));
  if (!raw) return null;
  const host = new TextDecoder('utf-8').decode(raw).replace(/\$+$/, '').trim();
  return host || null;
}

/** Only a browser Clerk has marked is worth a line: a visitor has neither cookie. */
function missingSession(request: Request): null {
  const cookies = parseCookieHeader(request.headers.get('cookie'));
  const uat = cookies[CLIENT_UAT_COOKIE]?.trim();
  if (uat === undefined) return null;
  if (uat !== '0') return refused('no-session-cookie');
  return cookies[SESSION_COOKIE] ? refused('client-uat-zero') : null;
}

export class ClerkProvider implements IdentityProvider {
  readonly name = 'clerk';

  constructor(
    private readonly config: ClerkConfig,
    private readonly verifier: ClerkVerifier,
  ) {}

  async identify(request: Request): Promise<Identity | null> {
    const token = bearerOrSessionCookie(request);
    if (!token) return missingSession(request);
    const uat = parseCookieHeader(request.headers.get('cookie'))[CLIENT_UAT_COOKIE]?.trim();
    const payload = await this.verifier.verify(token, { clientUat: Boolean(uat) && uat !== '0' });
    return payload ? identityFromClaims(payload) : null;
  }

  /**
   * `__client_uat` is Clerk's durable "user auth timestamp" on the app's
   * own domain: non-zero means ClerkJS holds a live client session even
   * though the short-lived `__session` JWT has expired.
   */
  hasDormantSession(request: Request): boolean {
    const uat = parseCookieHeader(request.headers.get('cookie'))[CLIENT_UAT_COOKIE];
    return Boolean(uat && uat.trim() !== '0');
  }

  urls(): SignInUrls {
    const back = formUrlEncode(`${this.config.authorizedParties[0]}/`);
    return {
      sign_in: `${this.config.accountsUrl}/sign-in?redirect_url=${back}`,
      sign_up: `${this.config.accountsUrl}/sign-up?redirect_url=${back}`,
      sign_out: `${this.config.accountsUrl}/sign-out?redirect_url=${back}`,
      account: `${this.config.accountsUrl}/user`,
    };
  }

  get publishableKey(): string {
    return this.config.publishableKey;
  }

  get frontendApiHost(): string | null {
    return frontendApiHost(this.config.publishableKey);
  }

  get secretKey(): string {
    return this.config.secretKey;
  }
}

export function bearerOrSessionCookie(request: Request): string | null {
  const authorization = request.headers.get('authorization') ?? '';
  const space = authorization.indexOf(' ');
  if (space > 0 && authorization.slice(0, space).toLowerCase() === 'bearer') {
    const value = authorization.slice(space + 1).trim();
    if (value) return value;
  }
  // `__client_uat=0` is ClerkJS saying the client has no session. It can
  // leave a still-unexpired `__session` behind (a deleted user's), and
  // Clerk's own backend reads that pair as signed out.
  const cookies = parseCookieHeader(request.headers.get('cookie'));
  if (cookies[CLIENT_UAT_COOKIE]?.trim() === '0') return null;
  return cookies[SESSION_COOKIE] ?? null;
}

/** Bounds a hung Clerk API, which would otherwise hold the request open. */
const DELETE_TIMEOUT_MS = 10_000;

/** `DELETE /v1/users/<id>` with the secret key. The `user.deleted` webhook
 * wipes the cell, so this only touches Clerk. Any answer but a 2xx is a
 * failure, a 404 included: it is what a key from another Clerk instance
 * gets for every user. */
export class ClerkAccountDeleter implements AccountDeleter {
  constructor(
    private readonly config: ClerkConfig,
    private readonly fetchImpl: typeof fetch = (input, init) => fetch(input, init),
  ) {}

  async deleteUpstream(subject: string): Promise<void> {
    const res = await this.fetchImpl(`https://api.clerk.com/v1/users/${encodeURIComponent(subject)}`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${this.config.secretKey}` },
      signal: AbortSignal.timeout(DELETE_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`clerk refused the delete: HTTP ${res.status}`);
  }
}
