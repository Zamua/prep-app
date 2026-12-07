// The composition root: the only place adapters meet ports, memoized per
// isolate. Cross-cutting wrappers live here and are applied by the router,
// never inside a handler. Cells get their repositories through it too.
import type {
  ActivityLog,
  AgentConfig,
  AgentPort,
  ApkgReader,
  ApkgWriter,
  Cipher,
  Clock,
  Directory,
  Hasher,
  IdentityProvider,
  JobCells,
  JobLedger,
  FreeTierLedger,
  LedgerReset,
  Limiter,
  Random,
  Renderer,
  SessionIds,
  Signer,
  Sync,
  UserCells,
  UserRepos,
  WebhookVerifier,
  WebPush,
  WorkflowRunner,
  ZipCodec,
} from '../app/ports.js';
import { JOB_GRAPHS } from '../app/jobs/graph.js';
import { registerWorkflowSteps } from '../app/jobs/index.js';
import { StepRegistry } from '../app/jobs/registry.js';
import type { StepGraph } from '../domain/jobs/graph.js';
import type { AuthUrls } from '../app/pageContext.js';
import type { AccountDeleter } from '../app/settings/account.js';
import type { OpenRouterAuth } from '../app/settings/openrouter.js';
import type { Fuzz } from '../domain/fsrs/index.js';
import { DEFAULT_LIMITS, type Limits } from '../domain/instant/limiter.js';
import type { CookieVerdict } from '../app/auth/resolve.js';
import { deleteCookieHeader, HmacSigner, mintCookie, resolveCookieSecret, setCookieHeader } from './adapters/anonCookie.js';
import { AesGcmCipher, loadMasterKey, MasterKeyError } from './adapters/byokCrypto.js';
import { AlarmLedgerRunner } from './adapters/alarmLedgerRunner.js';
import { NO_FUNDING } from '../app/agent/funding.js';
import { StubWorkflowRunner } from './adapters/runnerStub.js';
import { namespaceDirectory, namespaceFreeTierLedger, namespaceJobs, namespaceLimiter, namespaceUserCells, NO_RETRY } from './adapters/cells.js';
import { PROBE_GRAPHS, registerProbe } from './adapters/jobProbe.js';
import { ClerkAccountDeleter, ClerkConfigError, ClerkProvider, ClerkVerifier, clerkConfig, frontendApiHost, type ClerkConfig } from './adapters/clerk.js';
import { clockFromEnv, FixedClock, parseFakeNow, SystemClock } from './adapters/clock.js';
import { FakeIdentityProvider, NoIdentityProvider } from './adapters/fakeIdentity.js';
import { FreeTierAgent, freeTierConfig, INSTANT_MAX_OUTPUT_TOKENS } from './adapters/agents/freeTier.js';
import { RefusingAgent, SelectedAgent, type Meter, type SelectDeps } from './adapters/agents/select.js';
import type { FreeTierAllowance } from '../app/agent/freeTierBudget.js';
import { DEFAULT_CALL_LIMITS, type CallLimits } from '../domain/freeTierBudget.js';
import { NoWebPush, WebCryptoWebPush } from './adapters/webpush.js';
import { OpenRouterOAuth } from './adapters/openrouter.js';
import { SvixVerifier } from './adapters/svix.js';
import { PatIssuer } from './adapters/pat.js';
import { WebCryptoHasher } from './adapters/hash.js';
import { SqlJsApkg } from './adapters/apkg.js';
import { FflateZip } from './adapters/zip.js';
import { createRenderer } from './adapters/nunjucks/index.js';
import { SeededSessionIds, RandomSessionIds, SeededRandom, WebCryptoRandom } from './adapters/random.js';
import type { TestPins } from './cells/seed/pins.js';
import { DATA_TABLES } from './adapters/sql/schema.js';
import {
  countRows,
  lastRowid,
  DIRECTORY_MIGRATIONS,
  importGlobalCellRows,
  JOB_MIGRATIONS,
  LIMITER_MIGRATIONS,
  migrate,
  resetSequences,
  seedSequences,
  SqlDirectoryRepo,
  SqlJobLedger,
  SqlLimiterRepo,
  SqlTestPins,
  ReadCachingStorage,
  USER_MIGRATIONS,
  userRepos,
} from './adapters/sql/index.js';
import type { CellStorage, ReadCachedStorage } from './storage.js';
import { activityLogOf } from './adapters/activity.js';
import { resolveBuildToken } from './buildToken.js';
import type { Env, InstantLimitEnv, PublicServiceVars } from './env.js';
import { NOW_HEADER } from './cells/router.js';

