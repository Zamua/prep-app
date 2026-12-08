// The kept mastery figures and queue tail against the reads over the cards
// they replaced, after every way a queue row or its question arrives, changes, moves or goes.
import { describe, expect, it } from 'vitest';
import { applyImage, imageOf } from '../../runtime/cells/image.js';
import { SeededRandom } from '../../runtime/adapters/random.js';
import { USER_MIGRATIONS, migrate } from '../../runtime/adapters/sql/migrate.js';
import { FakeCellStorage } from '../fakes/sqlStorage.js';
import { Db } from '../../runtime/adapters/sql/storage.js';
import { cell, type Cell } from './setup.js';

/** `deckStats` as it was, counting the deck's cards. */
const COUNTED = `SELECT COUNT(*) AS total,
       SUM(CASE WHEN tq.last_answered_at IS NULL THEN 1 ELSE 0 END) AS unanswered,
       SUM(CASE WHEN tq.last_answered_correctly = 0 THEN 1 ELSE 0 END) AS wrong,
       SUM(CASE WHEN tq.last_answered_correctly = 1 THEN 1 ELSE 0 END) AS mastered
  FROM trivia_queue tq JOIN questions q ON q.id = tq.question_id
 WHERE q.deck_id = ?`;

/** A deck's highest position, as appending and answering used to find it. */
const highest = (c: Cell, deck: number) =>
  Number(c.storage.sql.exec('SELECT COALESCE(MAX(tq.queue_position), 0) AS m FROM trivia_queue tq JOIN questions q ON q.id = tq.question_id WHERE q.deck_id = ?', deck).toArray()[0]!['m']);

const positionOf = (c: Cell, question: number) => (c.storage.rows('trivia_queue') as { question_id: number; queue_position: number }[]).find((r) => r.question_id === question)!.queue_position;

/** A kept tail may be absent, never wrong. */
function tailsHold(c: Cell, step: string): void {
  for (const { deck_id, position } of c.storage.rows('deck_trivia_tail') as { deck_id: number; position: number }[]) {
    expect({ step, deck_id, position }).toEqual({ step, deck_id, position: highest(c, deck_id) });
  }
}

function agree(c: Cell, step: string): void {
  tailsHold(c, step);
  for (const { id } of c.storage.rows('decks') as { id: number }[]) {
    const row = c.storage.sql.exec(COUNTED, id).toArray()[0]!;
    const counted = Object.fromEntries(Object.entries(row).map(([k, v]) => [k, Number(v ?? 0)]));
    expect({ step, id, ...c.repos.trivia.deckStats(id) }).toEqual({ step, id, ...counted });
  }
}

function drive(seed: number): Cell {
  const c = cell();
  const random = new SeededRandom(seed);
  const pick = <T>(items: readonly T[]) => random.choice([...items]);
  let n = 0;
  const decks = () => (c.storage.rows('decks') as { id: number; name: string }[]);
  const queued = () => (c.storage.rows('trivia_queue') as { question_id: number }[]).map((r) => r.question_id);
  const newDeck = () => c.repos.decks.createTrivia(`t${n++}`, { topic: 'History', intervalMinutes: 60 });
  const newQuestion = () => c.repos.questions.add(pick(decks()).id, { type: 'short', prompt: `p${n++}`, answer: 'a' });
  newDeck();
  const steps: [string, () => void][] = [
    ['deck', () => void newDeck()],
    ['append', () => {
      const q = newQuestion();
      const deck = c.repos.questions.get(q)!.deck_id;
      const want = highest(c, deck) + 1;
      expect(c.repos.trivia.appendCard(q, deck).queue_position).toBe(want);
    }],
    ['import entry', () => c.repos.trivia.importEntry(newQuestion(), pick([0, 1, 5, n, 2 * n]), pick([{}, { lastAnsweredAt: 't', lastAnsweredCorrectly: 0 }, { lastAnsweredAt: 't', lastAnsweredCorrectly: 1 }, { lastAnsweredAt: 't' }, { lastAnsweredCorrectly: 1 }]))],
    ['answer', () => {
      const q = pick(queued());
      const want = highest(c, c.repos.questions.get(q)!.deck_id) + 1;
      c.repos.trivia.markAnswered(q, pick([true, false]));
      expect(positionOf(c, q)).toBe(want);
    }],
    // A card added over MCP has no queue row, and its page still takes an answer.
    ['answer unqueued', () => c.repos.trivia.markAnswered(newQuestion(), true)],
    // An import under 'update' can move a row anywhere, down included.
    ['reposition', () => void c.storage.sql.exec('UPDATE trivia_queue SET queue_position = ? WHERE question_id = ?', pick([0, 1, 7, 3 * n]), pick(queued()))],
    ['regrade', () => c.repos.trivia.setLastCorrectness(pick(queued()), pick([true, false]))],
    ['move', () => c.repos.questions.moveToDeck([pick(queued()), pick(queued())], pick(decks()).id)],
    ['delete question', () => void c.repos.questions.delete(pick(queued()))],
    ['delete queue row', () => void c.storage.sql.exec('DELETE FROM trivia_queue WHERE question_id = ?', pick(queued()))],
    ['delete deck', () => void (decks().length > 1 && c.repos.decks.delete(pick(decks()).name))],
  ];
  const weighted = steps.flatMap((s) => (['append', 'import entry', 'answer'].includes(s[0]) ? [s, s, s] : [s]));
  for (let i = 0; i < 250; i++) {
    const [name, run] = pick(weighted);
    if (!['deck', 'append', 'import entry', 'answer unqueued'].includes(name) && queued().length === 0) continue;
    run();
    agree(c, `${seed}:${i} ${name}`);
  }
  return c;
}

