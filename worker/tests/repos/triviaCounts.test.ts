// The kept mastery figures against the count over the cards they replaced,
// after every way a queue row or its question arrives, changes, moves or goes.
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

function agree(c: Cell, step: string): void {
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
    ['append', () => { const q = newQuestion(); c.repos.trivia.appendCard(q, c.repos.questions.get(q)!.deck_id); }],
    ['import entry', () => c.repos.trivia.importEntry(newQuestion(), n, pick([{}, { lastAnsweredAt: 't', lastAnsweredCorrectly: 0 }, { lastAnsweredAt: 't', lastAnsweredCorrectly: 1 }, { lastAnsweredAt: 't' }, { lastAnsweredCorrectly: 1 }]))],
    ['answer', () => c.repos.trivia.markAnswered(pick(queued()), pick([true, false]))],
    ['regrade', () => c.repos.trivia.setLastCorrectness(pick(queued()), pick([true, false]))],
    ['move', () => c.repos.questions.moveToDeck([pick(queued()), pick(queued())], pick(decks()).id)],
    ['delete question', () => void c.repos.questions.delete(pick(queued()))],
    ['delete queue row', () => void c.storage.sql.exec('DELETE FROM trivia_queue WHERE question_id = ?', pick(queued()))],
    ['delete deck', () => void (decks().length > 1 && c.repos.decks.delete(pick(decks()).name))],
  ];
  const weighted = steps.flatMap((s) => (['append', 'import entry', 'answer'].includes(s[0]) ? [s, s, s] : [s]));
  for (let i = 0; i < 250; i++) {
    const [name, run] = pick(weighted);
    if (name !== 'deck' && name !== 'append' && name !== 'import entry' && queued().length === 0) continue;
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
      for (const id of (source.storage.rows('trivia_queue') as { question_id: number }[]).map((r) => r.question_id)) source.repos.trivia.markAnswered(id, false);
      copy();
      agree(target, 'copied again');
      target.repos.export.wipe();
      expect(target.storage.rows('deck_trivia_counts')).toEqual([]);
    });
  }

  it('are backfilled the same on a cell that already holds a studied queue', () => {
    const c = drive(11);
    const db = new Db(c.storage.sql);
    for (const name of ['insert', 'delete', 'answer', 'question_delete', 'move']) db.script(`DROP TRIGGER trg_trivia_counts_${name}`);
    db.script('DROP TABLE deck_trivia_counts');
    USER_MIGRATIONS.find((m) => m.version === 7)!.apply(db);
    agree(c, 'backfilled');
  });

  it('arrive as they were in a cell image', async () => {
    const source = drive(9);
    const target = new FakeCellStorage();
    migrate(target.sql, USER_MIGRATIONS);
    expect(await applyImage(target, await imageOf(source.storage))).toMatchObject({ restored: true });
    expect(target.rows('deck_trivia_counts')).toEqual(source.storage.rows('deck_trivia_counts'));
  });
});