/** celld's default outbound fetch timeout, in seconds. */
const DEFAULT_FETCH_TIMEOUT_S = 120;
const DEFAULT_JOB_LLM_TIMEOUT_S = 300;
/** Room for the adapter to turn a refused fetch into a step failure. */
const FETCH_HEADROOM_S = 5;

/** The seed a test-mode node draws every random value from. */
export const TEST_SEED = 20260314;
/** The IANA `sub` claim a push service contacts about operational issues. */
export const DEFAULT_VAPID_SUB = 'mailto:noreply@example.com';
export const TEST_NOW_HEADER = 'x-prep-test-now';
/** Where a test-mode cell keeps its seeded session-id counter. */
export const SESSION_COUNTER_KEY = 'test_session_counter';

/** Three generators, seeded apart so one draw cannot shift another's. */
export interface Randoms {
  instant: Random;
  merge: Random;
  tokens: Random;
}

export interface Composition {
  clock: Clock;
  /** Wall time, which a pin never touches. A durable timer fires against the
   * node's own clock, so a wake is derived on `clock` and armed on this one. */
  wallClock: Clock;
  identity: IdentityProvider;
  /** Null when no signing secret resolves: anonymous accounts are off. */
  signer(): Promise<Signer | null>;
  /** Null without a master key: the BYOK surfaces answer 503. */
  cipher: Cipher | null;
  clerk: ClerkProvider | null;
  clerkConfig: ClerkConfig | null;
  /** Null without CLERK_WEBHOOK_SECRET: the receiver answers 503. */
  webhooks: WebhookVerifier | null;
  pat: PatIssuer;
  openRouter: OpenRouterAuth;
  /** The instant endpoint's agent: the shared tier at its own output cap,
   * else the refusing stub. Every other caller selects per owner. */
  agent: AgentPort;
  /** The port a cell holds for one owner: the credential is resolved per
   * call, so a revoked key stops the call after it. */
  agentFor(load: () => AgentConfig | Promise<AgentConfig>, meter: Meter, opts?: { timeoutMs?: number }): AgentPort;
  /** One owner's view of the shared tier's call budget. */
  freeTierAllowance(owner: string, now?: () => Date): FreeTierAllowance;
  /** One runner per calling cell: `status` reads that cell's `job_progress`,
   * and a status write lands through that cell's repositories and push. */
  runner(ctx: { owner: string; repos: UserRepos }): WorkflowRunner;
  jobCells: JobCells;
  /** Whether this deploy runs jobs at all: without the binding every start
   * refuses, and a schedule that plans one would never see it finish. */
  jobsEnabled: boolean;
  /** The job kinds this deploy can run, by kind name. */
  jobGraphs: Readonly<Record<string, StepGraph>>;
  /** Where a step name resolves to its handler. */
  stepRegistry: StepRegistry;
  /** Ceiling on one LLM step, under the deploy's outbound fetch timeout. */
  jobLlmTimeoutMs: number;
  jobLedger(storage: CellStorage): JobLedger;
  webPush: WebPush;
  /** The `.prepdeck` container. */
  zip: ZipCodec;
  /** The `.apkg` codec; its WASM module compiles once per isolate. */
  apkg: ApkgReader & ApkgWriter;
  /** Whether the shared tier would actually serve, not whether vars exist. */
  freeTierConfigured: boolean;
  vapidPublicKey: string;
  /** What a page embeds for the sign-in chrome and the ClerkJS bootstrap. */
  authUrls: AuthUrls;
  /** Null unless real Clerk sign-in is live: the fake provider has no
   * upstream account to delete. */
  accountDeleter: AccountDeleter | null;
  renderer: Renderer;
  buildToken: string;
  testMode: boolean;
  /** False only on a test target replaying the corpus; see `periodicWork`. */
  periodicWork: boolean;
  internalToken: string;
  authProvider: string;
  randoms: Randoms;
  fuzz: Fuzz;
  hasher: Hasher;
  limits: Limits;
  directory: Directory;
  limiter: Limiter;
  userCells: UserCells;
  /** The same cells with no inline retry, for a caller whose retries are rows:
   * the JobCell backs off through its ledger and its alarm instead. */
  userCellsDirect: UserCells;
  userRepos(storage: CellStorage, clock: Clock): UserRepos;
  /** A user cell's own storage, its reads kept for as long as the cell lives. */
  userCellStorage(raw: CellStorage): ReadCachedStorage;
  sessionIds(storage: CellStorage): SessionIds;
  directoryRepo(storage: CellStorage): Sync<Directory>;
  limiterRepo(storage: CellStorage): Sync<Limiter> & Sync<FreeTierLedger> & LedgerReset;
  /** Re-seeds the seeded generators; a no-op outside test mode. */
  resetRandom(): void;
  /** Each cell class's migrations, idempotent, version written last. */
  migrateUserCell(storage: CellStorage): number;
  migrateDirectory(storage: CellStorage): number;
  migrateLimiter(storage: CellStorage): number;
  migrateJobCell(storage: CellStorage): number;
  /** The cell's autoincrement counters at `idx * 2^32`; block 0 restarts at 1. */
  seedIdBlock(storage: CellStorage, idx: number): void;
  /** The user-cell tables an import may name, in insert order. The schema is
   * an adapter's, so the routes read it from here. */
  dataTables: readonly string[];
  /** The migration's copy of a global cell's table, keyed by the ids it
   * preserves. Used by the two global cells, which own no repository for it. */
  importGlobalRows(storage: CellStorage, table: string, rows: readonly Record<string, unknown>[]): number;
  countRows(storage: CellStorage, table: string): number;
  /** The highest id an autoincrement table has handed out. */
  lastRowid(storage: CellStorage, table: string): number;
  activity: ActivityLog;
  resetIdBlock(storage: CellStorage): void;
  /** The seed's column pins over a cell's storage; test seeding only. */
  seedPins(storage: CellStorage): TestPins;
}

