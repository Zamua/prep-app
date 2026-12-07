// The JSON study API. Shapes are the CardSource contract the browser
// components drive:
//   next   -> {card, draft} | {caughtUp}
//   submit -> {verdict, ...} | {selfGrade} | {pending}
//   author -> {card}
// A 200 body carries exactly one outcome key; a non-2xx body is
// {error: {code, message}}.
import { grade, GradingError, UnsupportedQuestionType } from '../../domain/grading/index.js';
import { AnswerJsonError } from '../../domain/grading/answerJson.js';
import { deviceLabelFromUa } from '../../domain/study/device.js';
import { sessionOf } from '../../domain/study/session.js';
import { keyedGradeId } from '../../domain/jobs/ids.js';
import { gradeCard } from '../../domain/jobs/snapshot.js';
import { DurationError, parseUntil } from '../durations.js';
import type { CardState, Question, StudySession } from '../entities.js';
import { json, type ApiResult } from '../http.js';
import { AgentUnavailable, RunnerUnavailable, SessionNotFound, StaleVersionError, type Clock, type UserRepos, type WorkflowRunner } from '../ports.js';
import { requireFundedWorkflow } from '../agent/funding.js';
import type { FreeTierAllowance } from '../agent/freeTierBudget.js';
import { asInt, intType, missing, RequestValidationError } from '../validation.js';
import { buildMessage, DEFAULT_PROVIDER, providerLabels, providerUrls } from './handoff.js';

// Free-text types have no deterministic grader: they go to the judge
// when an agent is configured, else to self-grade.
const FREE_TEXT: readonly string[] = ['code', 'short'];
const INBOX_DECK = 'inbox';

export interface StudyDeps {
  repos: UserRepos;
  clock: Clock;
  userAgent: string | null;
  /** Whether any tier funds an LLM judge for this user. */
  agentAvailable: boolean;
  runner: WorkflowRunner;
  /** Whether the shared tier would fund the judge; the start's precondition. */
  freeTierConfigured: boolean;
  /** The shared tier's budget for this owner; read only when it funds them. */
  freeTier: FreeTierAllowance;
}

const error = (status: number, code: string, message: string, extra: Record<string, unknown> = {}): ApiResult =>
  json({ error: { code, message, ...extra } }, status);

const notFound = (what: string): ApiResult => error(404, 'not_found', `${what} not found`);

const stale = (e: StaleVersionError): ApiResult => error(409, 'stale_version', 'session moved on another device', { current_version: e.currentVersion });

// ---- payloads --------------------------------------------------------------

/** `topic` is dropped when unset, so the online and offline card sources
 * hand the components an identical key set. */
function dumpCard(card: Record<string, unknown>): Record<string, unknown> {
  if (card['topic'] === null || card['topic'] === undefined) delete card['topic'];
  return card;
}

export function cardPayload(q: Question): Record<string, unknown> {
  return dumpCard({
    question_id: q.id,
    deck_id: q.deck_id,
    type: q.type,
    prompt: q.prompt,
    choices: q.choices && q.choices.length ? q.choices : null,
    skeleton: q.skeleton,
    language: q.language,
    topic: q.topic,
  });
}

export function revealedPayload(q: Question): Record<string, unknown> {
  return dumpCard({
    question_id: q.id,
    deck_id: q.deck_id,
    type: q.type,
    prompt: q.prompt,
    choices: q.choices && q.choices.length ? q.choices : null,
    skeleton: q.skeleton,
    language: q.language,
    topic: q.topic,
    answer: q.answer,
    rubric: q.rubric,
  });
}

/** Chosen and correct option lists for mcq/multi, empty for every other type. */
function pickedCorrect(q: Question, userAnswer: string, idk: boolean): [string[], string[]] {
  if (q.type !== 'mcq' && q.type !== 'multi') return [[], []];
  const blank = idk || !userAnswer;
  let picked: unknown;
  let correct: unknown;
  try {
    if (q.type === 'multi') {
      picked = blank ? [] : JSON.parse(userAnswer);
      correct = q.answer ? JSON.parse(q.answer) : [];
    } else {
      picked = blank ? [] : [userAnswer];
      correct = q.answer ? [q.answer] : [];
    }
  } catch {
    return [[], []];
  }
  if (!Array.isArray(picked) || !Array.isArray(correct)) return [[], []];
  return [picked.map((p) => String(p)), correct.map((c) => String(c))];
}

