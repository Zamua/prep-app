// The counts kept for the dashboard and deck page, across the copies a cell's
// rows make: an import under either conflict rule, and a wipe.
import { describe, expect, it } from 'vitest';
import { cell, type Cell } from './setup.js';

const attempts = (c: Cell, deck: number) => c.repos.questions.listInDeck(deck).map((q) => [q.attempts, q.rights]);
const totals = (c: Cell) => c.repos.decks.listSummaries().map((d) => [d.name, d.total]);

function studied() {
  const c = cell();
  const deck = c.repos.decks.create('capitals');
  const qid = c.repos.questions.add(deck, { type: 'short', prompt: 'p', answer: 'a' });
  c.repos.reviews.record(qid, 'right', 'a');
  c.repos.reviews.record(qid, 'wrong', 'b');
  return { c, deck, qid };
}

describe('the kept counts', () => {
  for (const conflict of ['ignore', 'update'] as const) {
    it(`count once when a cell is copied under '${conflict}', twice over`, () => {
      const { c, deck, qid } = studied();
      const target = cell();
      const copy = () => target.repos.export.importRows(c.repos.export.dump(), { idempotentBy: 'id', conflict });
      copy();
      copy();
      expect(totals(target)).toEqual([['capitals', 1]]);
      expect(attempts(target, deck)).toEqual([[2, 1]]);

      // A second pass after more study on the source, then study on the copy.
      c.repos.reviews.record(qid, 'right', 'a');
      copy();
      expect(attempts(target, deck)).toEqual([[3, 2]]);
      target.repos.reviews.record(qid, 'right', 'a');
      expect(attempts(target, deck)).toEqual([[4, 3]]);
    });
  }

  it('follow a move, a delete and a wipe', () => {
    const { c, deck, qid } = studied();
    const other = c.repos.decks.create('rivers');
    c.repos.questions.moveToDeck([qid], other);
    expect(totals(c)).toEqual([['capitals', 0], ['rivers', 1]]);
    expect(attempts(c, other)).toEqual([[2, 1]]);
    c.repos.questions.delete(qid);
    expect(totals(c)).toEqual([['capitals', 0], ['rivers', 0]]);
    c.repos.questions.add(deck, { type: 'short', prompt: 'q', answer: 'a' });
    c.repos.export.wipe();
    expect(c.storage.rows('deck_card_counts')).toEqual([]);
  });
});