const compositions = new WeakMap<Env, Composition>();

/** The test pins: the fake identity provider (a trusted header, an open
 * door anywhere real), the frozen clock and the fixed landing placeholder.
 * Only the two test hosts may carry any of them; an unknown or missing
 * PREP_ENV is refused rather than trusted. */
const PIN = /^PREP_(TEST|FAKE|PLACEHOLDER)/;
const TEST_HOSTS = new Set(['dev', 'staging']);

function refusePinsOutsideTestHosts(env: Env): void {
  if (TEST_HOSTS.has(env.PREP_ENV)) return;
  const vars = env as unknown as Record<string, unknown>;
  const pins = Object.keys(vars).filter((k) => PIN.test(k) && vars[k] != null);
  if (pins.length) {
    throw new Error(`refusing ${pins.join(', ')} outside dev and staging (PREP_ENV=${JSON.stringify(env.PREP_ENV ?? null)})`);
  }
}

/** An integer knob: unset or unparsable means the default, never a throw
 * at composition time. */
function envInt(raw: string | undefined, fallback: number): number {
  const s = (raw ?? '').trim();
  if (!s || !/^[+-]?\d+$/.test(s)) return fallback;
  return Number(s);
}

export function limitsFromEnv(env: InstantLimitEnv): Limits {
  const d = DEFAULT_LIMITS;
  return {
    burstLimit: envInt(env.PREP_INSTANT_BURST_LIMIT, d.burstLimit),
    burstWindowS: envInt(env.PREP_INSTANT_BURST_WINDOW_S, d.burstWindowS),
    perIpPerDay: envInt(env.PREP_INSTANT_PER_IP_PER_DAY, d.perIpPerDay),
    perAnonUserPerDay: envInt(env.PREP_INSTANT_PER_ANON_USER_PER_DAY, d.perAnonUserPerDay),
    perUserPerDay: envInt(env.PREP_INSTANT_PER_USER_PER_DAY, d.perUserPerDay),
    globalPerDay: envInt(env.PREP_INSTANT_GLOBAL_PER_DAY, d.globalPerDay),
    globalPerMinute: envInt(env.PREP_INSTANT_GLOBAL_PER_MINUTE, d.globalPerMinute),
  };
}

