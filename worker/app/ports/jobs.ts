// Durable jobs: the runner, the job cell and what it writes.
import type { LedgerCommit, LedgerRows } from '../../domain/jobs/ledger.js';
import type { GradeCard, TransformCard, TransformDeck, TransformScope } from '../../domain/jobs/snapshot.js';
import type { ActiveWorkflow } from '../entities.js';

export interface JobStatusRepo {
  register(job: {
    workflowId: string;
    workflowType: string;
    deckId: number | null;
    deckName: string | null;
    urlPath: string;
    initialStatus?: string;
  }): void;
  get(workflowId: string): ActiveWorkflow | null;
  updateStatus(workflowId: string, status: string): void;
  setTerminalAt(workflowId: string, terminalAt?: string | null): void;
  markNotified(workflowId: string, kind: 'action' | 'terminal'): void;
  /** Active plus recently terminal rows, newest first; the bucket sort is the caller's. */
  listForUser(opts?: { recentTerminalWindowSeconds?: number }): ActiveWorkflow[];
  cleanupStaleTerminal(opts?: { windowSeconds?: number }): number;
  listNonTerminal(): ActiveWorkflow[];
  pruneTerminalOlderThan(opts?: { windowSeconds?: number }): number;
  /** Per deck, when its most recent job of this type started, terminal or not. */
  lastStartedByDeck(workflowType: string): Map<number, string>;
  /** The oldest `terminal_at` there is, or null when no row is terminal. */
  earliestTerminalAt(): string | null;
}

export class RunnerUnavailable extends Error {}

/** The tier cap is not optional either: a start that omits it hands the free
 * tier's shared credential an uncapped call. Zero means uncapped. */
export interface PlanGenerateInput {
  deckId: number;
  deckName: string;
  prompt: string;
  maxCards: number;
}

/** The snapshot fields are not optional: an LLM step has no repositories, so
 * a start that omits them shows the model an empty library. */
export interface TransformJobInput {
  scope: TransformScope;
  targetId: number;
  prompt: string;
  /** Null for reorganize, which spans decks. */
  deckName: string | null;
  /** The owning deck's standing description, '' when it has none. */
  deckContextPrompt: string;
  /** The card (card scope) or the deck's unsuspended cards (deck scope). */
  cards: TransformCard[];
  /** Every deck with its cards; reorganize only, empty otherwise. */
  decks: TransformDeck[];
}

export interface TriviaGenerateInput {
  deckId: number;
  deckName: string;
  topic: string;
  /** The tier's per-call ceiling; zero takes `DEFAULT_BATCH_SIZE`. */
  batchSize: number;
  /** The deck's current prompts, read here because the generate step holds no
   * repositories: an empty list tells the model the deck is empty. */
  existing: string[];
}

export interface GradeAnswerInput {
  questionId: number;
  deckName: string;
  userAnswer: string;
  idk: boolean;
  sessionId?: string;
  /** The question as the prompt shows it, read before the job starts. */
  card: GradeCard;
}

/** One entry per job kind; `JobKind` is its key set, so a kind added without
 * an input shape is a compile error rather than an untyped record. */
export interface JobInputs {
  PlanGenerate: PlanGenerateInput;
  Transform: TransformJobInput;
  TriviaGenerate: TriviaGenerateInput;
  GradeAnswer: GradeAnswerInput;
}

export type JobKind = keyof JobInputs;

export type JobInput = JobInputs[JobKind];

/** What a partial renders: the status literal and the progress keys under it. */
export interface JobStatus {
  status: string;
  progress: Record<string, unknown>;
}

/** A status with the transition that produced it: what a JobCell answers, so
 * the caller can apply the write itself instead of waiting for the alarm. */
export interface JobTransition extends JobStatus {
  transition: number;
}

