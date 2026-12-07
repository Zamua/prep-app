// The appended cards are rendered on their own, with none of the deck page's
// context. A name the partial lacks would render as a blank branch, so its
// markup is held to the same cards rendered as part of the page.
import { describe, expect, it } from 'vitest';
import { compose } from '../../runtime/compose.js';
import worker from '../../runtime/worker.js';
import { INTERNAL_TOKEN, ORIGIN, seed, SEED_USER, workerEnv } from '../api/harness.js';
import { FREE_TIER } from './setup.js';

const HEADERS = { 'tailscale-user-login': SEED_USER, 'tailscale-user-name': 'Seed', 'x-internal-token': INTERNAL_TOKEN };
const cardsIn = (html: string) => [...html.matchAll(/<li class="qcard[ "][\s\S]*?<\/footer>\s*<\/li>/g)].map((m) => m[0].replace(/--i: \d+/, '--i'));

describe('appended deck cards', () => {
  it('render as the same cards do on the page', async () => {
    const state = workerEnv(FREE_TIER);
    await seed(state.env, 'empty', SEED_USER);
    const repos = compose(state.env).userRepos(state.userStorage(SEED_USER), compose(state.env).clock);
    const deck = repos.decks.create('rivers');
    const ids = Array.from({ length: 60 }, (_, i) => repos.questions.add(deck, { type: 'mcq', prompt: `river ${i}`, answer: 'a', choices: ['a', 'b'] }));
    const get = async (path: string) => (await worker.fetch(new Request(`${ORIGIN}${path}`, { headers: HEADERS }), state.env)).text();

    const page = cardsIn(await get('/deck/rivers?show=60'));
    const appended = await get(`/deck/rivers/cards?before=${ids[10]}&shown=50`);

    expect(page).toHaveLength(60);
    expect(page[0]).toContain('qcard-action--improve');
    expect(cardsIn(appended)).toEqual(page.slice(50));
    expect(appended).not.toContain('<html');
  });
});
