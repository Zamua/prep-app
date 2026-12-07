// The account: its row, its data as a whole, the directory and the user cell.
import type { ActivityEvent } from '../../domain/activity.js';
import type { StepOutput } from '../../domain/jobs/ledger.js';
import type { AccountRows } from '../../domain/limits.js';
import type { CardState, CellSnapshot, DirectoryUser, InstantCard, InstantDeckResult, MergeAudit, MergeMarker, MigrationStatus, MigrationWrite, NotificationPrefs, Profile, ProfileClaims, SyncOutcome, SyncStatus, Tombstone, TombstoneReason } from '../entities.js';
import type { AgentConfig } from './agents.js';
import type { DeckRepo, QuestionRepo } from './decks.js';
import type { ByokRepo, TokenRepo } from './identity.js';
import type { InstantRepo } from './instant.js';
import type { JobProgressRepo, JobStatusRepo, JobStatusWrite, JobStepRequest } from './jobs.js';
import type { NotifyRepo, PushSubRepo } from './notify.js';
import type { Transactions } from './shared.js';
import type { CardRepo, OfflineRepo, ReviewRepo, SessionRepo } from './study.js';
import type { TriviaRepo } from './trivia.js';

export interface IdempotencyRepo {
  findGrading(key: string): CardState | null;
  recordGrading(key: string, questionId: number, state: CardState): void;
  findSync(clientId: string): SyncOutcome | null;
  recordSync(clientId: string, kind: SyncOutcome['kind'], status: SyncStatus, questionId: number | null): void;
  findQuestion(key: string): number | null;
  recordQuestion(key: string, questionId: number): void;
  /** A whole write step's result, for a step whose ops are not each keyed on
   * their own: a redelivery answers from here instead of re-deriving it from
   * rows its first run already wrote. */
  findStepResult(key: string): unknown | null;
  recordStepResult(key: string, result: unknown): void;
}

export interface PrefsRepo {
  /** The account row, or null before the first upsert. */
  get(): Profile | null;
  /** Creates or refreshes the row and bumps `last_seen_at`; COALESCE keeps set claims. */
  upsert(id: string, claims?: ProfileClaims): Profile;
  /** Bumps `last_seen_at` only; inserts nothing on a miss. */
  touch(): void;
  createAnonymous(id: string, displayName: string): Profile;
  accountRows(): AccountRows;
  getEditorInputMode(): string;
  setEditorInputMode(mode: string): void;
  getNotificationPrefs(): NotificationPrefs;
  setNotificationPrefs(prefs: NotificationPrefs): void;
  getActiveByokProvider(): string | null;
  setActiveByokProvider(provider: string | null): void;
  getDesiredRetention(): number | null;
  setDesiredRetention(retention: number | null): void;
  getIdBase(): number;
  setIdBase(base: number): void;
}

export interface ExportRepo {
  dump(): CellSnapshot;
  /** The named columns of the named tables, plus the profile: the merge's
   * read of an account that is not moving. */
  project(columns: Readonly<Record<string, readonly string[]>>): CellSnapshot;
  /**
   * Writes rows keyed by their primary key; user columns are dropped.
   * Returns rows written per table.
   *
   * `conflict: 'ignore'` keeps the row the cell already holds, which is the
   * merge's rule: two cells mint from disjoint id blocks, so a collision is
   * a bug. `conflict: 'update'` overwrites a row that differs, which is the
   * migration's: the second pass exists to carry what the window changed.
   */
  importRows(snapshot: CellSnapshot, opts: { idempotentBy: 'id'; conflict: 'ignore' | 'update' }): Record<string, number>;
  /** The migrated `profile` row, columns verbatim. `last_seen_at` is the
   * anonymous reaper's only input, so the clock-stamped `prefs.upsert`
   * cannot stand in for this. Keyed by `id`: a replay writes the same row. */
  importProfile(row: Readonly<Record<string, unknown>>): void;
  /** Rows per data table and whether the profile is there: the resume point. */
  counts(): { profile: boolean; tables: Record<string, number> };
  /** Every data row, the profile kept. */
  wipe(): void;
}

export interface TombstoneRepo {
  get(): Tombstone | null;
  /** Written right after `deleteAll`; creates its own table. */
  write(reason: TombstoneReason, at: string, formerBytes: number): void;
  stampScrubbed(at: string): void;
  databaseSize(): number;
  /** The zero-fill scrub to `former_bytes`, its own RPC; idempotent. */
  scrub(at: string): void;
}

