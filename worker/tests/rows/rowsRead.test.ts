// What a request costs in SQLite rows read, the unit the platform bills.
//
// Two pins over the same recorded day. The plans pin always runs: every loop
// the study and authoring requests run is bounded by current work, never by
// how much history the account holds. The workerd pin replays the day in
// workerd and holds each request to a rows-read ceiling on a lived-in account
// and on one with three times its history; it runs where a workerd binary is
// found (`PREP_WORKERD`, or the `workerd` package).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { workerEnv } from '../api/harness.js';
import { buildAccount, DECKS, NOW, REALISTIC, type Account, type AccountShape } from './account.js';
import { Day } from './day.js';
import { BIG_DECK, buildLibrary, LIBRARY_CARDS, LIBRARY_DUE, TRIVIA_CARDS } from './library.js';
import { DECK_PAGE_SIZE } from '../../app/decks/pages.js';
import { unboundedLoops } from './plans.js';
import { Recorder, snapshot, type Snapshot } from './recorder.js';
import { locateWorkerd, Workerd, type Tally } from './workerd.js';

/** The requests a study session and card authoring send, and their ceilings. */
const CEILINGS: Record<string, number> = {
  'session begin': 32,
  'review submit': 32,
  'session advance': 45,
  'mcp add card': 36,
  'in-app add card': 35,
  'mcp edit card': 30,
};

interface RecordedDay {
  account: Account;
  snap: Snapshot;
  rec: Recorder;
}

/** Activity logging on, as a deploy that counts its use runs. */
const loggingEnv = () => Object.assign(workerEnv(), { ACTIVITY: { writeDataPoint: () => {} }, ACTIVITY_SALT: 'rows' });

async function recordDay(shape: AccountShape): Promise<RecordedDay> {
  const account = await buildAccount(loggingEnv(), shape);
  const snap = snapshot(account.storage);
  const rec = new Recorder(account.storage);
  const day = new Day(account.env, account);
  await rec.during('warm', () => day.dashboard());
  for (const deck of [DECKS[1]!, DECKS[2]!]) {
    await rec.during('session begin', () => day.begin(deck));
    for (let i = 0; i < 6; i++) {
      await rec.during('review submit', async () => expect(await day.submit(i % 4 !== 3)).toBe(true));
      await rec.during('session advance', () => day.advance());
    }
  }
  const added: number[] = [];
  for (let i = 0; i < 2; i++) {
    await rec.during('mcp add card', async () => void added.push(await day.mcpAddCard(DECKS[i]!, i)));
    await rec.during('in-app add card', () => day.appAddCard(DECKS[i]!, i));
    await rec.during('mcp edit card', () => day.mcpEditCard(added[i]!, i));
    await rec.during('dashboard', () => day.dashboard());
    await rec.during('deck page', () => day.deckPage(DECKS[1]!));
  }
  return { account, snap, rec };
}

/** The page reads on a large library, and their ceilings. A listed card costs
 * four rows: its question through the index, its schedule, and the seek for
 * reviews its counters have not taken in. The deck page also counts the due
 * cards, off the due index: two rows for each one the account has. */
const PAGE_CEILINGS: Record<string, number> = {
  dashboard: 600,
  'deck page': 4 * DECK_PAGE_SIZE + 2 * LIBRARY_DUE + 100,
  'deck page, next cards': 4 * DECK_PAGE_SIZE + 100,
  // Every card goes to the device: its question and its schedule.
  'offline snapshot': 2 * LIBRARY_CARDS + 300,
};

/** The loops on those pages that still grow with what the account holds. */
const PAGE_WALKS: Record<string, string[]> = {
  dashboard: [],
  'deck page': [],
  'deck page, next cards': [],
  // The snapshot is the whole library, by design.
  'offline snapshot': ['questions: SCAN q'],
};

async function recordPages(reviewsPerCard: number, triviaCards = TRIVIA_CARDS): Promise<RecordedDay> {
  const account = await buildLibrary(loggingEnv(), reviewsPerCard, triviaCards);
  const snap = snapshot(account.storage);
  const rec = new Recorder(account.storage);
  const day = new Day(account.env, account);
  const { id: cursor } = account.storage.db.prepare('SELECT id FROM questions WHERE deck_id = ? ORDER BY id DESC LIMIT 1 OFFSET ?').get(account.deckIds.get(BIG_DECK)!, DECK_PAGE_SIZE - 1) as { id: number };
  await rec.during('dashboard', () => day.dashboard());
  await rec.during('deck page', () => day.deckPage(BIG_DECK));
  await rec.during('deck page, next cards', () => day.get(`/deck/${BIG_DECK}/cards?before=${cursor}&shown=${DECK_PAGE_SIZE}`));
  await rec.during('offline snapshot', () => day.get('/api/offline/snapshot'));
  return { account, snap, rec };
}