export function callLimitsFromEnv(env: InstantLimitEnv): CallLimits {
  const d = DEFAULT_CALL_LIMITS;
  return {
    perUserPerDay: envInt(env.PREP_FREE_TIER_PER_USER_PER_DAY, d.perUserPerDay),
    globalPerDay: envInt(env.PREP_FREE_TIER_GLOBAL_PER_DAY, d.globalPerDay),
    globalPerMinute: envInt(env.PREP_FREE_TIER_GLOBAL_PER_MINUTE, d.globalPerMinute),
  };
}

function seededRandoms(): Randoms {
  return { instant: new SeededRandom(TEST_SEED), merge: new SeededRandom(TEST_SEED + 1), tokens: new SeededRandom(TEST_SEED + 2) };
}

/** Empty strings, not nulls: the templates test truthiness on these. */
function authUrlsOf(clerk: ClerkProvider | null, identity: IdentityProvider): AuthUrls {
  // The masthead's sign-out row follows the provider, so a non-clerk one
  // that does expose a sign-out URL still gets its row.
  if (!clerk) return { signIn: '', signUp: '', signOut: identity.urls().sign_out ?? '', clerkPublishableKey: null, clerkFrontendApiHost: null };
  const urls = clerk.urls();
  return {
    signIn: urls.sign_in ?? '',
    signUp: urls.sign_up ?? '',
    signOut: urls.sign_out ?? '',
    clerkPublishableKey: clerk.publishableKey || null,
    clerkFrontendApiHost: frontendApiHost(clerk.publishableKey),
  };
}

/** Deleting at Clerk needs the secret key, and the cell is only wiped when
 * the `user.deleted` webhook can be verified; without both, the page 404s. */
function accountDeleterOf(config: ClerkConfig | null, webhooksVerified: boolean, warn: (message: string) => void): AccountDeleter | null {
  if (!config) return null;
  const missing = [config.secretKey ? null : 'CLERK_SECRET_KEY', webhooksVerified ? null : 'CLERK_WEBHOOK_SECRET'].filter((k) => k !== null);
  if (missing.length === 0) return new ClerkAccountDeleter(config);
  warn(`account delete is off: ${missing.join(' and ')} not set.`);
  return null;
}

/** Clerk only outside testMode, and only when its five vars are all set: a
 * half-configured provider must not silently become "nobody is signed in". */
function clerkOrNull(env: Env, clock: Clock): { provider: ClerkProvider; config: ClerkConfig } | null {
  if (env.PREP_TEST_MODE === '1') return null;
  if (!(env.CLERK_ISSUER ?? '').trim()) return null;
  let config: ClerkConfig;
  try {
    config = clerkConfig(env);
  } catch (e) {
    if (e instanceof ClerkConfigError) throw e;
    throw e;
  }
  return { provider: new ClerkProvider(config, new ClerkVerifier(config, clock)), config };
}

/** The master key, or null with the reason logged: a deploy without one
 * keeps working, minus BYOK and minus anonymous accounts. */
function cipherOrNull(env: Env, random: Random, warn: (msg: string) => void): Cipher | null {
  if (!(env.PREP_KEY_ENCRYPTION_SECRET ?? '').trim()) return null;
  try {
    return new AesGcmCipher(loadMasterKey(env), random);
  } catch (e) {
    if (e instanceof MasterKeyError) {
      warn(`${e.message} BYOK is disabled.`);
      return null;
    }
    throw e;
  }
}

/**
 * Whether the per-user alarm runs its tasks. Off only while a test target
 * replays the corpus: that target pins the clock, so every schedule reads as
 * due at once and the digest, refill and trivia notifications would land in
 * the middle of a recorded page. Honoured under test mode alone, so no
 * deploy can turn its own scheduler off. The alarm keeps its own gate in
 * tests/alarms.test.ts, which does not set this.
 */
