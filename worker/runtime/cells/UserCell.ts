// One user's cell: their SQLite behind the repositories, the route table,
// the seed profiles and the three-step deletion.
import { DurableObject } from 'cloudflare:workers';
import type { CellSnapshot, InstantCard, InstantDeckResult, MigrationStatus, MigrationWrite, Profile, ProfileClaims, TombstoneReason } from '../../app/entities.js';
import type { AgentConfig, CarriedPreferences, Clock, JobStatusWrite, JobStepRequest, Precheck, UserCellRpc, UserRepos } from '../../app/ports.js';
import { agentConfig as agentConfigFor } from '../../app/agent/funding.js';
import { deliverJobStatus } from '../../app/jobs/status.js';
import { canGenerate, nextWakeAt, runWake, type WakeDeps } from '../../app/notify/wake.js';
import type { StepOutput, WriteStepContext } from '../../app/jobs/registry.js';
import { derive } from '../../app/viewmodels/derive.js';
import { ACTIVITY_SKIP_HEADER, activityEvents } from '../../domain/activity.js';
import { RowCapReached } from '../../domain/limits.js';
import { isRefusal } from '../../domain/jobs/refusal.js';
import { ChunkRejected } from '../../domain/migrate.js';
import { BAD_TOKEN, NO_USER } from '../../domain/pat.js';
import { carryPreferences, TARGET_COLUMNS, type Row } from '../../domain/merge.js';
import { appBase } from '../appBase.js';
import { ANON_COOKIE_HEADER, clockFor, compose, type Composition } from '../compose.js';
import type { Env } from '../env.js';
import { errorPage } from '../errors.js';
import { pageByRowid, type CellStorage, type DumpPage, type ReadCachedStorage } from '../storage.js';
import { isoUtc } from '../../domain/time.js';
import { pageContext } from '../../app/pageContext.js';
import {
  applyGate,
  capRefusal,
  gateRefusal,
  identityFrom,
  matchRoute,
  NOW_HEADER,
  PAT_HASH_HEADER,
  SignInRequired,
  TokenRequired,
  toResponse,
  wantsJson,
  type CellIdentity,
  type CellPorts,
  type Handled,
  type Route,
} from './router.js';
import { CELL_ROUTES } from './routes/all.js';
import * as seedCell from './seed/cell.js';
import { parseCellImage, type CellImage, type ImageRestore } from '../../domain/cellImage.js';
import { applyImage, imageOf } from './image.js';

/** A profile with no rows: the seed wipes and returns `{}`. */
/** What the partials render for a job whose record no longer answers. */


/** A job step reaching a cell the deletion already emptied. Not a refusal:
 * the write will never succeed, so the step spends its attempts and the job
 * fails rather than retrying against a tombstone forever. */
export class AccountDestroyed extends Error {}

export { UnknownProfile } from './seed/cell.js';

/** Polls a page makes on its own: answering one says nothing about the user. */
const BACKGROUND_PATHS: ReadonlySet<string> = new Set(['/api/active-workflows-badge']);
/** Work done for an account outside a request of its owner's. */
const NOT_A_REQUEST = { active: false, signup: false } as const;

export const TOMBSTONED_HEADER = 'x-prep-tombstoned';
/** The `detail` an unauthenticated request answers with. */
export const NOT_AUTHENTICATED = 'not authenticated';


/** A wake is never asked for the past: a due-now alarm lands just after now. */
const ALARM_FLOOR_MS = 1;
/**
 * How soon a plan that is still due after a whole pass may come back. A task
 * that throws leaves its stamp unwritten, and one whose effect is a job the
 * deck is still waiting on cannot stamp anything yet; either way the retry
 * belongs a few minutes out, not on the next millisecond, or a deck that
 * cannot progress spins the alarm. A wake already in the future is
 * untouched.
 */
const TICK_MS = 300_000;