const TRIVIA_LABELS = ['trivia answer', 'trivia session answer', 'trivia add card'];

async function recordTrivia(triviaCards: number): Promise<RecordedDay> {
  const account = await buildLibrary(loggingEnv(), 1, triviaCards);
  const snap = snapshot(account.storage);
  const rec = new Recorder(account.storage);
  const day = new Day(account.env, account);
  const ids = (account.storage.db.prepare('SELECT id FROM questions WHERE deck_id = ? ORDER BY id').all(account.deckIds.get('trivia-mix')!) as { id: number }[]).map((r) => r.id);
  for (let i = 0; i < 3; i++) {
    await rec.during('trivia answer', () => day.answerTrivia(ids[i]!, `a-${i}`));
    await rec.during('trivia session answer', () => day.sessionAnswerTrivia('trivia-mix', ids[i + 3]!, `a-${i + 3}`));
    await rec.during('trivia add card', () => day.formAddTrivia('trivia-quiet', i));
  }
  const answered = account.storage.db.prepare("SELECT COUNT(*) AS n FROM trivia_queue WHERE last_answered_at > ?").get('2026') as { n: number };
  expect(answered.n).toBeGreaterThanOrEqual(6);
  return { account, snap, rec };
}

const HISTORY: AccountShape = { ...REALISTIC, history: 3 };

let lived: RecordedDay;
let older: RecordedDay;
let library: RecordedDay;
let studiedLibrary: RecordedDay;
let triviaLibrary: RecordedDay;
let answers: RecordedDay;
let manyAnswers: RecordedDay;

beforeAll(async () => {
  lived = await recordDay(REALISTIC);
  older = await recordDay(HISTORY);
  library = await recordPages(10);
  studiedLibrary = await recordPages(30);
  triviaLibrary = await recordPages(10, 10 * TRIVIA_CARDS);
  answers = await recordTrivia(TRIVIA_CARDS);
  manyAnswers = await recordTrivia(10 * TRIVIA_CARDS);
}, 60_000);

describe('the plans behind the dashboard and the deck page', () => {
  for (const [label, walks] of Object.entries(PAGE_WALKS)) {
    it(`${label}: nothing grows with the account but what is listed here`, () => {
      const statements = library.rec.statements.filter((s) => s.label === label);
      expect(statements.length).toBeGreaterThan(0);
      expect(unboundedLoops(library.account.storage.db, statements)).toEqual(walks);
    });
  }
});

describe('the plans behind a trivia answer and a trivia card', () => {
  for (const label of TRIVIA_LABELS) {
    it(`${label}: every loop is bounded`, () => {
      const statements = answers.rec.statements.filter((s) => s.label === label);
      expect(statements.length).toBeGreaterThan(0);
      expect(unboundedLoops(answers.account.storage.db, statements)).toEqual([]);
    });
  }
});

describe('the plans behind a study session and card authoring', () => {
  for (const label of Object.keys(CEILINGS)) {
    it(`${label}: every loop is bounded by current work, not history`, () => {
      const statements = lived.rec.statements.filter((s) => s.label === label);
      expect(statements.length).toBeGreaterThan(0);
      expect(unboundedLoops(lived.account.storage.db, statements)).toEqual([]);
    });
  }
});

const WORKERD = locateWorkerd();

if (WORKERD === null) process.stderr.write('\nWARNING: rows-read ceilings SKIPPED, no workerd binary. Run `make setup`, or `make rows WORKERD=/path/to/workerd`.\n');