describe('the kept trivia counts', () => {
  it('match counting the cards after every write', () => {
    for (const seed of [1, 2, 3, 4, 5]) drive(seed);
  });

  for (const conflict of ['ignore', 'update'] as const) {
    it(`match when a cell is copied under '${conflict}', twice over, and after a wipe`, () => {
      const source = drive(7);
      const target = cell();
      const copy = () => target.repos.export.importRows(source.repos.export.dump(), { idempotentBy: 'id', conflict });
      copy();
      copy();
      agree(target, 'copied');
      const ids = (source.storage.rows('trivia_queue') as { question_id: number }[]).map((r) => r.question_id);
      for (const id of ids) source.repos.trivia.markAnswered(id, false);
      source.storage.sql.exec('UPDATE trivia_queue SET queue_position = 1 WHERE question_id = ?', ids.at(-1)!);
      copy();
      agree(target, 'copied again');
      target.repos.export.wipe();
      expect(target.storage.rows('deck_trivia_counts')).toEqual([]);
      expect(target.storage.rows('deck_trivia_tail')).toEqual([]);
    });
  }

  it('are backfilled the same on a cell that already holds a studied queue', () => {
    const c = drive(11);
    const db = new Db(c.storage.sql);
    for (const name of ['insert', 'delete', 'answer', 'question_delete', 'move']) db.script(`DROP TRIGGER trg_trivia_counts_${name}`);
    db.script('DROP TABLE deck_trivia_counts');
    for (const name of ['insert', 'position', 'delete', 'question_delete', 'move']) db.script(`DROP TRIGGER trg_trivia_tail_${name}`);
    db.script('DROP TABLE deck_trivia_tail');
    for (const v of [7, 8]) USER_MIGRATIONS.find((m) => m.version === v)!.apply(db);
    agree(c, 'backfilled');
  });

  it('keep a tail once a deck has been appended to or answered, and find it again after the last card goes', () => {
    const c = cell();
    const deck = c.repos.decks.createTrivia('t', { topic: 'History', intervalMinutes: 60 });
    const ids = ['a', 'b', 'c'].map((p) => {
      const q = c.repos.questions.add(deck, { type: 'short', prompt: p, answer: 'a' });
      c.repos.trivia.appendCard(q, deck);
      return q;
    });
    const tail = () => c.storage.rows('deck_trivia_tail');
    expect(tail()).toEqual([{ deck_id: deck, position: 3 }]);
    c.repos.questions.delete(ids[2]!);
    expect(tail()).toEqual([]);
    c.repos.trivia.markAnswered(ids[0]!, true);
    expect(positionOf(c, ids[0]!)).toBe(3);
    expect(tail()).toEqual([{ deck_id: deck, position: 3 }]);
  });

  it('arrive as they were in a cell image', async () => {
    const source = drive(9);
    const target = new FakeCellStorage();
    migrate(target.sql, USER_MIGRATIONS);
    expect(await applyImage(target, await imageOf(source.storage))).toMatchObject({ restored: true });
    for (const table of ['deck_trivia_counts', 'deck_trivia_tail']) expect(target.rows(table)).toEqual(source.storage.rows(table));
  });
});
