// Scheduling, study sessions, reviews and their offline sync.
import type { ScheduledReview } from '../../domain/fsrs/index.js';
import type { CardRow, CardState, Question, RecentSession, ReviewResult, ReviewRow, ReviewSyncStatus, SnapshotCard, SnapshotDeck, StudySession } from '../entities.js';

/** A version-checked session mutation lost to another device. */
export class StaleVersionError extends Error {
  constructor(readonly currentVersion: number) {
    super(`stale session version (current is ${currentVersion})`);
  }
}

export class SessionNotFound extends Error {}

/** A sync item failed validation against server state; the batch continues. */
export class SyncItemRejected extends Error {}

/** The scheduler state of a card, and the reviews behind it. */
export interface CardRepo {
  srsState(qid: number): CardRow | null;
  /** The retention the scheduler runs at: deck override, else the profile's. */
  effectiveRetention(qid: number): number | null;
  /** The cards row as `ReviewRepo.record` writes it. */
  writeScheduled(qid: number, scheduled: ScheduledReview, reviewedAt: string): void;
  listCardStateForDeck(deckId: number): (CardRow & { prompt: string })[];
  restoreCardState(qid: number, fields: Partial<Omit<CardRow, 'question_id'>>): void;
  /** Due SRS cards on notifying decks, counted no further than `cap` when given. */
  countDue(cap?: number): number;
  nextDueMinutes(deckId?: number | null): number | null;
  dueQuestions(deckId: number, limit?: number): Question[];
}

export interface ReviewRepo {
  /** Records a review and advances the SRS state; the canonical grade path. */
  record(qid: number, result: ReviewResult, userAnswer: string, notes?: string): CardState;
  listReviewsForDeck(deckId: number): (ReviewRow & { question_id: number })[];
  importReview(qid: number, ts: string, result: ReviewResult, userAnswer?: string, graderNotes?: string | null): void;
  getLastUserAnswer(qid: number): string | null;
}

export interface SessionRepo {
  create(deckId: number, deviceLabel: string): Promise<string>;
  get(sid: string): StudySession | null;
  findActiveForDeck(deckId: number): StudySession | null;
  /** Abandons every session idle for a week; how many it abandoned. */
  retireIdle(): number;
  /** Active sessions, most recent first; snoozed ones are hidden. */
  listRecent(limit?: number): RecentSession[];
  snooze(sid: string, untilIso: string | null): void;
  listSnoozed(): RecentSession[];
  updateDraft(sid: string, draft: string, expectedVersion: number): number;
  assertAnswerable(sid: string, questionId: number, expectedVersion: number): void;
  recordAnswerSync(
    sid: string,
    questionId: number,
    expectedVersion: number,
    userAnswer: string,
    verdict: Record<string, unknown>,
    state: Record<string, unknown>,
  ): number;
  setGrading(sid: string, questionId: number, workflowId: string, expectedVersion: number): number;
  gradingCompleted(sid: string, questionId: number, verdict: Record<string, unknown>, state: Record<string, unknown>, workflowId: string): void;
  gradingAbandoned(sid: string, workflowId: string): void;
  advance(sid: string, expectedVersion: number): number;
  markCompleted(sid: string): void;
  abandon(sid: string): void;
  abandonAllForDeck(deckId: number): number;
}

export interface OfflineRepo {
  snapshotDecks(): SnapshotDeck[];
  snapshotCards(): SnapshotCard[];
  resolveCardClientId(cardClientId: string): number | null;
  findSrsDeckByLabel(label: string): number | null;
  /** The SRS inbox, or whether the name is taken by a non-SRS deck. */
  findSrsInbox(): { id: number } | { taken: boolean };
  /** The inbox for deck-less cards, created on demand, suffixed past a non-SRS `inbox`. */
  resolveSrsInbox(): number;
  /** The SRS deck labelled `deckName`, created past taken slugs; the inbox when the slug space is exhausted. */
  resolveNamedSrsDeck(deckName: string): number;
  /** Throws `SyncItemRejected` for an unknown or non-SRS deck. */
  createCard(clientId: string, deckId: number, prompt: string, answer: string, answerRegex: string | null): number;
  /** 'applied' or 'logged_no_reschedule'; throws `SyncItemRejected` for an unknown question. */
  applyReview(clientId: string, questionId: number, verdict: ReviewResult, userAnswer: string, reviewedAt: Date, notes: string): ReviewSyncStatus;
}
