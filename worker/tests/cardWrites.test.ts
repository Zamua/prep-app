// What a write accepts: the type in its canonical spelling, and no new choice
// card without choices.
import { describe, expect, it } from 'vitest';
import { csvToDeck } from '../app/api/deckIo.js';
import { dispatch } from '../app/api/mcp.js';
import { expandStep, toNewQuestion } from '../app/jobs/plan.js';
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

describe('card writes', () => {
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

  it('a plan expansion with no choices fails, so the job skips it', async () => {
    const answer = JSON.stringify({ type: 'MCQ', prompt: 'p', answer: 'a' });
    await expect(expandStep(step(answer, { deckName: 'd' }))).rejects.toThrow('card has no choices');
  });

  it('a transform preview omits an addition with no choices', async () => {
    const answer = JSON.stringify({ additions: [{ type: 'mcq', prompt: 'bare', answer: 'a' }, { type: 'short', prompt: 'kept', answer: 'a' }] });
    const out = await computeStep(step(answer, { scope: 'deck', targetId: 1, prompt: 'x', cards: [], decks: [] }));
    expect((out.value as { additions: { prompt: string }[] }).additions.map((a) => a.prompt)).toEqual(['kept']);
  });
});