function handoff(q: Question, opts: { deckName: string; verdict: Record<string, unknown>; userAnswer: string; idk: boolean }): Record<string, unknown> {
  const [picked, correct] = pickedCorrect(q, opts.userAnswer, opts.idk);
  const message = buildMessage({
    deckName: opts.deckName,
    q: { type: q.type, prompt: q.prompt, answer: q.answer, rubric: q.rubric, choices_list: q.choices ?? [] },
    userAnswer: opts.userAnswer,
    verdict: opts.verdict,
    idk: opts.idk,
    pickedSet: picked,
    correctSet: correct,
  });
  return { message, urls: providerUrls(message), providers: providerLabels(), default: DEFAULT_PROVIDER };
}

export function sessionPayload(s: StudySession, deckName: string): Record<string, unknown> {
  return { id: s.id, version: s.version, status: s.status, state: s.state, deck_id: s.deck_id, deck_name: deckName };
}

export function verdictOutcome(
  q: Question,
  verdict: Record<string, unknown>,
  state: Record<string, unknown>,
  userAnswer: string,
  idk: boolean,
  session: Record<string, unknown> | null,
  deckName = '',
): Record<string, unknown> {
  return {
    verdict: verdict['result'] ?? null,
    feedback: verdict['feedback'] || '',
    nextDueMinutes: state['interval_minutes'] ?? null,
    idk,
    answer: userAnswer,
    card: revealedPayload(q),
    session,
    handoff: handoff(q, { deckName, verdict, userAnswer, idk }),
  };
}

function caughtUp(deps: StudyDeps, deckId: number, session: Record<string, unknown> | null): Record<string, unknown> {
  return { caughtUp: { nextDueMinutes: deps.repos.cards.nextDueMinutes(deckId) }, session };
}

export const pollUrl = (wid: string, sid = ''): string => (sid ? `/api/study/grading/${wid}?sid=${sid}` : `/api/study/grading/${wid}`);

// ---- request bodies --------------------------------------------------------

const asObject = (body: unknown): Record<string, unknown> => (typeof body === 'object' && body !== null && !Array.isArray(body) ? (body as Record<string, unknown>) : {});

export interface SubmitBody {
  question_id: number;
  version: number | null;
  answer: string;
  idk: boolean;
  /** A self-grade after the reveal. */
  verdict: 'right' | 'wrong' | null;
}

/** An integer field, or null when absent; anything else is a 422. */
function optionalInt(o: Record<string, unknown>, key: string): number | null {
  const raw = o[key];
  if (raw === undefined || raw === null) return null;
  const n = asInt(raw);
  if (n === null) throw new RequestValidationError([intType(['body', key], raw)]);
  return n;
}

function requiredInt(o: Record<string, unknown>, key: string, body: unknown): number {
  const n = optionalInt(o, key);
  if (n === null) throw new RequestValidationError([missing(['body', key], body)]);
  return n;
}

function parseSubmit(body: unknown): { value: SubmitBody } | { refused: ApiResult } {
  const o = asObject(body);
  const questionId = requiredInt(o, 'question_id', body);
  const version = optionalInt(o, 'version');
  const verdict = typeof o['verdict'] === 'string' ? o['verdict'] : null;
  if (verdict !== null && verdict !== 'right' && verdict !== 'wrong') return { refused: error(422, 'invalid_verdict', "verdict must be 'right' or 'wrong'") };
  return {
    value: {
      question_id: questionId,
      version,
      answer: typeof o['answer'] === 'string' ? o['answer'] : '',
      idk: Boolean(o['idk']),
      verdict,
    },
  };
}

const parseVersion = (body: unknown): number => requiredInt(asObject(body), 'version', body);

/** A session submission and the version it was made against. */
interface Answering {
  s: StudySession;
  version: number;
}

// ---- session view ----------------------------------------------------------

/** What the client should render for this session right now: a card, a
 * verdict already waiting, an in-flight grade, or caught-up. */
