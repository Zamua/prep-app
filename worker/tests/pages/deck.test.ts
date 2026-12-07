import { describe, expect, it } from 'vitest';
import { RETENTION_PRESETS } from '../../app/settings/srs.js';
import { seeded, type Harness } from './setup.js';

describe('GET /deck/{name}', () => {
  it('lists an SRS deck newest first, the suspended card marked, with the retention presets', async () => {
    const h = await seeded('reader');
    expect((await h.get('/deck/world-capitals')).status).toBe(200);
    expect(h.rendered()?.template).toBe('deck.html');
    const ctx = h.rendered()!.context;
    expect(ctx).toMatchObject({
      deck_name: 'world-capitals',
      deck_type: 'srs',
      due_count: 3,
      deck_retention: null,
      retention_presets: RETENTION_PRESETS,
      trivia_stats: null,
      deck_meta: { display_name: 'World Capitals', pinned: false, notifications_enabled: true },
    });
    const questions = ctx['questions'] as { id: number; suspended: boolean }[];
    expect(questions.map((q) => q.id)).toEqual([6, 5, 4, 3, 2, 1]);
    expect(questions.filter((q) => q.suspended).map((q) => q.id)).toEqual([6]);
  });

  it('shows a trivia deck its mastery and no retention presets', async () => {
    const h = await seeded('reader');
    expect((await h.get('/deck/world-history')).status).toBe(200);
    const ctx = h.rendered()!.context;
    expect(ctx).toMatchObject({
      deck_type: 'trivia',
      due_count: 0,
      retention_presets: null,
      trivia_stats: { mastered: 1, total: 3, unanswered: 2, wrong: 0 },
      deck_meta: { display_name: 'World History Trivia', interval_minutes: 1440 },
    });
    expect((ctx['questions'] as { id: number }[]).map((q) => q.id)).toEqual([12, 11, 10]);
  });

  it('renders a deck with no cards', async () => {
    const h = await seeded('reader');
    expect((await h.get('/deck/scratch')).status).toBe(200);
    expect(h.rendered()?.context).toMatchObject({ deck_type: 'srs', due_count: 0, questions: [] });
  });

  it('materializes an unknown deck rather than 404ing, as get-or-create does', async () => {
    const h = await seeded('reader');
    expect((await h.get('/deck/brand-new')).status).toBe(200);
    expect(h.rendered()?.context['deck_name']).toBe('brand-new');
    expect((await h.get('/')).status).toBe(200);
    expect(Object.keys(h.rendered()?.context['deck_display'] as object)).toContain('brand-new');
  });
});

describe('the card list, a page at a time', () => {
  const reposOf = (h: Harness) => h.c.userRepos(h.state.fake, h.c.clock);
  const big = async () => {
    const h = await seeded('reader');
    const repos = reposOf(h);
    const deck = repos.decks.create('rivers');
    const ids = Array.from({ length: 120 }, (_, i) => repos.questions.add(deck, { type: 'short', prompt: `river ${i}`, answer: 'a' }));
    return { h, newest: [...ids].reverse() };
  };
  const view = (h: Awaited<ReturnType<typeof big>>['h']) => {
    const { questions, ...rest } = h.rendered()!.context as { questions: { id: number }[]; shown: number; total_cards: number; more: { before: number; next: number } | null };
    return { ...rest, ids: questions.map((q) => q.id) };
  };

  it('opens on the newest 50 and counts the whole deck', async () => {
    const { h, newest } = await big();
    await h.get('/deck/rivers');
    expect(view(h)).toMatchObject({ ids: newest.slice(0, 50), shown: 50, total_cards: 120, more: { before: newest[49], next: 50 } });
  });

  it('appends the following cards, and stops offering at the end', async () => {
    const { h, newest } = await big();
    await h.get(`/deck/rivers/cards?before=${newest[49]}&shown=50`);
    expect(h.rendered()?.template).toBe('partials/deck_cards.html');
    expect(view(h)).toMatchObject({ ids: newest.slice(50, 100), shown: 100, more: { before: newest[99], next: 20 } });
    await h.get(`/deck/rivers/cards?before=${newest[99]}&shown=100`);
    expect(view(h)).toMatchObject({ ids: newest.slice(100), shown: 120, more: null });
  });

  it('holds more cards on one page for the link used without scripts', async () => {
    const { h, newest } = await big();
    await h.get('/deck/rivers?show=100');
    expect(view(h)).toMatchObject({ ids: newest.slice(0, 100), shown: 100, more: { next: 20 } });
    await h.get('/deck/rivers?show=nonsense');
    expect(view(h).shown).toBe(50);
  });

  it('refuses a missing or malformed cursor and an unknown deck, creating none', async () => {
    const { h } = await big();
    expect((await h.get('/deck/rivers/cards')).status).toBe(400);
    expect((await h.get('/deck/rivers/cards?before=-1')).status).toBe(400);
    expect((await h.get('/deck/nowhere/cards?before=5')).status).toBe(404);
    expect(reposOf(h).decks.listNames().map((d) => d.name)).not.toContain('nowhere');
  });
});

