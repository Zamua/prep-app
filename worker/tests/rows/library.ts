// A large library: twenty decks, one of them holding a thousand cards with ten
// reviews each, which is what the dashboard and the deck page are read against.
// Rows are written through the repositories' import paths, so building it costs
// no study sessions, and the cards then count their reviews the way a cell
// upgraded with history does.
import type { Clock } from '../../app/ports.js';
import { USER_MIGRATIONS } from '../../runtime/adapters/sql/migrate.js';
import { Db } from '../../runtime/adapters/sql/storage.js';
import { compose } from '../../runtime/compose.js';
import { mintToken, seed, SEED_USER, type WorkerEnv } from '../api/harness.js';
import { NOW, type Account } from './account.js';

export const BIG_DECK = 'distributed-systems';
export const BIG_CARDS = 1000;
export const SRS_DECKS = 19;
const SMALL_CARDS = 100;
export const TRIVIA_CARDS = 200;
/** Every card the library holds, trivia included. */
export const LIBRARY_CARDS = BIG_CARDS + (SRS_DECKS - 1) * SMALL_CARDS + 2 * TRIVIA_CARDS;
/** One card in twenty is due now. */
const DUE_EVERY = 20;
/** SRS cards due, and one trivia deck's worth of cards, which count as due until answered. */
export const LIBRARY_DUE = (BIG_CARDS + (SRS_DECKS - 1) * SMALL_CARDS) / DUE_EVERY + TRIVIA_CARDS;
const DAY = 86_400_000;

const iso = (ms: number) => new Date(ms).toISOString().replace('.000Z', '+00:00');

/** `reviewsPerCard` is the history: the cards and what is due stay the same.
 * `triviaCards` is the size of the trivia deck, three quarters of it answered. */
export async function buildLibrary(state: WorkerEnv, reviewsPerCard = 10, triviaCards = TRIVIA_CARDS): Promise<Account> {
  const { env } = state;
  await seed(env, 'empty', SEED_USER);
  const storage = state.userStorage(SEED_USER);
  const now = Date.parse(NOW);
  const clock: Clock = { now: () => new Date(now - 400 * DAY) };
  const repos = compose(env).userRepos(storage, clock);
  const deckIds = new Map<string, number>();
    for (let d = 0; d < SRS_DECKS; d++) {
      const name = d === 0 ? BIG_DECK : `databases-${d}`;
      const id = repos.decks.create(name);
      deckIds.set(name, id);
      for (let i = 0; i < (d === 0 ? BIG_CARDS : SMALL_CARDS); i++) {
        const qid = repos.questions.add(id, { type: 'mcq', prompt: `${name} question ${i}`, answer: 'a', choices: ['a', 'b'] });
        for (let r = 0; r < reviewsPerCard; r++) repos.reviews.importReview(qid, iso(now - (300 - r) * DAY), r % 5 === 1 ? 'wrong' : 'right', 'a');
        const due = i % DUE_EVERY === 0 ? now - DAY : now + (1 + (i % 90)) * DAY;
        repos.cards.restoreCardState(qid, { next_due: iso(due), step: 3, last_review: iso(now - 50 * DAY), stability: 40, difficulty: 4 });
      }
    }
    const trivia = repos.decks.createTrivia('trivia-mix', { topic: 'general knowledge', intervalMinutes: 60 });
    deckIds.set('trivia-mix', trivia);
    for (let i = 0; i < triviaCards; i++) {
      const qid = repos.questions.add(trivia, { type: 'short', prompt: `trivia ${i}`, answer: `a-${i}` });
      repos.trivia.importEntry(qid, i, { lastAnsweredAt: i % 4 === 0 ? null : iso(now - DAY), lastAnsweredCorrectly: i % 4 === 0 ? null : i % 3 === 0 ? 0 : 1 });
  }
    // A second trivia deck whose positions interleave with the first's, so a
    // deck's last position cannot be found by walking the positions of all.
    const quiet = repos.decks.createTrivia('trivia-quiet', { topic: 'rivers', intervalMinutes: 60 });
    deckIds.set('trivia-quiet', quiet);
    for (let i = 0; i < triviaCards; i++) {
      const qid = repos.questions.add(quiet, { type: 'short', prompt: `river ${i}`, answer: `r-${i}` });
      repos.trivia.importEntry(qid, i, { lastAnsweredAt: iso(now - DAY), lastAnsweredCorrectly: 1 });
    }
  for (const m of USER_MIGRATIONS.filter((m) => m.version === 6 || m.version === 8)) m.apply(new Db(storage.sql));
  const token = await mintToken(storage, SEED_USER, 'mcp');
  return { env, storage, token, answers: new Map(), deckIds };
}