function sessionView(deps: StudyDeps, s: StudySession): ApiResult {
  const { repos } = deps;
  const deckName = repos.decks.findName(s.deck_id) || '';
  const payload = sessionPayload(s, deckName);
  const state = sessionOf(s);
  switch (state.kind) {
    case 'abandoned':
      return json({ ended: { reason: 'abandoned' }, session: payload });
    case 'completed':
      return json(caughtUp(deps, s.deck_id, payload));
    case 'result': {
      const q = repos.questions.get(state.questionId);
      if (q === null) return notFound('question');
      const userAnswer = repos.reviews.getLastUserAnswer(q.id) || '';
      return json(verdictOutcome(q, state.verdict, state.srs, userAnswer, userAnswer === '', payload, deckName));
    }
    case 'grading':
      return json({ pending: { poll: pollUrl(state.workflowId, s.id), workflow_id: state.workflowId }, session: payload });
    case 'awaiting': {
      const q = state.questionId !== null ? repos.questions.get(state.questionId) : null;
      if (q === null) {
        // No card left to show: the same synchronous bump the HTML view
        // does, so both surfaces agree on the row.
        repos.sessions.markCompleted(s.id);
        const done = repos.sessions.get(s.id);
        return json(caughtUp(deps, s.deck_id, done ? sessionPayload(done, deckName) : payload));
      }
      return json({ card: cardPayload(q), draft: state.draft || q.skeleton || '', session: payload });
    }
  }
}

// ---- submission ------------------------------------------------------------

async function submit(
  deps: StudyDeps,
  body: SubmitBody,
  opts: { q: Question; deckName: string; at: Answering | null },
): Promise<ApiResult> {
  const { repos } = deps;
  const { q, deckName, at } = opts;
  const s = at?.s ?? null;
  const idk = Boolean(body.idk);
  const session = s !== null ? sessionPayload(s, deckName) : null;
  if (at !== null) {
    try {
      repos.sessions.assertAnswerable(at.s.id, q.id, at.version);
    } catch (e) {
      if (e instanceof StaleVersionError) return stale(e);
      throw e;
    }
  }

  // A self-grade decision arrives after the reveal, so it is already a
  // verdict: record it like any deterministic one.
  if (body.verdict !== null) {
    return record(deps, { q, verdict: { result: body.verdict, feedback: '(self-graded)' }, userAnswer: body.answer, idk: false, at });
  }

  const userAnswer = idk ? '' : body.answer;

  if (FREE_TEXT.includes(q.type) && !idk) {
    const selfGrade = (current: Record<string, unknown> | null): ApiResult => json({ selfGrade: true, answer: userAnswer, card: revealedPayload(q), session: current });
    if (!deps.agentAvailable) return selfGrade(session);
    const key = at !== null ? `${at.s.id}v${at.version}` : null;
    // Claimed before the start yields, so a write interleaved with the start
    // meets the claim instead of moving the session under a job that will
    // still record its review.
    const claimed = key !== null ? keyedGradeId(q.id, key) : null;
    let wid: string;
    try {
      await requireFundedWorkflow(repos, deps.freeTierConfigured, deps.freeTier);
      if (at !== null && claimed !== null) repos.sessions.setGrading(at.s.id, q.id, claimed, at.version);
      const started = await deps.runner.start('GradeAnswer', {
        questionId: q.id,
        deckName,
        userAnswer,
        idk,
        sessionId: s ? s.id : '',
        card: gradeCard({ type: q.type, prompt: q.prompt, answer: q.answer, rubric: q.rubric ?? '' }),
      }, key !== null ? { idempotencyKey: key } : undefined);
      wid = claimed ?? started.workflowId;
      repos.jobs.register({
        workflowId: wid,
        workflowType: 'grading',
        deckId: null,
        deckName,
        urlPath: s !== null ? `/grading/${wid}?sid=${s.id}` : `/grading/${wid}`,
        initialStatus: 'grading',
      });
    } catch (e) {
      if (e instanceof StaleVersionError) return stale(e);
      // No tier funds an LLM judge for this user: self-grade rather than
      // book a worker slot the activity cannot pay. A refused start made no
      // job, so the claim is released.
      if (e instanceof RunnerUnavailable || e instanceof AgentUnavailable) {
        if (s === null || claimed === null) return selfGrade(session);
        repos.sessions.gradingAbandoned(s.id, claimed);
        const released = repos.sessions.get(s.id);
        return selfGrade(released ? sessionPayload(released, deckName) : session);
      }
      // Any other failure may follow a start that landed, so the claim
      // stands: the poll lands that job's verdict, or releases the session
      // when no job backs the id.
      return error(502, 'grading_start_failed', `failed to start grading workflow: ${e instanceof Error ? e.message : String(e)}`);
    }
    const sid = s !== null ? s.id : '';
    const moved = s !== null ? repos.sessions.get(sid) : null;
    return json({ pending: { poll: pollUrl(wid, sid), workflow_id: wid }, session: moved ? sessionPayload(moved, deckName) : session });
  }

  let verdict: Record<string, unknown>;
  try {
    verdict = grade(q as unknown as Record<string, unknown>, userAnswer, idk) as unknown as Record<string, unknown>;
  } catch (e) {
    // An ungradable type, an unreadable stored answer, or malformed JSON
    // in a `multi` submission: the learner's fault or the row's, not a bug.
    if (e instanceof UnsupportedQuestionType || e instanceof GradingError || e instanceof AnswerJsonError) return error(422, 'not_gradable', e.message);
    throw e;
  }
  return record(deps, { q, verdict, userAnswer, idk, at });
}

