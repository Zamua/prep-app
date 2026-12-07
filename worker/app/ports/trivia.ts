// The trivia queue and its sessions.
import type { ActiveTriviaSession, DoneItem, NextCard, TriviaDeckStats, TriviaQueueEntry, TriviaSession } from '../entities.js';

export interface TriviaRepo {
  appendCard(questionId: number, deckId: number): TriviaQueueEntry;
  pickNextForDeck(deckId: number): NextCard | null;
  listQueueForDeck(deckId: number): (TriviaQueueEntry & { prompt: string })[];
  importEntry(questionId: number, queuePosition: number, opts?: { lastAnsweredAt?: string | null; lastAnsweredCorrectly?: number | null }): void;
  markAnswered(questionId: number, correct: boolean): void;
  /** Answers `markAnswered` has recorded through this repository. */
  answersRecorded(): number;
  setLastCorrectness(questionId: number, correct: boolean): void;
  countUnanswered(deckId: number): number;
  deckStats(deckId: number): TriviaDeckStats;
  /** Queued and never-answered rows of a deck, each counted no further than its cap. */
  queueCounts(deckId: number, cap: { queued: number; unanswered: number }): { queued: number; unanswered: number };
  hasAnswerSince(deckId: number, ts: string | null): boolean;
  countPendingReview(deckId: number): number;
  pickSessionForDeck(deckId: number, opts?: { targetSize?: number; freshTarget?: number }): NextCard[];
  promptForQuestion(questionId: number): string | null;
  existingPrompts(deckId: number): string[];

  getActiveSessionForDeck(deckId: number): TriviaSession | null;
  listActiveSessions(): ActiveTriviaSession[];
  snoozeActiveForDeck(deckId: number, untilIso: string | null): number;
  listSnoozedSessions(): ActiveTriviaSession[];
  startOrResume(deckId: number, state: { queue: readonly number[]; done: readonly DoneItem[] }): Promise<TriviaSession>;
  replaceActive(deckId: number, state: { queue: readonly number[] }): Promise<TriviaSession>;
  persistState(deckId: number, state: { queue: readonly number[]; done: readonly DoneItem[] }): void;
  completeSession(deckId: number): void;
  abandonAllSessionsForDeck(deckId: number): number;
}