function periodicWorkEnabled(env: Env, testMode: boolean): boolean {
  return !(testMode && env.PREP_TEST_NO_PERIODIC === '1');
}

/** The real sender once both VAPID halves are set; a deploy without them
 * keeps working, minus delivery. */
function webPushOf(env: Env, clock: Clock, warn: (msg: string) => void): WebPush {
  const publicKey = (env.PREP_VAPID_PUBLIC_KEY ?? '').trim();
  const privateKey = (env.PREP_VAPID_PRIVATE_KEY ?? '').trim();
  // Half a key pair is the shape a deploy lands in when only one of the two
  // reaches it, and the browser's subscribe handshake reads the public one
  // from an endpoint that answers an empty string either way.
  if (Boolean(publicKey) !== Boolean(privateKey)) {
    warn(`web push is disabled: PREP_VAPID_${publicKey ? 'PRIVATE' : 'PUBLIC'}_KEY is not set.`);
  }
  if (!publicKey || !privateKey) return new NoWebPush();
  const subject = (env.PREP_VAPID_SUB ?? '').trim() || DEFAULT_VAPID_SUB;
  return new WebCryptoWebPush({ publicKey, privateKey, subject }, () => clock.now());
}

/**
 * The handlers, registered once per isolate: module-level state is shared by
 * every cell of a node, which is right for code and wrong for anything
 * per-cell. The probe graphs only exist in test mode.
 */
function stepRegistryFor(testMode: boolean): StepRegistry {
  const registry = new StepRegistry();
  registerWorkflowSteps(registry);
  if (testMode) registerProbe(registry);
  return registry;
}

/** A celld fetch is bounded by `CELLD_FETCH_TIMEOUT_S`, so a step gets the
 * smaller of that and the configured budget, minus the adapter's headroom. A
 * timeout is a step failure, not an extension. */
export function jobLlmTimeoutMs(env: PublicServiceVars & { PREP_JOB_LLM_TIMEOUT_S?: string }): number {
  const fetchCeiling = envInt(env.CELLD_FETCH_TIMEOUT_S, DEFAULT_FETCH_TIMEOUT_S);
  const wanted = envInt(env.PREP_JOB_LLM_TIMEOUT_S, DEFAULT_JOB_LLM_TIMEOUT_S);
  return Math.max(1, Math.min(wanted, fetchCeiling - FETCH_HEADROOM_S)) * 1000;
}