/** Write a settled verdict, then reply with the recorded outcome. */
function record(
  deps: StudyDeps,
  opts: { q: Question; verdict: Record<string, unknown>; userAnswer: string; idk: boolean; at: Answering | null },
): ApiResult {
  const { repos } = deps;
  const { q, verdict, userAnswer, idk, at } = opts;
  if (at === null) {
    const state = repos.reviews.record(q.id, verdict['result'] as 'right' | 'wrong', userAnswer, String(verdict['feedback'] || ''));
    return json(verdictOutcome(q, verdict, state as unknown as Record<string, unknown>, userAnswer, idk, null));
  }
  let state: CardState;
  try {
    state = repos.tx.sync(() => {
      const recorded = repos.reviews.record(q.id, verdict['result'] as 'right' | 'wrong', userAnswer, String(verdict['feedback'] || ''));
      repos.sessions.recordAnswerSync(at.s.id, q.id, at.version, userAnswer, verdict, recorded as unknown as Record<string, unknown>);
      return recorded;
    });
  } catch (e) {
    if (e instanceof StaleVersionError) return stale(e);
    throw e;
  }
  const moved = repos.sessions.get(at.s.id);
  const deckName = repos.decks.findName(at.s.deck_id) || '';
  return json(verdictOutcome(q, verdict, state as unknown as Record<string, unknown>, userAnswer, idk, moved ? sessionPayload(moved, deckName) : null));
}

// ---- session lifecycle ------------------------------------------------------

/** Resume the open session on this deck, or start a fresh one, and return
 * the first view. `fresh` abandons the open one first. */
export async function begin(deps: StudyDeps, name: string, body: unknown): Promise<ApiResult> {
  const { repos } = deps;
  const deckId = repos.decks.getOrCreate(name);
  if (repos.decks.getType(deckId) === 'trivia') return error(400, 'not_studiable', 'trivia decks have no study sessions');
  const fresh = Boolean(asObject(body)['fresh']);
  const existing = repos.sessions.findActiveForDeck(deckId);
  let s: StudySession | null;
  if (existing && !fresh) {
    s = existing;
  } else {
    if (existing) repos.sessions.abandon(existing.id);
    const sid = await repos.sessions.create(deckId, deviceLabelFromUa(deps.userAgent));
    s = repos.sessions.get(sid);
  }
  if (s === null) return notFound('session');
  return sessionView(deps, s);
}

export function sessionNext(deps: StudyDeps, sid: string): ApiResult {
  const s = deps.repos.sessions.get(sid);
  if (s === null) return notFound('session');
  return sessionView(deps, s);
}

export function sessionAdvance(deps: StudyDeps, sid: string, body: unknown): ApiResult {
  const version = parseVersion(body);
  const { repos } = deps;
  if (repos.sessions.get(sid) === null) return notFound('session');
  try {
    repos.sessions.advance(sid, version);
  } catch (e) {
    if (e instanceof StaleVersionError) return stale(e);
    throw e;
  }
  const moved = repos.sessions.get(sid);
  if (moved === null) return notFound('session');
  return sessionView(deps, moved);
}

export async function sessionSubmit(deps: StudyDeps, sid: string, body: unknown): Promise<ApiResult> {
  const parsed = parseSubmit(body);
  if ('refused' in parsed) return parsed.refused;
  const { repos } = deps;
  const s = repos.sessions.get(sid);
  if (s === null) return notFound('session');
  const q = repos.questions.get(parsed.value.question_id);
  if (q === null) return notFound('question');
  const version = parsed.value.version;
  if (version === null) return error(422, 'version_required', 'session submissions must carry the version');
  return submit(deps, parsed.value, { q, deckName: repos.decks.findName(s.deck_id) || '', at: { s, version } });
}