export interface WorkflowRunner {
  /** Throws `RunnerUnavailable` on a deploy with jobs off. */
  start<K extends JobKind>(
    kind: K,
    input: JobInputs[K],
    opts?: { idempotencyKey?: string },
  ): Promise<{ workflowId: string }>;
  /** The post-signal status, so a route renders the transient fragment
   * without a second read. Null when no job owns the id. */
  signal(id: string, event: { name: string; payload?: unknown }): Promise<JobStatus | null>;
  /** Reads `job_progress` in the calling cell; null renders `gone`. */
  status(id: string): Promise<JobStatus | null>;
  terminate(id: string, reason: string): Promise<void>;
}

/** One transition, as the JobCell hands it to its owner. Idempotent by
 * `(jobId, transition)`: a re-delivery whose number is not above the stored
 * one is dropped before any side effect. */
export interface JobStatusWrite {
  jobId: string;
  transition: number;
  status: string;
  progress: Record<string, unknown>;
  urlPath: string;
  /** The badge's `workflow_type`. */
  kind: string;
  deckId: number | null;
  deckName: string | null;
}

/** A write step, run in the owner's cell so it reaches the repositories and
 * the idempotency ledgers directly. `stepKey` is the key it writes under. */
export interface JobStepRequest {
  jobId: string;
  jobKind: string;
  name: string;
  stepKey: string;
  idx: number;
  item: number;
  input: Record<string, unknown>;
  outputs: Record<string, unknown>;
  itemInput: unknown;
  at: string;
}

/** One job cell's step ledger. Everything a decision rests on is read
 * through `read`, and everything an activation concluded lands through one
 * `commit`, so a crash leaves either the whole transition or none of it. */
export interface JobLedger {
  /** Null before `create`: an id nobody started. */
  read(): LedgerRows | null;
  /** False when the job already exists; a repeated start is not a new job. */
  create(job: {
    id: string;
    kind: string;
    owner: string;
    input: Record<string, unknown>;
    createdAt: string;
    urlPath: string;
    workflowType: string;
    deckId: number | null;
    deckName: string | null;
  }): boolean;
  /** The job's route and badge columns, carried so the status write can
   * register the row without a second source. */
  route(): { urlPath: string; workflowType: string; deckId: number | null; deckName: string | null };
  appendEvent(event: { name: string; payload: unknown; at: string }): void;
  commit(commit: LedgerCommit): void;
  markDelivered(transition: number, at: string): void;
  deferDelivery(transition: number, attempt: number, nextAt: string): void;
}

/** The `job_progress` read model: what `WorkflowRunner.status` answers from,
 * written by the same transaction that moves `active_workflows`. */
export interface JobProgressRepo {
  get(workflowId: string): JobStatus | null;
  /** The stored transition number, or null when no row exists. */
  transitionOf(workflowId: string): number | null;
  upsert(row: { workflowId: string; transition: number; status: string; progress: Record<string, unknown> }): void;
  /** Rows whose workflow is gone from `active_workflows`; the per-user prune. */
  pruneOrphans(): number;
  /** One row, dropped while its badge row stands: stands in for an execution
   * deleted out from under a status read. */
  remove(workflowId: string): boolean;
}

/** The RPC surface of one job's cell. Every method is idempotent: a retry
 * after an unreachable node repeats the decision, never the work. */
export interface JobCellRpc {
  start(job: {
    id: string;
    kind: string;
    owner: string;
    input: Record<string, unknown>;
    urlPath: string;
    workflowType: string;
    deckId: number | null;
    deckName: string | null;
    at: string;
    /** A retry key identifies the same operation even after it is terminal. */
    preserveTerminal?: boolean;
  }): Promise<JobTransition>;
  signal(event: { name: string; payload?: unknown; at: string }): Promise<JobTransition | null>;
  terminate(reason: string, at: string): Promise<void>;
  /** The current status without driving anything; null before `start`. */
  peek(): Promise<JobTransition | null>;
}

export interface JobCells {
  cell(id: string): JobCellRpc;
}