describe.skipIf(WORKERD === null)('rows read per request, measured by workerd', () => {
  let workerd: Workerd;
  const tallies = new Map<RecordedDay, Map<string, Tally>>();
  const perRequest = (day: RecordedDay, label: string) => {
    const t = tallies.get(day)!.get(label)!;
    return t.read / t.requests;
  };

  beforeAll(async () => {
    workerd = await Workerd.start(WORKERD!);
    for (const day of [lived, older, library, studiedLibrary, triviaLibrary, answers, manyAnswers]) tallies.set(day, await workerd.replay(day.snap, day.rec.statements, day.rec.counts));
    if (process.env['PREP_ROWS_REPORT']) {
      const rows = [...tallies.get(lived)!.keys()].map((label) => ({
        label,
        read: Math.round(perRequest(lived, label)),
        'read, 3x history': Math.round(perRequest(older, label)),
        written: Math.round(tallies.get(lived)!.get(label)!.written / tallies.get(lived)!.get(label)!.requests),
      }));
      console.table(rows);
      console.table(TRIVIA_LABELS.map((label) => ({ label, read: perRequest(answers, label), 'read, 10x trivia': perRequest(manyAnswers, label), written: tallies.get(answers)!.get(label)!.written / tallies.get(answers)!.get(label)!.requests })));
      for (const label of TRIVIA_LABELS) console.log(label, unboundedLoops(answers.account.storage.db, answers.rec.statements.filter((s) => s.label === label)));
      console.table(Object.keys(PAGE_CEILINGS).map((label) => ({ label, '10 reviews a card': perRequest(library, label), '30 reviews a card': perRequest(studiedLibrary, label), '10x trivia': perRequest(triviaLibrary, label) })));
    }
  }, 60_000);

  afterAll(() => workerd?.stop());

  for (const [label, ceiling] of Object.entries(CEILINGS)) {
    it(`${label}: at most ${ceiling} rows, with three times the history too`, () => {
      expect(perRequest(lived, label)).toBeLessThanOrEqual(ceiling);
      expect(perRequest(older, label)).toBeLessThanOrEqual(ceiling);
    });
  }

  for (const [label, ceiling] of Object.entries(PAGE_CEILINGS)) {
    it(`${label} on a large library: at most ${ceiling} rows, however long the history`, () => {
      expect(perRequest(library, label)).toBeLessThanOrEqual(ceiling);
      expect(perRequest(studiedLibrary, label)).toBe(perRequest(library, label));
    });
  }

  it('dashboard: the same rows for ten times the trivia cards', () => {
    expect(perRequest(triviaLibrary, 'dashboard')).toBe(perRequest(library, 'dashboard'));
  });

  it('dashboard: two rows per card due, never the review history or the trivia cards', () => {
    for (const day of [lived, older]) {
      const db = day.account.storage.db;
      const due = (db.prepare('SELECT COUNT(*) AS n FROM cards WHERE next_due <= ?').get(NOW.replace('Z', '+00:00')) as { n: number }).n;
      expect(perRequest(day, 'dashboard')).toBeLessThanOrEqual(2 * due + 200);
    }
  });

  // The cards no trivia answer has reached are still walked by the alarm's
  // plan, so what the answer itself adds is measured against those.
  for (const label of TRIVIA_LABELS) {
    it(`${label}: no walk of the deck`, () => {
      const unanswered = (day: RecordedDay) => (day.account.storage.db.prepare('SELECT COUNT(*) AS n FROM trivia_queue WHERE last_answered_at IS NULL').get() as { n: number }).n;
      expect(Math.round(perRequest(manyAnswers, label) - perRequest(answers, label))).toBeLessThanOrEqual(unanswered(manyAnswers) - unanswered(answers));
    });
  }

  it('deck page: bounded by the cards it lists and the cards due', () => {
    for (const day of [lived, older]) {
      const db = day.account.storage.db;
      const deck = day.account.deckIds.get(DECKS[1]!)!;
      const cards = (db.prepare('SELECT COUNT(*) AS n FROM questions WHERE deck_id = ?').get(deck) as { n: number }).n;
      // The recorded day's settled history is imported, so each of those cards
      // still reads its five reviews until it is next studied.
      const uncounted = (
        db.prepare('SELECT COUNT(*) AS n FROM reviews r JOIN cards c ON c.question_id = r.question_id JOIN questions q ON q.id = r.question_id WHERE q.deck_id = ? AND r.id > c.counted_through').get(deck) as { n: number }
      ).n;
      const due = (db.prepare('SELECT COUNT(*) AS n FROM cards WHERE next_due <= ?').get(NOW.replace('Z', '+00:00')) as { n: number }).n;
      expect(perRequest(day, 'deck page')).toBeLessThanOrEqual(4 * Math.min(cards, DECK_PAGE_SIZE) + 1.5 * uncounted + 2 * due + 100);
    }
  });
});
