// What a write accepts: a type in its canonical spelling, no new choice card
// without choices, and from a model no type outside the list.
import { describe, expect, it, vi } from 'vitest';
import { csvToDeck } from '../app/api/deckIo.js';
import { dispatch } from '../app/api/mcp.js';
import { ankiNotesToDeck } from '../app/decks/anki.js';
import { planInsert, toNewQuestion } from '../app/jobs/plan.js';
import { computeStep, mergeModification } from '../app/jobs/transform.js';
import { SqlJsApkg } from '../runtime/adapters/apkg.js';
import { cell, type Cell } from './repos/setup.js';

const stored = (c: Cell) => c.storage.rows('questions').map((r) => [r['type'], r['prompt']]);

const addCard = async (c: Cell, args: Record<string, unknown>): Promise<string> =>
  JSON.stringify(
    await dispatch(
      c.repos,
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'prep_add_card', arguments: { deck: 'd', prompt: 'p', answer: 'a', ...args } } },
      { apkg: new SqlJsApkg(), subject: 's@example.com', now: '2026-03-14T15:00:00Z' },
    ),
  );

const step = (text: string, input: Record<string, unknown>) => ({ site: 'job', input, itemInput: {}, outputs: {}, agent: { complete: async () => text } }) as never;

const insert = (c: Cell, card: Record<string, unknown>, prior: unknown[]) =>
  ({ site: 'owner', jobId: 'j', stepKey: `j-insert-${prior.length}`, input: { deckName: 'd' }, itemInput: card, outputs: { insert: [...prior] }, repos: c.repos }) as never;

const queued = (c: Cell) => c.storage.rows('trivia_queue').map((r) => r['queue_position']);

describe('card writes', () => {
  it('a card added to a trivia deck over MCP joins the rotation', async () => {
    const c = cell();
    const deck = c.repos.decks.createTrivia('d', { topic: 't', intervalMinutes: 30 });
    await addCard(c, { type: 'short' });
    await addCard(c, { type: 'short', prompt: 'second' });
    expect(queued(c)).toHaveLength(2);
    expect(c.repos.trivia.pickNextForDeck(deck)).not.toBeNull();
  });

  it('an Anki note imported into a trivia deck joins the rotation', () => {
    const c = cell();
    c.repos.decks.createTrivia('d', { topic: 't', intervalMinutes: 30 });
    ankiNotesToDeck(c.repos, 'd', [{ id: 1, flds: 'Front\x1fBack' } as never]);
    expect(queued(c)).toHaveLength(1);
  });

  it('a card added to an SRS deck takes no queue row', async () => {
    const c = cell();
    c.repos.decks.create('d');
    await addCard(c, { type: 'short' });
    expect(stored(c)).toHaveLength(1);
    expect(queued(c)).toEqual([]);
  });

  it.each(['mcq', 'multi'])('MCP refuses a %s card with no choices', async (type) => {
    const c = cell();
    c.repos.decks.create('d');
    expect(await addCard(c, { type })).toContain(`${type} cards need choices`);
    expect(await addCard(c, { type, choices: [] })).toContain(`${type} cards need choices`);
    expect(stored(c)).toEqual([]);
  });

  it('CSV reports the row and imports the rest', () => {
    const c = cell();
    const out = csvToDeck(c.repos, 'd', 'type,prompt,answer,choices\nMCQ,one,a,\nMCQ,two,a,a\n');
    expect(out.errors).toEqual(['row 2: mcq needs choices']);
    expect(stored(c)).toEqual([['mcq', 'two']]);
  });

  it('a generated card is stored under the canonical type', () => {
    expect(toNewQuestion({ type: ' Code ', prompt: 'p', answer: 'a', rubric: '' })).toMatchObject({ type: 'code', language: 'go' });
    expect(toNewQuestion({ type: 'essay', prompt: 'p', answer: 'a', rubric: '' }).type).toBe('essay');
  });

  it('a modification canonicalizes the type it names and keeps a stored one', () => {
    const existing = { type: 'Legacy', prompt: 'p', answer: 'a' } as never;
    expect(mergeModification(existing, { question_id: 1, type: 'MCQ', prompt: '', answer: '', rubric: '' }).type).toBe('mcq');
    expect(mergeModification(existing, { question_id: 1, type: '', prompt: '', answer: '', rubric: '' }).type).toBe('Legacy');
  });

  it.each([
    ['Multiple Choice', 'mcq'],
    ['multi-select', 'multi'],
    ['short_answer', 'short'],
    ['Coding', 'code'],
  ])('a generated %s card is stored as %s', async (spelled, type) => {
    const c = cell();
    await planInsert(insert(c, { type: spelled, prompt: 'p', answer: 'a', choices: ['a'] }, []));
    expect(stored(c)).toEqual([[type, 'p']]);
  });

  it('the plan insert drops what it cannot store, counts it and goes on', async () => {
    const c = cell();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const outputs: unknown[] = [];
    for (const card of [{ type: 'essay' }, { type: 'mcq' }, { type: 'short' }]) {
      const out = await planInsert(insert(c, { ...card, prompt: card.type, answer: 'a' }, outputs));
      outputs.push(out.value);
      if (card.type === 'short') expect(out.progress).toEqual({ result: { status: 'completed', added_ids: [out.value], dropped: 2 } });
    }
    expect(stored(c)).toEqual([['short', 'short']]);
    expect(warn).toHaveBeenCalledTimes(2);
    warn.mockRestore();
  });

  it('a transform leaves unstorable additions out of the preview and counts them', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const answer = JSON.stringify({
      dropped: 9,
      additions: [
        { type: 'mcq', prompt: 'bare', answer: 'a' },
        { type: 'essay', prompt: 'odd', answer: 'a' },
        { type: 'Short Answer', prompt: 'kept', answer: 'a' },
      ],
    });
    const out = await computeStep(step(answer, { scope: 'deck', targetId: 1, prompt: 'x', cards: [], decks: [] }));
    expect(out.value).toMatchObject({ dropped: 2, additions: [{ type: 'short', prompt: 'kept' }] });
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });
});
