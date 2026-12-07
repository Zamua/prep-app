// A person sees an id's place in their block, never the block.
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ID_BLOCK, shownNumber } from '../domain/ids.js';

const templates = new URL('../templates', import.meta.url).pathname;

describe('shown numbers', () => {
  it('counts from the start of the block, which for block 0 is the id', () => {
    expect([shownNumber(15 * ID_BLOCK + 1), shownNumber('64424509505'), shownNumber(7), shownNumber('new')]).toEqual([1, 65, 7, 'new']);
  });

  it('the client numbers a card the same way', async () => {
    const dom = (await import(new URL('../../static/js/study/dom.js', import.meta.url).href)) as { shownNumber(id: number): number };
    for (const id of [1, ID_BLOCK + 3, 15 * ID_BLOCK + 1]) expect(dom.shownNumber(id)).toBe(shownNumber(id));
  });

  it('no template prints an id after № as it is', () => {
    const files = readdirSync(templates, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.html'));
    const raw = files.flatMap((f) => (readFileSync(join(templates, f), 'utf8').match(/№ (\{\{[^}]*\}\}|' ~ [^)]*)/g) ?? []).filter((m) => !m.includes('shown_number')).map((m) => `${f}: ${m}`));
    expect(raw).toEqual([]);
  });
});