export class UserCell extends DurableObject<Env> implements UserCellRpc, seedCell.SeedRpc {
  private readonly c: Composition;
  private readonly storage: ReadCachedStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.c = compose(env);
    this.storage = this.c.userCellStorage(ctx.storage as unknown as CellStorage);
    void ctx.blockConcurrencyWhile(async () => {
      this.c.migrateUserCell(this.storage);
      await this.ensureAlarm();
    });
  }

  private repos(clock: Clock = this.c.clock): UserRepos {
    return this.c.userRepos(this.storage, clock);
  }

  protected routes(): readonly Route[] {
    return CELL_ROUTES;
  }

  /** Everything a handler needs beyond its repositories, from the one root. */
  private ports(request: Request, subject: string, repos: UserRepos, clock: Clock): CellPorts {
    const c = this.c;
    const freeTier = c.freeTierAllowance(subject, () => clock.now());
    return {
      random: c.randoms.tokens,
      hasher: c.hasher,
      agent: c.agentFor(() => agentConfigFor(repos, c.freeTierConfigured), { allowance: freeTier, site: 'cell' }),
      runner: c.runner({ owner: subject, repos }),
      cipher: c.cipher,
      openRouter: c.openRouter,
      webPush: c.webPush,
      zip: c.zip,
      apkg: c.apkg,
      authProvider: c.authProvider,
      authUrls: c.authUrls,
      accountDeleter: c.accountDeleter,
      freeTierConfigured: c.freeTierConfigured,
      freeTier,
      vapidPublicKey: c.vapidPublicKey,
      appBase: appBase(request),
      previousIds: () => c.directory.previousIds(subject),
    };
  }

  // ---- requests -------------------------------------------------------------

  /** A request that could have changed what the alarm rests on re-derives it
   * on the way out; a read leaves the wake the last write computed. */
  async fetch(request: Request): Promise<Response> {
    const response = await this.serve(request);
    if (request.method !== 'GET' && request.method !== 'HEAD') await this.ensureAlarm();
    return response;
  }

  private async serve(request: Request): Promise<Response> {
    const c = this.c;
    const clock = clockFor(c, request);
    const repos = this.repos(clock);
    const tomb = repos.tombstone.get();
    if (tomb) return Response.json({ tombstoned: tomb.reason }, { status: 410, headers: { [TOMBSTONED_HEADER]: tomb.reason } });

    const url = new URL(request.url);
    const identity = identityFrom(request);
    if (!identity) return errorPage(c.renderer, c.buildToken, 404, request, 'Not Found');
    const credential = this.checkCredential(identity, request, repos);
    if (credential) return credential;

    const match = matchRoute(this.routes(), request.method, url.pathname);
    if (!match) return errorPage(c.renderer, c.buildToken, 404, request, 'Not Found');
    try {
      applyGate(match.route.gate, identity);
    } catch (e) {
      if (e instanceof SignInRequired || e instanceof TokenRequired) return gateRefusal(e, request);
      throw e;
    }
    const signup = await this.touch(identity, repos, clock);
    if (request.headers.get(ACTIVITY_SKIP_HEADER) === '1') return this.respond(request, url, match, identity, repos, clock);
    return this.reporting(repos, { active: !BACKGROUND_PATHS.has(url.pathname), signup }, () => this.respond(request, url, match, identity, repos, clock));
  }

  private async respond(request: Request, url: URL, match: NonNullable<ReturnType<typeof matchRoute>>, identity: CellIdentity, repos: UserRepos, clock: Clock): Promise<Response> {
    const c = this.c;

    let handled: Handled;
    try {
      handled = await match.route.handler({ request, url, params: match.params, identity, repos, clock, ports: this.ports(request, identity.subject, repos, clock) });
    } catch (e) {
      if (e instanceof RowCapReached) return capRefusal(e, request, (status, detail) => errorPage(c.renderer, c.buildToken, status, request, detail));
      if (e instanceof SignInRequired || e instanceof TokenRequired) return gateRefusal(e, request);
      throw e;
    }
    const pageEnv = {
      buildToken: c.buildToken,
      appBase: appBase(request),
      authProvider: c.authProvider,
      freeTierConfigured: c.freeTierConfigured,
      urls: c.authUrls,
    };
    // Read only for a rendered page: a JSON, redirect or empty response never uses it.
    return toResponse(handled, (template, context) => c.renderer.render(template, derive(template, { ...pageContext(repos, pageEnv), ...context })));
  }

  /**
   * What the entry worker could only assert. A token proves nothing until
   * its hash matches a row here, and a cookie naming an id whose row is gone
   * (reaped, or no longer flagged anonymous) is a dead credential: honouring
   * the cookie alone would turn a cleared flag into an unrestricted session
   * for whoever still holds it.
   */
  private checkCredential(identity: CellIdentity, request: Request, repos: UserRepos): Response | null {
    if (identity.kind === 'pat') {
      const hash = request.headers.get(PAT_HASH_HEADER);
      if (!hash || !repos.tokens.lookup(hash)) return Response.json({ detail: BAD_TOKEN }, { status: 401 });
      if (repos.prefs.get() === null) return Response.json({ detail: NO_USER }, { status: 401 });
      return null;
    }
    if (identity.kind !== 'anon') return null;
    const profile = repos.prefs.get();
    if (profile !== null && profile.is_anonymous) return null;
    return this.notAuthenticated(request);
  }

  /** 401 plus the ask to forget the cookie that named this cell. */
  private notAuthenticated(request: Request): Response {
    const res = wantsJson(request)
      ? Response.json({ detail: NOT_AUTHENTICATED }, { status: 401 })
      : errorPage(this.c.renderer, this.c.buildToken, 401, request, NOT_AUTHENTICATED);
    res.headers.set(ANON_COOKIE_HEADER, 'clear');
    return res;
  }

  /** `last_seen_at`: an upsert for a provider identity, a touch otherwise. */
  private async touch(identity: CellIdentity, repos: UserRepos, clock: Clock): Promise<boolean> {
    if (identity.kind === 'anon' || identity.kind === 'pat') {
      repos.prefs.touch();
      return false;
    }
    const claims = { email: identity.email, displayName: identity.displayName, profilePicUrl: identity.profilePicUrl };
    if (repos.prefs.get() !== null) {
      repos.prefs.upsert(identity.subject, claims);
      return false;
    }
    // First contact: the directory hands out the id block before any row is written.
    const { idx } = await this.c.directory.register(identity.subject, false, isoUtc(clock.now()));
    this.c.seedIdBlock(this.storage, idx);
    repos.prefs.upsert(identity.subject, claims);
    repos.prefs.setIdBase(idx);
    return true;
  }

  /**
   * Runs `work` and reports what it did for the account's owner: the decks
   * and reviews it inserted, read off the id counters so every write path
   * counts without knowing it is counted, and the trivia answers it recorded. An anonymous account reports
   * nothing.
   */
  private async reporting<T>(repos: UserRepos, seen: { active: boolean; signup: boolean }, work: () => Promise<T> | T): Promise<T> {
    const mark = () => ({ reviews: this.c.lastRowid(this.storage, 'reviews'), decks: this.c.lastRowid(this.storage, 'decks') });
    const before = mark();
    const answersBefore = repos.trivia.answersRecorded();
    try {
      return await work();
    } finally {
      const profile = repos.prefs.get();
      if (profile !== null && !profile.is_anonymous) {
        const after = mark();
        await this.c.activity.record(profile.login, activityEvents({
          ...seen,
          reviews: after.reviews - before.reviews,
          decks: after.decks - before.decks,
          triviaAnswers: repos.trivia.answersRecorded() - answersBefore,
        }));
      }
    }
  }

  // ---- the seed: test-only, the work is in seed/cell.ts --------------------

  async wipe(profile: string): Promise<void> {
    return seedCell.wipe(this.seedHost(), profile);
  }

  async seed(profile: string, user: string, at: string | null = null): Promise<Record<string, unknown>> {
    return seedCell.seed(this.seedHost(), profile, user, at);
  }

  async forgetJob(jobId: string, at: string): Promise<void> {
    seedCell.forgetJob(this.seedHost(), jobId, at);
  }

  private seedHost(): seedCell.SeedHost {
    return {
      c: this.c,
      storage: this.storage,
      repos: (clock) => this.repos(clock),
      reposAt: (at) => this.repos(fixedClock(at)),
      ensureAlarm: () => this.ensureAlarm(),
    };
  }

  // ---- RPC -------------------------------------------------------------------

  async precheck(): Promise<Precheck> {
    const repos = this.repos();
    const tomb = repos.tombstone.get();
    if (tomb) return { exists: false, isAnonymous: false, tombstoned: tomb.reason };
    const profile = repos.prefs.get();
    return { exists: profile !== null, isAnonymous: Boolean(profile?.is_anonymous), tombstoned: null };
  }

  async upsert(id: string, claims: ProfileClaims, at: string, idx?: number): Promise<Profile> {
    const repos = this.repos(fixedClock(at));
    const created = repos.prefs.get() === null;
    if (idx !== undefined && created) this.c.seedIdBlock(this.storage, idx);
    const profile = repos.prefs.upsert(id, claims);
    if (created && !profile.is_anonymous) await this.c.activity.record(profile.login, activityEvents({ active: false, signup: true, reviews: 0, decks: 0, triviaAnswers: 0 }));
    if (idx !== undefined && repos.prefs.getIdBase() === 0 && idx !== 0) repos.prefs.setIdBase(idx);
    return profile;
  }

  async lastSeenAt(): Promise<string | null> {
    return this.repos().prefs.get()?.last_seen_at ?? null;
  }

  /** Which credential funds this owner's next LLM step. The ciphertext
   * travels; the job cell decrypts it in its own isolate. */
  async agentConfig(): Promise<AgentConfig> {
    return agentConfigFor(this.repos(), this.c.freeTierConfigured);
  }

  /** One transition from a job of this user. Idempotent by
   * `(jobId, transition)`, so a re-delivered write is dropped before any side
   * effect and a duplicate push is impossible. */
  async jobStatus(write: JobStatusWrite): Promise<void> {
    const repos = this.repos();
    // A destroyed account holds no rows to move and no device to push to, so
    // this write is vacuously complete. Refusing it would only leave the job
    // cell retrying a transition nobody can ever read.
    if (repos.tombstone.get()) return;
    await deliverJobStatus({ repos, webPush: this.c.webPush, vapidPublicKey: this.c.vapidPublicKey }, write);
    // A terminal transition is what a deck waiting on a refill wakes for, and
    // what gives the prune something to count from. On the tick, not the next
    // millisecond: a job that failed leaves the deck's plan due again, and a
    // due-now wake would dispatch its replacement immediately.
    await this.ensureAlarm(TICK_MS);
  }

  /** A job's write step, run here rather than in the JobCell: the
   * repositories and the idempotency ledgers are here, so a step row and a
   * data row cannot disagree. */
  async applyJobStep(step: JobStepRequest): Promise<StepOutput> {
    const repos = this.repos(fixedClock(step.at));
    // The tombstone is this cell's foreign key: a job still in flight when the
    // account was destroyed must fail, not repopulate it.
    const tomb = repos.tombstone.get();
    if (tomb) throw new AccountDestroyed(`${step.jobId}: the owner's account was ${tomb.reason}`);
    const ctx: WriteStepContext = {
      site: 'owner',
      jobId: step.jobId,
      kind: step.jobKind,
      owner: repos.prefs.get()?.login ?? '',
      stepKey: step.stepKey,
      name: step.name,
      idx: step.idx,
      item: step.item,
      input: step.input,
      outputs: step.outputs,
      itemInput: step.itemInput,
      clock: fixedClock(step.at),
      repos,
    };
    const output = await this.reporting(repos, NOT_A_REQUEST, () => this.c.stepRegistry.get(step.name)(ctx));
    // A write step is the one job path that adds rows here: fresh trivia
    // cards change what the deck's next wake is worth. Same tick floor as the
    // status write, for the same reason.
    await this.ensureAlarm(TICK_MS);
    return output;
  }

  async activeJobIds(): Promise<string[]> {
    if (this.repos().tombstone.get()) return [];
    return this.repos().jobs.listNonTerminal().map((w) => w.workflow_id);
  }

  async dump(): Promise<CellSnapshot> {
    return this.repos().export.dump();
  }

  /** The verifier's read: one bounded page, so a 50,000-review account is
   * compared without either side holding it whole. */
  async dumpPage(table: string, after: number | null, limit: number, columns: readonly string[] | null): Promise<DumpPage> {
    return pageByRowid(this.storage.sql, table, { after, limit, columns: columns ?? undefined });
  }

  async mergeView(): Promise<CellSnapshot> {
    return this.repos().export.project(TARGET_COLUMNS);
  }

  async importRows(snapshot: CellSnapshot): Promise<Record<string, number>> {
    return this.repos().export.importRows(snapshot, { idempotentBy: 'id', conflict: 'ignore' });
  }

  /**
   * One migration chunk under one transaction, so a run killed mid-user
   * leaves whole chunks and never half a row. The id block is raised before
   * the insert: a migrated row keeps its source id, far below the block, and
   * seeding first is what stops a row minted later from taking the same one.
   *
   * A row already here is overwritten when it differs, which is what makes
   * the second pass a delta rather than a no-op, and the count returned is
   * rows inserted or changed.
   */
  async importChunk(write: MigrationWrite): Promise<Record<string, number>> {
    const repos = this.repos();
    const tomb = repos.tombstone.get();
    if (tomb) throw new ChunkRejected(`this account was ${tomb.reason}`);
    try {
      return repos.tx.sync(() => {
        this.c.seedIdBlock(this.storage, write.idx);
        if (write.profile) {
          repos.export.importProfile(write.profile);
          repos.prefs.setIdBase(write.idx);
        }
        if (!write.table || write.rows.length === 0) return {};
        return repos.export.importRows({ profile: null, tables: { [write.table]: [...write.rows] } }, { idempotentBy: 'id', conflict: 'update' });
      });
    } catch (e) {
      // A refusal is the runtime declining and retries; anything else is the
      // rows themselves, usually a child sent before its parent.
      if (isRefusal(e)) throw e;
      throw new ChunkRejected(e instanceof Error ? e.message : String(e));
    }
  }

  async migrationStatus(): Promise<MigrationStatus> {
    const repos = this.repos();
    if (repos.tombstone.get()) return { profile: false, idx: 0, tables: {} };
    const { profile, tables } = repos.export.counts();
    return { profile, idx: profile ? repos.prefs.getIdBase() : 0, tables };
  }

  /** The COPY-IF-NULL carry, decided by the domain against this cell's own
   * row: a column the target already chose is never overwritten, so a repeat
   * moves nothing and counts nothing. */
  async carryPreferences(carried: CarriedPreferences): Promise<Record<string, number>> {
    const repos = this.repos();
    const target = repos.prefs.get();
    if (!target) return {};
    const { row, counts } = carryPreferences(carried as unknown as Row, target as unknown as Row);
    if (counts['users.desired_retention']) repos.prefs.setDesiredRetention(row['desired_retention'] as number | null);
    if (counts['users.editor_input_mode']) repos.prefs.setEditorInputMode(String(row['editor_input_mode']));
    return counts;
  }

  async createInstantDeck(input: {
    displayName: string;
    cards: readonly InstantCard[];
    mint: { id: string; displayName: string; idx: number } | null;
    at: string;
  }): Promise<InstantDeckResult> {
    const repos = this.repos(fixedClock(input.at));
    if (input.mint) this.c.seedIdBlock(this.storage, input.mint.idx);
    return this.reporting(repos, NOT_A_REQUEST, () => {
      const result = repos.instant.createInstantDeck(input.displayName, input.cards, input.mint ? { id: input.mint.id, displayName: input.mint.displayName } : null);
      if (input.mint) repos.prefs.setIdBase(input.mint.idx);
      return result;
    });
  }

  /** Step one of deletion: the size, `deleteAll`, then the tombstone alone. Retry-safe. */
  async destroy(reason: TombstoneReason, at: string): Promise<void> {
    const repos = this.repos();
    if (repos.tombstone.get()) return;
    const formerBytes = repos.tombstone.databaseSize();
    await this.storage.deleteAll();
    repos.tombstone.write(reason, at, formerBytes);
  }

  /** Step two, its own RPC: zero-fill to the former size so the next snapshot holds no row bodies. */
  async scrub(at: string): Promise<void> {
    this.repos().tombstone.scrub(at);
  }

  /** The whole cell, for a move to another runtime. */
  async image(): Promise<CellImage> {
    return imageOf(this.storage);
  }

  /** A move's image applied to this cell, which must be blank. The alarm is re-derived from the restored rows. */
  async restoreImage(input: unknown): Promise<ImageRestore> {
    const result = await applyImage(this.storage, parseCellImage(input));
    if (result.restored) await this.ensureAlarm();
    return result;
  }

  /** Every job this user has started, terminal ones included. */
  async jobIds(): Promise<string[]> {
    return this.storage.sql
      .exec<{ workflow_id: string }>('SELECT workflow_id FROM active_workflows ORDER BY workflow_id')
      .toArray()
      .map((r) => String(r.workflow_id));
  }

  // ---- the alarm ---------------------------------------------------------------

  /**
   * One activation of the user's own scheduler: the digest, when-ready, each
   * trivia deck's refill and notification, and the 24h prune. Every task's
   * guard is a stamp it writes, so a duplicate fire costs a read.
   */
  async alarm(): Promise<void> {
    // What a fire does rests on the rows, never on a kept read; only arming does.
    this.storage.forgetReads();
    const repos = this.repos();
    if (repos.tombstone.get()) {
      await this.storage.deleteAlarm();
      return;
    }
    const owner = repos.prefs.get()?.login ?? '';
    const report = await runWake(this.wakeDeps(repos, owner));
    if (report.failed.length) console.warn(`wake for ${owner}: ${report.failed.join('; ')}`);
    await this.ensureAlarm(TICK_MS);
  }

  /** One shape for the arm and the run, so the two cannot answer differently. */
  private wakeDeps(repos: UserRepos, owner: string): WakeDeps {
    return {
      repos,
      webPush: this.c.webPush,
      vapidPublicKey: this.c.vapidPublicKey,
      runner: this.c.runner({ owner, repos }),
      clock: this.c.clock,
      freeTierConfigured: this.c.freeTierConfigured,
      freeTier: this.c.freeTierAllowance(owner),
      jobsEnabled: this.c.jobsEnabled,
    };
  }

  /**
   * Derived from the rows and nothing else, at the end of every write and in
   * the constructor, so an eviction, a node restart and a duplicate fire all
   * converge. `stillDue` is the gap a plan that has not moved forward waits
   * out; a wake the plan puts in the future is armed as asked either way.
   */
  private async ensureAlarm(stillDue = ALARM_FLOOR_MS): Promise<void> {
    const repos = this.repos();
    const current = await this.storage.getAlarm();
    const wake = repos.tombstone.get() || !this.c.periodicWork ? null : nextWakeAt(repos, this.c.clock, canGenerate({ repos, freeTierConfigured: this.c.freeTierConfigured, jobsEnabled: this.c.jobsEnabled }));
    if (wake === null) {
      if (current !== null) await this.storage.deleteAlarm();
      return;
    }
    const now = this.c.clock.now().getTime();
    const wanted = new Date(wake).getTime();
    const target = wanted <= now ? now + stillDue : Math.max(wanted, now + ALARM_FLOOR_MS);
    if (current !== target) await this.storage.setAlarm(target);
  }
}

function fixedClock(at: string): Clock {
  const d = new Date(at);
  return { now: () => new Date(d.getTime()) };
}