/** Every repository of one user cell, over its storage. */
export interface UserRepos {
  decks: DeckRepo;
  questions: QuestionRepo;
  cards: CardRepo;
  reviews: ReviewRepo;
  sessions: SessionRepo;
  trivia: TriviaRepo;
  notify: NotifyRepo;
  pushSubs: PushSubRepo;
  byok: ByokRepo;
  tokens: TokenRepo;
  idempotency: IdempotencyRepo;
  prefs: PrefsRepo;
  jobs: JobStatusRepo;
  jobProgress: JobProgressRepo;
  offline: OfflineRepo;
  export: ExportRepo;
  instant: InstantRepo;
  tombstone: TombstoneRepo;
  tx: Transactions;
}

/** Usage events for aggregate counts. `record` never rejects. */
export interface ActivityLog {
  /** False where nothing is written, so nothing need be counted. */
  readonly enabled: boolean;
  record(actorId: string, events: readonly ActivityEvent[]): Promise<void>;
}

export interface Directory {
  /** Idempotent: an existing id keeps its idx. */
  register(id: string, isAnonymous: boolean, at: string, opts?: { idx?: number }): Promise<{ idx: number }>;
  lookup(id: string): Promise<DirectoryUser | null>;
  /** Null while a reap claim holds `anonId`: the reaper is deleting it. */
  beginMerge(anonId: string, targetId: string, at: string): Promise<{ auditId: number; marker: MergeMarker } | null>;
  completeMerge(auditId: number, counts: Record<string, number>, at: string): Promise<void>;
  failMerge(auditId: number, error: string, at: string): Promise<void>;
  /** Counts this attempt against the marker and returns the count, so a merge
   * that fails the same way every time gives up instead of retrying forever. */
  noteMergeAttempt(anonId: string): Promise<number>;
  marker(anonId: string): Promise<MergeMarker | null>;
  clearMarker(anonId: string): Promise<void>;
  previousIds(targetId: string): Promise<string[]>;
  audit(auditId: number): Promise<MergeAudit | null>;
  tombstone(id: string, reason: TombstoneReason, at: string): Promise<void>;
  tombstoneOf(id: string): Promise<{ reason: TombstoneReason; at: string } | null>;
  remove(id: string): Promise<void>;
  listAnonymous(after: string | null, limit: number): Promise<DirectoryUser[]>;
  /** Takes `id` for deletion unless a merge marker holds it, in the same
   * transaction as the marker check; a claim replaces any earlier one. */
  claimReap(id: string, at: string): Promise<boolean>;
  releaseReap(id: string): Promise<void>;
}

export interface Precheck {
  exists: boolean;
  isAnonymous: boolean;
  tombstoned: TombstoneReason | null;
}

/** The two profile columns an anonymous account may have set. */
export interface CarriedPreferences {
  desired_retention: number | null;
  editor_input_mode: string | null;
}

/** The RPC surface of one user cell as another cell or the router sees it. */
export interface UserCellRpc {
  precheck(): Promise<Precheck>;
  /** `idx` seeds the id block on the first contact; later calls keep the row's. */
  upsert(id: string, claims: ProfileClaims, at: string, idx?: number): Promise<Profile>;
  dump(): Promise<CellSnapshot>;
  /** What a merge into this cell reads of it: the policy's target columns. */
  mergeView(): Promise<CellSnapshot>;
  importRows(snapshot: CellSnapshot): Promise<Record<string, number>>;
  /** One migration chunk, in one transaction: it lands whole or not at all,
   * so a run killed mid-user leaves no half-row. Returns rows inserted. */
  importChunk(write: MigrationWrite): Promise<Record<string, number>>;
  /** What this cell already holds, for the importer's resume point. */
  migrationStatus(): Promise<MigrationStatus>;
  /** COPY-IF-NULL of the merge's carried profile columns; counts what moved. */
  carryPreferences(carried: CarriedPreferences): Promise<Record<string, number>>;
  destroy(reason: TombstoneReason, at: string): Promise<void>;
  scrub(at: string): Promise<void>;
  createInstantDeck(input: {
    displayName: string;
    cards: readonly InstantCard[];
    mint: { id: string; displayName: string; idx: number } | null;
    at: string;
  }): Promise<InstantDeckResult>;
  lastSeenAt(): Promise<string | null>;
  /** Which credential funds this owner's next LLM step. Read once per step,
   * never cached: a revoked key must stop the step after it. */
  agentConfig(): Promise<AgentConfig>;
  /** One transaction: `active_workflows`, `job_progress` and the
   * notification rules. Idempotent by `(jobId, transition)`. */
  jobStatus(write: JobStatusWrite): Promise<void>;
  /** Runs a write step here, where the repositories and the idempotency
   * ledgers are, so a step row and a data row cannot disagree. */
  applyJobStep(step: JobStepRequest): Promise<StepOutput>;
  /** This owner's jobs that have not reached a terminal status, read before a
   * deletion: they have to be stopped before the cell is emptied. */
  activeJobIds(): Promise<string[]>;
}

export interface UserCells {
  cell(id: string): UserCellRpc;
}
