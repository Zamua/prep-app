// One user's cell: their SQLite behind the repositories, the route table,
// the seed profiles and the three-step deletion.
import { DurableObject } from 'cloudflare:workers';
import type { CellSnapshot, InstantCard, InstantDeckResult, MigrationStatus, MigrationWrite, Profile, ProfileClaims, TombstoneReason } from '../../app/entities.js';
import type { AgentConfig, CarriedPreferences, Clock, JobStatusWrite, JobStepRequest, Precheck, UserCellRpc, UserRepos } from '../../app/ports.js';
import { agentConfig as agentConfigFor } from '../../app/agent/funding.js';
import { deliverJobStatus } from '../../app/jobs/status.js';
import type { StepOutput, WriteStepContext } from '../../app/jobs/registry.js';
import { derive } from '../../app/viewmodels/derive.js';
import { ACTIVITY_SKIP_HEADER, activityEvents } from '../../domain/activity.js';
import { RowCapReached } from '../../domain/limits.js';
import { BAD_TOKEN, NO_USER } from '../../domain/pat.js';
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
import * as alarm from './user/alarm.js';
import * as deletion from './user/deletion.js';
import * as merge from './user/merge.js';
import * as migration from './user/migration.js';
import { parseCellImage, type CellImage, type ImageRestore } from '../../domain/cellImage.js';
import { applyImage, imageOf, jobIdsOf } from './image.js';
import type { DumpPageRpc, ImageRpc } from './rpc.js';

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

export class UserCell extends DurableObject<Env> implements UserCellRpc, seedCell.SeedRpc, DumpPageRpc, ImageRpc {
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
  private ports(request: Request, subject: string, repos: UserRepos): CellPorts {
    const c = this.c;
    return {
      random: c.randoms.tokens,
      hasher: c.hasher,
      agent: c.agentFor(() => agentConfigFor(repos, c.freeTierConfigured)),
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
      handled = await match.route.handler({ request, url, params: match.params, ids: match.ids, identity, repos, clock, ports: this.ports(request, identity.subject, repos) });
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
   * counts without knowing it is counted, and the trivia answers it recorded.
   * An anonymous account, and a deploy that logs no activity, report nothing
   * and count nothing.
   */
  private async reporting<T>(repos: UserRepos, seen: { active: boolean; signup: boolean }, work: () => Promise<T> | T): Promise<T> {
    if (!this.c.activity.enabled || repos.prefs.get()?.is_anonymous) return work();
    const inserted = this.c.countIds(this.storage);
    const answersBefore = repos.trivia.answersRecorded();
    try {
      return await work();
    } finally {
      const ids = inserted();
      const profile = repos.prefs.get();
      if (profile !== null && !profile.is_anonymous) {
        await this.c.activity.record(profile.login, activityEvents({
          ...seen,
          reviews: ids.reviews,
          decks: ids.decks,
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
    await this.ensureAlarm(alarm.TICK_MS);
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
    await this.ensureAlarm(alarm.TICK_MS);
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
    return merge.mergeView(this.repos());
  }

  async importRows(snapshot: CellSnapshot): Promise<Record<string, number>> {
    return merge.importRows(this.repos(), snapshot);
  }

  async importChunk(write: MigrationWrite): Promise<Record<string, number>> {
    return migration.importChunk({ repos: this.repos(), seedIdBlock: (idx) => this.c.seedIdBlock(this.storage, idx) }, write);
  }

  async migrationStatus(): Promise<MigrationStatus> {
    return migration.migrationStatus(this.repos());
  }

  async carryPreferences(carried: CarriedPreferences): Promise<Record<string, number>> {
    return merge.carryInto(this.repos(), carried);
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

  async destroy(reason: TombstoneReason, at: string): Promise<void> {
    return deletion.destroy(this.storage, this.repos(), reason, at);
  }

  async scrub(at: string): Promise<void> {
    deletion.scrub(this.repos(), at);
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

  async jobIds(): Promise<string[]> {
    return jobIdsOf(this.storage);
  }

  // ---- the alarm ---------------------------------------------------------------

  async alarm(): Promise<void> {
    // What a fire does rests on the rows, never on a kept read; only arming does.
    this.storage.forgetReads();
    await alarm.fire(this.alarmHost(), this.repos());
  }

  private ensureAlarm(stillDue?: number): Promise<void> {
    return alarm.ensure(this.alarmHost(), this.repos(), stillDue);
  }

  private alarmHost(): alarm.AlarmHost {
    return { c: this.c, storage: this.storage };
  }
}

function fixedClock(at: string): Clock {
  const d = new Date(at);
  return { now: () => new Date(d.getTime()) };
}
