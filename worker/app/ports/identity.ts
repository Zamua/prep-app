// Who a request is, and the secrets held for them.
import type { ApiTokenMetadata, CredentialMetadata } from '../entities.js';

/** Where a subject came from; the cell's gates branch on it. */
export type IdentityKind = 'clerk' | 'fake' | 'anon' | 'pat';

export interface Identity {
  subject: string;
  kind: IdentityKind;
  displayName: string | null;
  email: string | null;
  profilePicUrl: string | null;
}

/** `null` for any flow a provider does not have; the template hides it. */
export interface SignInUrls {
  sign_in: string | null;
  sign_up: string | null;
  sign_out: string | null;
  account: string | null;
}

/** A credential that could be neither accepted nor refused: the request fails, its sender stays who they were. */
export class IdentityUnavailable extends Error {}

export interface IdentityProvider {
  readonly name: string;
  /** A credential that fails verification is an unauthenticated request. Throws only IdentityUnavailable. */
  identify(request: Request): Promise<Identity | null>;
  /** The browser holds evidence of a session these credentials no longer prove. */
  hasDormantSession(request: Request): boolean;
  urls(): SignInUrls;
}

/** Why a signed webhook was not accepted; the route maps it to a status. */
export type WebhookFailure = 'no_secret' | 'missing_headers' | 'bad_timestamp' | 'bad_signature';

export interface WebhookVerifier {
  /** null when the request is authentic. */
  verify(request: Request, body: string, now: Date): Promise<WebhookFailure | null>;
}

/** Ciphertext in, ciphertext out: the `Cipher` port wraps it. */
export interface ByokRepo {
  store(provider: string, ciphertext: string, keyPrefix: string): CredentialMetadata;
  delete(provider: string): boolean;
  touchLastUsed(provider: string): void;
  getCiphertext(provider: string): string | null;
  metadata(provider: string): CredentialMetadata | null;
  listProviders(): string[];
}

export interface TokenRepo {
  insert(tokenHash: string, keyPrefix: string, label: string | null): ApiTokenMetadata;
  list(): ApiTokenMetadata[];
  delete(tokenId: number): boolean;
  /** Touches `last_used_at`; null when no row matches the hash. */
  lookup(tokenHash: string): { id: number } | null;
}

export interface Signer {
  sign(payload: string): Promise<Uint8Array>;
}

export class DecryptionError extends Error {}

export interface Cipher {
  encrypt(plaintext: string): Promise<string>;
  /** Throws `DecryptionError`. */
  decrypt(ciphertext: string): Promise<string>;
}
