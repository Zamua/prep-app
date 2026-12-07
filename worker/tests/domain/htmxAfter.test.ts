// The deck page's suspend forms: one htmx request, shown before it answers.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
// @ts-expect-error -- a browser module with no types
import { attachDeclarative } from '../../../static/js/modules/htmx-after.js';

const JS = join(__dirname, '../../../static/js');

function card(suspends: 'true' | 'false', suspended: boolean) {
  const listeners = new Map<string, (e: unknown) => void>();
  vi.stubGlobal('document', { addEventListener: (type: string, fn: (e: unknown) => void) => listeners.set(type, fn) });
  attachDeclarative();
  const classes = new Set(suspended ? ['is-suspended'] : []);
  const elt = {
    dataset: { suspends },
    closest: () => ({ classList: { toggle: (name: string, on: boolean) => (on ? classes.add(name) : classes.delete(name)) } }),
  };
  const fire = (type: string, successful?: boolean) => listeners.get(type)!({ detail: { elt, successful } });
  return { fire, suspended: () => classes.has('is-suspended') };
}

describe('a suspend form', () => {
  it.each([
    ['true', false],
    ['false', true],
  ] as const)('with data-suspends=%s flips on send and stays on success', (suspends, before) => {
    const c = card(suspends, before);
    c.fire('htmx:beforeRequest');
    expect(c.suspended()).toBe(!before);
    c.fire('htmx:afterRequest', true);
    expect(c.suspended()).toBe(!before);
  });

  it('flips back when the request fails', () => {
    const c = card('true', false);
    c.fire('htmx:beforeRequest');
    c.fire('htmx:afterRequest', false);
    expect(c.suspended()).toBe(false);
  });

  it('is posted by htmx alone', () => {
    const partial = readFileSync(join(__dirname, '../../templates/partials/deck_cards.html'), 'utf8');
    expect(partial.match(/data-suspends="/g)).toHaveLength(2);
    const submitters = readdirSync(JS, { recursive: true, encoding: 'utf8' })
      .filter((f) => f.endsWith('.js') && !f.startsWith('vendor'))
      .filter((f) => readFileSync(join(JS, f), 'utf8').includes('qcard-action-form'));
    expect(submitters).toEqual([]);
  });
});