export function compose(env: Env, warn: (msg: string) => void = console.warn): Composition {
  const memo = compositions.get(env);
  if (memo) return memo;
  refusePinsOutsideTestHosts(env);
  const testMode = env.PREP_TEST_MODE === '1';
  const clock = clockFromEnv(env);
  const webRandom = new WebCryptoRandom();
  const clerk = clerkOrNull(env, clock);
  const freeTier = freeTierConfig(env, { warn });
  const instantTier = freeTierConfig(env, { maxTokens: INSTANT_MAX_OUTPUT_TOKENS, warn });
  const selectDeps: SelectDeps = { env, cipher: cipherOrNull(env, webRandom, warn), warn };
  const identity: IdentityProvider = testMode
    ? new FakeIdentityProvider(env.PREP_INTERNAL_TOKEN ?? '', env.PREP_TEST_SIGN_OUT_URL ?? '')
    : (clerk?.provider ?? new NoIdentityProvider());
  const webhookSecret = (env.CLERK_WEBHOOK_SECRET ?? '').trim();
  const webhooks = webhookSecret ? new SvixVerifier(webhookSecret) : null;
  let signerOnce: Promise<Signer | null> | null = null;
  const freeTierLedger = namespaceFreeTierLedger(env.INSTANT_LIMITER);
  const composition: Composition = {
    clock,
    wallClock: new SystemClock(),
    identity,
    signer: () => {
      signerOnce ??= resolveCookieSecret(env, warn).then((secret) => (secret ? new HmacSigner(secret) : null));
      return signerOnce;
    },
    cipher: selectDeps.cipher,
    clerk: clerk?.provider ?? null,
    clerkConfig: clerk?.config ?? null,
    webhooks,
    pat: new PatIssuer(
      { bytes: (n) => composition.randoms.tokens.bytes(n), choice: (seq) => composition.randoms.tokens.choice(seq) },
      new WebCryptoHasher(),
    ),
    openRouter: new OpenRouterOAuth(webRandom),
    agent: instantTier ? new FreeTierAgent(instantTier, warn) : new RefusingAgent(NO_FUNDING),
    agentFor: (load, meter, opts = {}) => new SelectedAgent(load, { ...selectDeps, timeoutMs: opts.timeoutMs ?? selectDeps.timeoutMs }, meter),
    freeTierAllowance: (owner, now = () => clock.now()) => ({ owner, ledger: freeTierLedger, now }),
    jobsEnabled: env.JOB !== undefined,
    // A deploy with no JOB binding has jobs off: every start refuses, and
    // the use cases take the same branch as an unfunded workflow.
    runner: (ctx) =>
      env.JOB === undefined
        ? new StubWorkflowRunner()
        : new AlarmLedgerRunner({
            jobs: composition.jobCells,
            notify: { repos: ctx.repos, webPush: composition.webPush, vapidPublicKey: composition.vapidPublicKey },
            owner: ctx.owner,
            random: composition.randoms.tokens,
            clock,
          }),
    jobCells: namespaceJobs(env.JOB),
    jobGraphs: testMode ? { ...JOB_GRAPHS, ...PROBE_GRAPHS } : { ...JOB_GRAPHS },
    stepRegistry: stepRegistryFor(testMode),
    jobLlmTimeoutMs: jobLlmTimeoutMs(env),
    jobLedger: (storage) => new SqlJobLedger(storage),
    webPush: webPushOf(env, clock, warn),
    zip: new FflateZip(),
    apkg: new SqlJsApkg(),
    freeTierConfigured: freeTier !== null,
    vapidPublicKey: (env.PREP_VAPID_PUBLIC_KEY ?? '').trim(),
    authUrls: authUrlsOf(clerk?.provider ?? null, identity),
    accountDeleter: testMode ? null : accountDeleterOf(clerk?.config ?? null, webhooks !== null, warn),
    renderer: createRenderer({ clock, root: '' }),
    buildToken: resolveBuildToken(env.PREP_BUILD_ID),
    testMode,
    periodicWork: periodicWorkEnabled(env, testMode),
    internalToken: env.PREP_INTERNAL_TOKEN ?? '',
    authProvider: testMode ? 'tailscale' : 'clerk',
    randoms: testMode ? seededRandoms() : { instant: webRandom, merge: webRandom, tokens: webRandom },
    fuzz: testMode ? false : { random: () => webRandom.bytes(4).reduce((acc, b) => acc * 256 + b, 0) / 2 ** 32 },
    hasher: new WebCryptoHasher(),
    limits: limitsFromEnv(env),
    directory: namespaceDirectory(env.DIRECTORY),
    limiter: namespaceLimiter(env.INSTANT_LIMITER),
    userCells: namespaceUserCells(env.USER),
    userCellsDirect: namespaceUserCells(env.USER, NO_RETRY),
    userRepos: (storage, requestClock) =>
      userRepos(storage, { clock: requestClock, sessionIds: composition.sessionIds(storage), random: composition.randoms.instant, fuzz: composition.fuzz }),
    userCellStorage: (raw) => new ReadCachingStorage(raw),
    sessionIds: (storage) =>
      testMode
        ? new SeededSessionIds({
            get: async () => (await storage.get<number>(SESSION_COUNTER_KEY)) ?? 0,
            set: (n) => storage.put(SESSION_COUNTER_KEY, n),
          })
        : new RandomSessionIds(webRandom),
    directoryRepo: (storage) => new SqlDirectoryRepo(storage),
    limiterRepo: (storage) => new SqlLimiterRepo(storage, composition.limits, callLimitsFromEnv(env)),
    resetRandom: () => {
      if (testMode) composition.randoms = seededRandoms();
    },
    migrateUserCell: (storage) => migrate(storage.sql, USER_MIGRATIONS),
    migrateDirectory: (storage) => migrate(storage.sql, DIRECTORY_MIGRATIONS),
    migrateLimiter: (storage) => migrate(storage.sql, LIMITER_MIGRATIONS),
    migrateJobCell: (storage) => migrate(storage.sql, JOB_MIGRATIONS),
    dataTables: DATA_TABLES,
    importGlobalRows: (storage, table, rows) => importGlobalCellRows(storage.sql, table, rows),
    countRows: (storage, table) => countRows(storage.sql, table),
    lastRowid: (storage, table) => lastRowid(storage.sql, table),
    activity: activityLogOf(env.ACTIVITY, env.ACTIVITY_SALT),
    seedIdBlock: (storage, idx) => seedSequences(storage.sql, idx),
    resetIdBlock: (storage) => resetSequences(storage.sql),
    seedPins: (storage) => new SqlTestPins(storage),
  };
  compositions.set(env, composition);
  return composition;
}

