// Decks, their cards, and the formats they travel in.
import type { TransformCard, TransformDeck } from '../../domain/jobs/snapshot.js';
import type { Deck, DeckCard, DeckMeta, DeckSummary, DeckType, NewQuestion, Question, TriviaSourceMeta } from '../entities.js';

export class QuestionNotFound extends Error {}

/** UNIQUE(name) on decks. */
export class DeckNameTaken extends Error {}

export interface DeckRepo {
  /** Creates with no context prompt when missing; the cap gates the create only. */
  getOrCreate(name: string): number;
  findId(name: string): number | null;
  findName(deckId: number): string | null;
  getType(deckId: number): DeckType | null;
  getMeta(deckId: number): DeckMeta;
  getTriviaSourceMeta(deckId: number): TriviaSourceMeta | null;
  /** Throws `DeckNameTaken` on a slug collision. */
  create(name: string, opts?: { contextPrompt?: string | null; displayName?: string | null }): number;
  updateDisplayName(name: string, displayName: string): boolean;
  getContextPrompt(name: string): string | null;
  updateContextPrompt(name: string, contextPrompt: string): void;
  /** False when the source is missing or the new slug is taken. */
  rename(oldName: string, newName: string): boolean;
  /** Rows removed (0 or 1); the subtree cascades. */
  delete(name: string): number;
  listSummaries(): DeckSummary[];
  /** Every deck's slug and display name, in `listSummaries` order, without its cards. */
  listNames(): { name: string; display_name: string | null }[];
  /** Every deck for the reorganize prompt, by name, cards excluded. */
  listForTransform(): Omit<TransformDeck, 'cards'>[];
  dueBreakdown(): [name: string, due: number][];
  createTrivia(name: string, opts: { topic: string; intervalMinutes: number; displayName?: string | null }): number;
  listTriviaDecks(): Deck[];
  recordNotificationFire(deckId: number, ts: string, ignoredStreak: number): void;
  resetIgnoredStreakForDeck(deckId: number): void;
  /** Throws `RangeError` outside `TRIVIA_INTERVAL_MINUTES`. */
  setNotificationInterval(deckId: number, minutes: number): boolean;
  getTriviaSessionSize(deckId: number): number;
  /** Throws `RangeError` outside `TRIVIA_SESSION_SIZE`. */
  setTriviaSessionSize(deckId: number, size: number): boolean;
  setNotificationsEnabled(deckId: number, enabled: boolean): boolean;
  muteNotificationsUntil(deckId: number, untilIso: string | null): boolean;
  setPinned(deckId: number, pinned: boolean): boolean;
  getDesiredRetention(deckId: number): number | null;
  setDesiredRetention(deckId: number, retention: number | null): boolean;
}

export interface QuestionRepo {
  /** Seeds the cards row for an SRS deck; trivia decks queue instead. */
  add(deckId: number, q: NewQuestion): number;
  /** Throws `QuestionNotFound`. SRS state survives the edit. The card form
   * carries no explanation, so that column stays as it stands. */
  update(qid: number, q: NewQuestion): void;
  /** `update` plus the explanation: a transform returns the card's whole new
   * shape, so the field the form cannot reach moves with the rest. */
  replace(qid: number, q: NewQuestion): void;
  /** Writes only while the stored regex is still `expected`, the value the
   * grade was asked against, so an alternative another grade learned
   * meanwhile is kept. False when no row changed. */
  setAnswerRegex(qid: number, regex: string, expected: string | null): boolean;
  get(qid: number): Question | null;
  moveToDeck(questionIds: readonly number[], destDeckId: number): number;
  listInDeck(deckId: number): DeckCard[];
  /** At most `limit` cards, newest first, older than `before` when given. */
  newestInDeck(deckId: number, limit: number, before: number | null): DeckCard[];
  /** The deck's unsuspended cards due by `at`. */
  dueInDeck(deckId: number, at: string): number;
  /** Every card of the deck as `get` reads it, by id. */
  listFullInDeck(deckId: number): Question[];
  countInDeck(deckId: number): number;
  /** One card as the transform prompt shows it; the Go loader took no
   * suspended filter here, since the user named this card. */
  cardForTransform(qid: number): TransformCard | null;
  /** A deck's cards for the transform prompt: unsuspended, by id. */
  cardsForTransform(deckId: number): TransformCard[];
  promptsInDeck(deckId: number): string[];
  /** The deck's card with this prompt under Go's `LOWER(TRIM(prompt))`
   * compare, or null: the trivia insert's dedupe, one indexed lookup. */
  findByPrompt(deckId: number, prompt: string): number | null;
  setSuspended(qid: number, suspended: boolean): void;
  delete(qid: number): boolean;
}

export interface ZipEntry {
  name: string;
  bytes: Uint8Array;
}

export interface ZipReadOptions {
  /** Inflate only these names. Everything else is skipped in the central
   * directory, so an archive's unread bulk costs nothing. */
  only?: readonly string[];
  /** Ceiling on one inflated entry. */
  maxEntryBytes?: number;
  /** Ceiling on the sum of the inflated entries, which is what the heap
   * actually holds; `maxEntryBytes` alone bounds nothing when an archive
   * carries many entries, or many under one name. */
  maxTotalBytes?: number;
}

/** The archive container. `.prepdeck` is written through it, `.apkg` is read
 * through it, and both are bounded before anything inflates. */
export interface ZipCodec {
  /** Entries in central-directory order, restricted to `only` when given.
   * Throws `NotAZip`, or `ZipEntryTooLarge` when an entry or the selection's
   * total declares more than its ceiling - the declarations are read first,
   * so a bomb never expands. */
  read(blob: Uint8Array, opts?: ZipReadOptions): ZipEntry[];
  /** Stored, no compression, fixed 1980 stamp: two exports of an unchanged
   * deck are byte-identical. */
  write(entries: readonly ZipEntry[]): Uint8Array;
}

export class NotAZip extends Error {}

export class ZipEntryTooLarge extends Error {}

/** The blob is not an Anki package: unreadable zip, or no collection inside. */
export class NotAnApkg extends Error {}

export interface ApkgNote {
  id: number;
  flds: string;
}

export interface ApkgReader {
  /** Every `notes` row of the packaged collection, by id. Only the collection
   * entry is inflated; the media an `.apkg` carries is never read. Throws
   * `NotAnApkg`. */
  notes(blob: Uint8Array, opts?: { maxEntryBytes?: number; maxTotalBytes?: number }): Promise<ApkgNote[]>;
}

/** The `col` row. The four JSON columns arrive as values and are serialized
 * by the adapter, so the app layer never names a wire encoding. */
export interface ApkgCollection {
  id: number;
  crt: number;
  mod: number;
  scm: number;
  ver: number;
  dty: number;
  usn: number;
  ls: number;
  conf: unknown;
  models: unknown;
  decks: unknown;
  dconf: unknown;
  tags: unknown;
}

export interface ApkgNoteRow {
  id: number;
  guid: string;
  mid: number;
  mod: number;
  usn: number;
  tags: string;
  flds: string;
  sfld: string;
  csum: number;
  flags: number;
  data: string;
}

export interface ApkgCard {
  id: number;
  nid: number;
  did: number;
  ord: number;
  mod: number;
  usn: number;
  type: number;
  queue: number;
  due: number;
  ivl: number;
  factor: number;
  reps: number;
  lapses: number;
  left: number;
  odue: number;
  odid: number;
  flags: number;
  data: string;
}

export interface ApkgWriter {
  build(col: ApkgCollection, notes: readonly ApkgNoteRow[], cards: readonly ApkgCard[]): Promise<Uint8Array>;
}
