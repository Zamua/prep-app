// Instant generation and its global limiter.
import type { Refusal } from '../../domain/instant/limiter.js';
import type { InstantCard, InstantDeckResult } from '../entities.js';

/** The account, deck and cards of an instant generation in one transaction. */
export interface InstantRepo {
  createInstantDeck(displayName: string, cards: readonly InstantCard[], mint: { id: string; displayName: string } | null): InstantDeckResult;
}

export interface Reservation {
  id: number;
}

export type ReserveResult = { reservation: Reservation } | { refusal: Refusal };

export interface Limiter {
  reserve(req: { ip: string; topicChars: number; userId: string | null; userIsAnonymous: boolean | null; at: string }): Promise<ReserveResult>;
  resolve(id: number, outcome: 'ok' | 'failed_spent' | 'failed_free', cards: number | null, userId: string | null): Promise<void>;
  /** The merge's reassign rule over the ledger this cell owns, not a user
   * cell's; returns the rows moved. */
  reassign(fromId: string, toId: string): Promise<number>;
}

/** The seed's reset of the global instant ledger. Not part of
 * serving: a durable limiter cell would otherwise carry one run's spend
 * into the next against a clock that never advances. */
export interface LedgerReset {
  wipe(): void;
}