describe('POST /deck/{name}/pin', () => {
  it('redirects back and flips the flag the deck page then shows', async () => {
    const h = await seeded('reader');
    const res = await h.post('/deck/world-capitals/pin', { pinned: 'on' });
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe('/deck/world-capitals');
    await h.get('/deck/world-capitals');
    expect(h.rendered()?.context['deck_meta']).toMatchObject({ pinned: true });
  });

  it('follows a same-origin Referer and ignores a cross-site one', async () => {
    const h = await seeded('reader');
    const same = await h.post('/deck/world-capitals/pin', { pinned: 'on' }, { headers: { referer: 'https://prep.example.test/?tab=decks' } });
    expect(same.headers.get('location')).toBe('/?tab=decks');
    const cross = await h.post('/deck/world-capitals/pin', { pinned: '' }, { headers: { referer: 'https://evil.example/steal' } });
    expect(cross.headers.get('location')).toBe('/deck/world-capitals');
  });

  it('swaps the pin fragment for an htmx caller instead of redirecting', async () => {
    const h = await seeded('reader');
    const res = await h.post('/deck/world-capitals/pin', { pinned: 'on' }, { headers: { 'hx-request': 'true' } });
    expect(res.status).toBe(200);
    expect(h.rendered()?.template).toBe('partials/pin_form.html');
    expect(h.rendered()?.context).toMatchObject({ deck_name: 'world-capitals', pinned: true });
  });
});

describe('the deck mutations', () => {
  it('renames the label and leaves the slug alone', async () => {
    const h = await seeded('reader');
    expect((await h.post('/deck/world-capitals/rename', { new_name: 'Capitals!' })).headers.get('location')).toBe('/deck/world-capitals');
    await h.get('/deck/world-capitals');
    expect((h.rendered()?.context['deck_meta'] as { display_name: string }).display_name).toBe('Capitals!');
  });

  it('refuses a delete whose confirmation matches neither label', async () => {
    const h = await seeded('reader');
    const res = await h.post('/deck/world-capitals/delete', { confirm: 'nope' });
    expect(res.status).toBe(400);
    expect(h.rendered()?.template).toBe('error.html');
    expect(String(h.rendered()?.context['blurb'])).toContain("deck name didn't match");
    expect((await h.get('/deck/world-capitals')).status).toBe(200);
  });

  it('accepts either the display name or the slug and sends the user home', async () => {
    const h = await seeded('reader');
    expect((await h.post('/deck/world-capitals/delete', { confirm: 'World Capitals' })).headers.get('location')).toBe('/');
    const h2 = await seeded('reader');
    expect((await h2.post('/deck/world-capitals/delete', { confirm: 'world-capitals' })).headers.get('location')).toBe('/');
  });

  it('takes a topic only on a trivia deck, and answers 204 to htmx', async () => {
    const h = await seeded('reader');
    expect((await h.post('/deck/world-capitals/topic', { context_prompt: 'x' })).status).toBe(400);
    expect((await h.post('/deck/world-history/topic', { context_prompt: '' })).status).toBe(400);
    const ok = await h.post('/deck/world-history/topic', { context_prompt: 'Ancient history' }, { headers: { 'hx-request': 'true' } });
    expect(ok.status).toBe(204);
    await h.get('/deck/world-history');
    expect((h.rendered()?.context['deck_meta'] as { context_prompt: string }).context_prompt).toBe('Ancient history');
  });

  it('takes retention only on an SRS deck, and only inside the FSRS bounds', async () => {
    const h = await seeded('reader');
    expect((await h.post('/deck/world-history/retention', { retention: '0.9' })).status).toBe(400);
    expect((await h.post('/deck/world-capitals/retention', { retention: '0.5' })).status).toBe(400);
    expect((await h.post('/deck/world-capitals/retention', { retention: 'wat' })).status).toBe(400);
    expect((await h.post('/deck/world-capitals/retention', { retention: '0.95' })).headers.get('location')).toBe('/deck/world-capitals');
    await h.get('/deck/world-capitals');
    expect(h.rendered()?.context['deck_retention']).toBe(0.95);
    await h.post('/deck/world-capitals/retention', { retention: 'default' });
    await h.get('/deck/world-capitals');
    expect(h.rendered()?.context['deck_retention']).toBeNull();
  });

  it('pausing notifications abandons the deck sessions that were running', async () => {
    const h = await seeded('reader');
    const begun = await h.post('/study/world-capitals/begin');
    const sid = begun.headers.get('location')!.replace('/session/', '');
    expect((await h.post('/deck/world-capitals/notifications', { enabled: '' })).status).toBe(303);
    expect((await h.get(`/session/${sid}`)).headers.get('location')).toBe('/deck/world-capitals');
  });

  it('404s a deck that is not there for every route but the view', async () => {
    const h = await seeded('empty');
    for (const path of ['/deck/ghost/split', '/deck/ghost/export', '/deck/ghost/edit-with-ai', '/deck/ghost/question/new']) {
      expect((await h.get(path)).status, path).toBe(404);
    }
  });
});

