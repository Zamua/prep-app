// The status and headers of every page route that can refuse, download,
// redirect or answer an in-place caller, held to tests/golden/pages. A diff
// in the golden file is a change of behaviour at the edge.
import { zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { MAX_CSV_UPLOAD_BYTES, MAX_EXPORT_QUESTIONS } from '../app/decks/importLimits.js';
import { PKCE_COOKIE } from '../app/settings/openrouter.js';
import { harness, USER, type Harness } from './pages/setup.js';

const UNFUNDED = { PREP_FREE_INFERENCE_BASE_URL: '', PREP_FREE_INFERENCE_API_KEY: '', PREP_FREE_INFERENCE_MODEL: '' };
const HX = { headers: { 'hx-request': 'true' } };
const FROM_DECK = { headers: { referer: 'https://prep.example.test/deck/quiz?tab=1' } };
const BOUNDARY = 'pin-boundary';

interface Fixture {
  h: Harness;
  deck: number;
  trivia: number;
  card: number;
}

async function fixture(overrides: Record<string, string> = {}): Promise<Fixture> {
  const h = harness(overrides);
  await h.cell.seed('empty', USER, null);
  const repos = h.c.userRepos(h.state.fake, h.c.clock);
  const deck = repos.decks.create('plain');
  const trivia = repos.decks.createTrivia('quiz', { topic: 'rivers', intervalMinutes: 30, displayName: 'Quiz' });
  await h.post('/deck/plain/question/new', { type: 'short', prompt: 'p', answer: 'a' });
  const card = Number(h.state.fake.rows('questions').at(-1)!['id']);
  return { h, deck, trivia, card };
}

const broken = (h: Harness): void => {
  const fail = async (): Promise<never> => {
    throw new Error('job cell unreachable');
  };
  h.c.runner = () => ({ start: fail, signal: fail, terminate: fail, status: async () => null }) as unknown as ReturnType<typeof h.c.runner>;
};

function multipart(deck: string, file: Uint8Array | null): RequestInit {
  const enc = new TextEncoder();
  const parts: Uint8Array[] = [enc.encode(`--${BOUNDARY}\r\nContent-Disposition: form-data; name="name"\r\n\r\n${deck}\r\n`)];
  if (file) parts.push(enc.encode(`--${BOUNDARY}\r\nContent-Disposition: form-data; name="file"; filename="f.bin"\r\n\r\n`), file, enc.encode('\r\n'));
  parts.push(enc.encode(`--${BOUNDARY}--\r\n`));
  const body = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  parts.reduce((at, p) => (body.set(p, at), at + p.length), 0);
  return { method: 'POST', body, headers: { 'content-type': `multipart/form-data; boundary=${BOUNDARY}` } };
}

const lines: string[] = [];

async function pin(label: string, h: Harness, send: () => Promise<Response>): Promise<void> {
  const before = h.renderer.calls.length;
  const res = await send();
  const template = h.renderer.calls.length > before ? h.rendered()!.template : '-';
  const headers = [...res.headers]
    .map(([k, v]) => `${k}: ${v.replace(new RegExp(`(${PKCE_COOKIE}=)[^;]+`), '$1<bound>').replace(/(location: )?(https:\/\/openrouter\.ai\/auth)\?.*/, '$2?<query>')}`)
    .sort();
  lines.push([`${label} -> ${res.status} ${template}`, ...headers.map((l) => `    ${l}`)].join('\n'));
}

async function decks(): Promise<void> {
  const { h, card } = await fixture();
  const post = (label: string, path: string, body: Record<string, string> = {}, init: RequestInit = {}) => pin(label, h, () => h.post(path, body, init));
  const get = (label: string, path: string, init: RequestInit = {}) => pin(label, h, () => h.get(path, init));

  await post('new srs, no name', '/decks/new/srs', { name: '' });
  await post('new srs, long description', '/decks/new/srs', { name: 'n', context_prompt: 'x'.repeat(100_000) });
  await post('new trivia, no topic', '/decks/new/trivia', { name: 'n' });
  await post('split, nothing picked', '/deck/plain/split', { new_name: 'other' });
  await post('question new, empty', '/deck/plain/question/new', { type: 'short' });
  await post('question edit, empty', `/question/${card}/edit`, { type: 'short' });
  await get('question missing', '/question/999/edit');
  await post('topic on an srs deck', '/deck/plain/topic', { context_prompt: 't' });
  await post('topic empty', '/deck/quiz/topic', { context_prompt: '' });
  await post('topic saved', '/deck/quiz/topic', { context_prompt: 't' });
  await post('topic saved in place', '/deck/quiz/topic', { context_prompt: 't' }, HX);
  await post('pin', '/deck/plain/pin', { pinned: 'on' });
  await post('pin in place', '/deck/plain/pin', { pinned: 'on' }, HX);
  await post('suspend', `/question/${card}/suspend`);
  await post('suspend in place', `/question/${card}/suspend`, {}, HX);
  await post('unsuspend in place', `/question/${card}/unsuspend`, {}, HX);
  await get('export csv', '/deck/plain/export.csv');
  await get('export prepdeck', '/deck/plain/export.prepdeck');
  await get('export apkg', '/deck/plain/export.apkg');
  await post('notif interval bad', '/trivia/decks/999/interval', { minutes: 'x' });
  await post('notif interval no deck', '/trivia/decks/999/interval', { minutes: '30' });
  const quiz = h.c.userRepos(h.state.fake, h.c.clock).decks.findId('quiz')!;
  await post('notif interval', `/trivia/decks/${quiz}/interval`, { minutes: '30' });
  await post('notif interval, back', `/trivia/decks/${quiz}/interval`, { minutes: '30' }, FROM_DECK);
  await post('notif interval in place', `/trivia/decks/${quiz}/interval`, { minutes: '30' }, HX);
  await post('mute bad', `/trivia/decks/${quiz}/mute`, { preset: 'never' });

  const repos = h.c.userRepos(h.state.fake, h.c.clock);
  const plain = repos.decks.findId('plain')!;
  for (let i = 0; i < MAX_EXPORT_QUESTIONS; i++) repos.questions.add(plain, { type: 'short', prompt: `p${i}`, answer: 'a' });
  await get('prepdeck export too large', '/deck/plain/export.prepdeck');
  await get('apkg export too large', '/deck/plain/export.apkg');
}

async function imports(): Promise<void> {
  const { h } = await fixture();
  const send = (label: string, path: string, init: RequestInit) => pin(label, h, () => h.get(path, init));
  const junk = new TextEncoder().encode('not a zip');
  for (const kind of ['csv', 'prepdeck', 'anki']) {
    const path = `/decks/import-${kind}`;
    await send(`${kind} import, bad deck name`, path, multipart('!!', junk));
    await send(`${kind} import, no file`, path, multipart('fresh', null));
    await send(`${kind} import, junk`, path, multipart(`fresh-${kind}`, junk));
  }
  await send('csv import, body over the cap', '/decks/import-csv', { method: 'POST', body: 'x', headers: { 'content-length': String(MAX_CSV_UPLOAD_BYTES + 1) } });
  const bomb = zipSync({ 'collection.anki21': new Uint8Array(48 * 1024 * 1024) }, { level: 9 });
  await send('anki import, inflates too large', '/decks/import-anki', multipart('bomb', bomb));
}

async function jobs(): Promise<void> {
  const unfunded = await fixture(UNFUNDED);
  const refuse = (label: string, path: string, body: Record<string, string>) => pin(label, unfunded.h, () => unfunded.h.post(path, body));
  await refuse('plan unfunded', '/decks/new/srs', { name: 'n', action: 'plan', context_prompt: 'c' });
  await refuse('improve unfunded', `/question/${unfunded.card}/improve`, { prompt: 'p' });
  await refuse('transform unfunded', '/deck/plain/transform', { prompt: 'p' });
  await refuse('reorganize unfunded', '/reorganize', { prompt: 'p' });
  await refuse('trivia generate unfunded', `/trivia/decks/${unfunded.trivia}/generate`, {});

  const { h, deck, trivia, card } = await fixture();
  broken(h);
  const post = (label: string, path: string, body: Record<string, string> = {}) => pin(label, h, () => h.post(path, body));
  await post('plan start fails', '/decks/new/srs', { name: 'n', action: 'plan', context_prompt: 'c' });
  await post('new trivia start fails', '/decks/new/trivia', { name: 'n', topic: 't' });
  await post('improve empty', `/question/${card}/improve`);
  await post('improve start fails', `/question/${card}/improve`, { prompt: 'p' });
  await post('transform empty', '/deck/plain/transform');
  await post('transform start fails', '/deck/plain/transform', { prompt: 'p' });
  await post('reorganize start fails', '/reorganize', { prompt: 'p' });
  await post('trivia generate no deck', '/trivia/decks/999/generate');
  await post('trivia generate start fails', `/trivia/decks/${trivia}/generate`);
  await post('transform signal fails', `/transform/transform-deck-${deck}-ab12/apply`);
  await pin('transform bad id', h, () => h.get('/transform/nonsense'));
  await pin('transform gone', h, () => h.get(`/transform/transform-deck-${deck}-ab12`));
}

async function settings(): Promise<void> {
  const { h } = await fixture();
  const post = (label: string, path: string, body: Record<string, string> = {}, init: RequestInit = {}) => pin(label, h, () => h.post(path, body, init));
  const byok = (verb: string) => `/settings/agent/byok/anthropic-api/${verb}`;
  await post('agent connect, retired', '/settings/agent/connect');
  await post('byok unknown provider', '/settings/agent/byok/acme/connect', { api_key: 'x' });
  await post('byok empty', byok('connect'), { api_key: '' });
  await post('byok wrong prefix', byok('connect'), { api_key: 'sk-nope' });
  await post('byok use without a key', byok('use'));
  await post('byok stored', byok('connect'), { api_key: `sk-ant-api03-${'p'.repeat(20)}` });
  await post('api token delete', '/settings/api/tokens/1/delete');
  await post('api token delete in place', '/settings/api/tokens/1/delete', {}, HX);

  const callback = (label: string, target: Harness, query: string, bound: string | null) =>
    pin(label, target, () => target.get(`/settings/agent/openrouter/callback${query}`, bound === null ? {} : { headers: { cookie: `${PKCE_COOKIE}=${bound}` } }));
  const mine = `verifier.${encodeURIComponent(USER)}`;
  await pin('openrouter start', h, () => h.get('/settings/agent/openrouter/start'));
  await callback('openrouter no code', h, '', mine);
  await callback('openrouter expired', h, '?code=c', null);
  await callback('openrouter other account', h, '?code=c', 'verifier.someone%40else');
  h.c.openRouter.exchange = async () => {
    throw new Error('nope');
  };
  await callback('openrouter exchange fails', h, '?code=c', mine);
  h.c.openRouter.exchange = async () => 'sk-or-v1-minted';
  await callback('openrouter connected', h, '?code=c', mine);

  const bare = (await fixture({ PREP_KEY_ENCRYPTION_SECRET: '' })).h;
  await pin('byok no master key', bare, () => bare.post(byok('connect'), { api_key: `sk-ant-api03-${'p'.repeat(20)}` }));
  await callback('openrouter no master key', bare, '?code=c', mine);

  await pin('account, no flow', h, () => h.get('/settings/account'));
  h.c.accountDeleter = { deleteUpstream: async () => undefined };
  await post('account delete mismatch', '/settings/account/delete', { confirm: 'no' });
  await post('account delete', '/settings/account/delete', { confirm: USER });
  h.c.accountDeleter = {
    deleteUpstream: async () => {
      throw new Error('upstream');
    },
  };
  await post('account delete fails upstream', '/settings/account/delete', { confirm: USER });
}

describe('what page routes answer', () => {
  it('keeps its status, template and headers', async () => {
    await decks();
    await imports();
    await jobs();
    await settings();
    await expect(lines.join('\n') + '\n').toMatchFileSnapshot('./golden/pages/outcomes.txt');
  }, 30_000);
});