/** Autosave the in-progress answer. Version-checked like every other mutation. */
export function sessionDraft(deps: StudyDeps, sid: string, body: unknown): ApiResult {
  const o = asObject(body);
  const version = parseVersion(body);
  const draft = typeof o['draft'] === 'string' ? o['draft'] : '';
  try {
    return json({ version: deps.repos.sessions.updateDraft(sid, draft, version) });
  } catch (e) {
    if (e instanceof StaleVersionError) return stale(e);
    if (e instanceof SessionNotFound) return notFound('session');
    throw e;
  }
}

export function sessionAbandon(deps: StudyDeps, sid: string): ApiResult {
  const { repos } = deps;
  const s = repos.sessions.get(sid);
  if (s === null) return notFound('session');
  repos.sessions.abandon(sid);
  return sessionView(deps, repos.sessions.get(sid) ?? s);
}

/** Hide the session from the Continue strip until it wakes; `preset=wake` clears it. */
export function sessionSnooze(deps: StudyDeps, sid: string, body: unknown): ApiResult {
  const { repos } = deps;
  const s = repos.sessions.get(sid);
  if (s === null) return notFound('session');
  const o = asObject(body);
  const preset = String(o['preset'] ?? '').trim().toLowerCase();
  let until: string | null = null;
  if (preset !== 'wake') {
    try {
      until = parseUntil({ preset: preset || null, custom: o['custom'], unit: o['unit'], now: deps.clock.now() });
    } catch (e) {
      if (e instanceof DurationError) return error(400, 'invalid_duration', e.message);
      throw e;
    }
  }
  repos.sessions.snooze(sid, until);
  return json({ snoozed_until: until, session: sessionPayload(s, repos.decks.findName(s.deck_id) || '') });
}

// ---- deck-scoped study (no session) -----------------------------------------

/** One due card from the deck. A read never creates the deck, so an
 * unknown name is 404. */
export function deckNext(deps: StudyDeps, name: string): ApiResult {
  const { repos } = deps;
  const deckId = repos.decks.findId(name);
  if (deckId === null) return notFound('deck');
  if (repos.decks.getType(deckId) === 'trivia') return error(400, 'not_studiable', 'trivia decks have no study queue');
  const due = repos.cards.dueQuestions(deckId, 1);
  if (!due.length) return json(caughtUp(deps, deckId, null));
  const q = repos.questions.get(due[0]!.id);
  if (q === null) return notFound('question');
  return json({ card: cardPayload(q), draft: q.skeleton || '', session: null });
}

export async function deckSubmit(deps: StudyDeps, name: string, body: unknown): Promise<ApiResult> {
  const parsed = parseSubmit(body);
  if ('refused' in parsed) return parsed.refused;
  const { repos } = deps;
  if (repos.decks.findId(name) === null) return notFound('deck');
  const q = repos.questions.get(parsed.value.question_id);
  if (q === null) return notFound('question');
  return submit(deps, parsed.value, { q, deckName: name, at: null });
}

// ---- authoring ---------------------------------------------------------------

/** A manually authored card: a `short` question due immediately, matching
 * the offline author flow. */
export function authorCard(deps: StudyDeps, body: unknown): ApiResult {
  const o = asObject(body);
  const errors = [];
  if (o['prompt'] === undefined || o['prompt'] === null) errors.push(missing(['body', 'prompt'], body));
  if (o['answer'] === undefined || o['answer'] === null) errors.push(missing(['body', 'answer'], body));
  if (errors.length) throw new RequestValidationError(errors);
  const { repos } = deps;
  const prompt = String(o['prompt']).trim();
  const answer = String(o['answer']).trim();
  if (!prompt || !answer) return error(422, 'invalid_card', 'both the front and the back are required');
  let deckId = o['deck_id'] === undefined || o['deck_id'] === null ? null : Number(o['deck_id']);
  if (deckId === null) deckId = repos.decks.getOrCreate(INBOX_DECK);
  const deckType = repos.decks.getType(deckId);
  if (deckType === null) return notFound('deck');
  if (deckType === 'trivia') return error(400, 'not_studiable', 'trivia decks are not studied from the card loop');
  const qid = repos.questions.add(deckId, { type: 'short', prompt, answer });
  const q = repos.questions.get(qid);
  if (q === null) return notFound('question');
  return json({ card: revealedPayload(q) }, 201);
}

// The grading poll lives in ./grading.ts; these are what it renders with.
export { error as studyError, notFound as notFoundResult };