describe('GET/POST /deck/{name}/split', () => {
  it('moves the selected cards into a new deck', async () => {
    const h = await seeded('reader');
    expect((await h.get('/deck/world-capitals/split')).status).toBe(200);
    expect(h.rendered()?.context['form']).toEqual({ new_name: '', new_topic: '', selected_ids: [] });
    const res = await h.post('/deck/world-capitals/split', { new_name: 'africa', question_ids: ['2', '6'] });
    expect(res.headers.get('location')).toBe('/deck/africa');
    await h.get('/deck/africa');
    expect((h.rendered()?.context['questions'] as { id: number }[]).map((q) => q.id).sort()).toEqual([2, 6]);
  });

  it('re-renders the form with the refusal and keeps the typed input', async () => {
    const h = await seeded('reader');
    const res = await h.post('/deck/world-capitals/split', { new_name: 'africa' });
    expect(res.status).toBe(400);
    expect(h.rendered()?.template).toBe('deck_split.html');
    expect(h.rendered()?.context['error']).toBe('select at least one card to move');
    expect(h.rendered()?.context['form']).toEqual({ new_name: 'africa', new_topic: '', selected_ids: [] });
  });

  it('refuses a name that is taken', async () => {
    const h = await seeded('reader');
    const res = await h.post('/deck/world-capitals/split', { new_name: 'scratch', question_ids: ['2'] });
    expect(res.status).toBe(400);
    expect(h.rendered()?.context['error']).toBe('a deck named "scratch" already exists');
  });
});

describe('the deck side pages', () => {
  it('renders the AI edit page and keeps the legacy path as a redirect', async () => {
    const h = await seeded('reader');
    expect((await h.get('/deck/world-capitals/edit-with-ai')).status).toBe(200);
    expect(h.rendered()?.context).toMatchObject({ deck_name: 'world-capitals', deck_type: 'srs', error: null });
    const legacy = await h.get('/deck/world-capitals/edit-with-claude');
    expect(legacy.status).toBe(303);
    expect(legacy.headers.get('location')).toBe('/deck/world-capitals/edit-with-ai');
  });

  it('renders the export hub', async () => {
    const h = await seeded('reader');
    expect((await h.get('/deck/world-history/export')).status).toBe(200);
    expect(h.rendered()?.template).toBe('deck_export.html');
    expect(h.rendered()?.context).toMatchObject({ deck_name: 'world-history', deck_type: 'trivia' });
  });
});