/** The clock a request runs on: the pinned instant it carries, else the
 * composition's. Both spellings are read, because the entry worker's response
 * hooks see the inbound request (`x-prep-test-now`) while a cell sees the
 * forwarded one (`x-prep-now`); one clock per request either way. */
export function clockFor(c: Composition, request: Request): Clock {
  if (!c.testMode) return c.clock;
  const raw = request.headers.get(NOW_HEADER) ?? request.headers.get(TEST_NOW_HEADER);
  if (!raw) return c.clock;
  return new FixedClock(parseFakeNow(raw));
}

/** `Cache-Control: no-cache` on every HTML response, so a page never
 * outlives the session it was rendered for; other content types pass
 * untouched. */
export function noCacheHtml(res: Response): Response {
  if (!(res.headers.get('content-type') ?? '').startsWith('text/html')) return res;
  const out = new Response(res.body, res);
  out.headers.set('cache-control', 'no-cache');
  return out;
}

/** The header a handler sets to ask for a cookie it could not write itself:
 * `mint=<id>` for a freshly created account, `clear` to forget one. */
export const ANON_COOKIE_HEADER = 'x-prep-anon-cookie';

/**
 * What `resolve` could only record, applied on the way out: it has no
 * response. Runs for every response, not just HTML, or a JSON request never
 * clears a dead cookie and never refreshes a live one.
 *
 * A `mint` supersedes both pending updates: the new
 * value is the account the response just handed out, and a stale-cookie
 * delete emitted afterwards would erase it. A `clear` from forget-device,
 * sign-out or a tombstoned cell wins over a refresh for the same reason.
 */
export async function cookieHooks(c: Composition, request: Request, verdict: CookieVerdict, res: Response): Promise<Response> {
  const asked = res.headers.get(ANON_COOKIE_HEADER);
  const secure = new URL(request.url).protocol === 'https:' || (request.headers.get('x-forwarded-proto') ?? '').split(',')[0]?.trim() === 'https';
  const now = clockFor(c, request).now();
  const signer = await c.signer();
  let header: string | null = null;
  if (asked?.startsWith('mint=') && signer) {
    header = setCookieHeader(await mintCookie(signer, asked.slice('mint='.length), Math.floor(now.getTime() / 1000)), secure);
  } else if (asked === 'clear' || verdict.kind === 'stale') {
    header = deleteCookieHeader(now, secure);
  } else if (verdict.kind === 'refresh' && signer) {
    header = setCookieHeader(await mintCookie(signer, verdict.externalId, Math.floor(now.getTime() / 1000)), secure);
  }
  if (header === null && asked === null) return res;
  const out = new Response(res.body, res);
  out.headers.delete(ANON_COOKIE_HEADER);
  if (header !== null) out.headers.append('set-cookie', header);
  return out;
}

/** The composition with some ports replaced, memoized for `env`: how a test
 * hands a cell or the router a spy through the same root. */
export function composeWith(env: Env, overrides: Partial<Composition>): Composition {
  const composition = { ...compose(env), ...overrides };
  compositions.set(env, composition);
  return composition;
}
