// Who gets past the door of every harness and migration route, as the entry
// worker answers it.
import { describe, expect, it } from 'vitest';
import type { Env } from '../runtime/env.js';
import worker from '../runtime/worker.js';
import { INTERNAL_TOKEN, ORIGIN, workerEnv } from './api/harness.js';

const TOKEN_GATED_TEST = [
  'POST /_test/seed',
  'GET /_test/dump?cell=directory',
  'POST /_test/job/start',
  'POST /_test/job/signal',
  'POST /_test/job/abandon',
  'GET /_test/job/x',
];
const OPEN_TEST = ['GET /_test/raise?status=429', 'GET /_test/reauth', 'GET /_test/sign-out'];
const MIGRATION = ['POST /_migrate/import', 'POST /_migrate/seal', 'GET /_migrate/status?user=x', 'GET /_migrate/dump?user=x&table=decks'];

async function statuses(env: Env, routes: readonly string[], headers: Record<string, string> = {}): Promise<string[]> {
  const out: string[] = [];
  for (const route of routes) {
    const [method, path] = route.split(' ') as [string, string];
    const res = await worker.fetch(new Request(`${ORIGIN}${path}`, { method, headers }), env);
    out.push(`${route} ${res.status}`);
  }
  return out;
}

const all = (routes: readonly string[], status: number): string[] => routes.map((r) => `${r} ${status}`);
const TOKEN = { 'x-internal-token': INTERNAL_TOKEN };

describe('in test mode', () => {
  it.each<Record<string, string>>([{}, { 'x-internal-token': 'wrong' }, { 'x-internal-token': '' }])('refuses %o with 401', async (headers) => {
    const gated = [...TOKEN_GATED_TEST, ...MIGRATION];
    expect(await statuses(workerEnv().env, gated, headers)).toEqual(all(gated, 401));
  });

  it('opens nothing token-gated when no token is configured', async () => {
    const gated = [...TOKEN_GATED_TEST, ...MIGRATION];
    expect(await statuses(workerEnv({ PREP_INTERNAL_TOKEN: undefined }).env, gated, { 'x-internal-token': '' })).toEqual(all(gated, 503));
  });

  it('renders the three shells to anyone', async () => {
    expect(await statuses(workerEnv().env, OPEN_TEST)).toEqual([`${OPEN_TEST[0]} 429`, `${OPEN_TEST[1]} 200`, `${OPEN_TEST[2]} 200`]);
  });
});

describe('outside test mode', () => {
  const plain = () => workerEnv({ PREP_TEST_MODE: undefined, PREP_FAKE_NOW: undefined }).env;

  it('has no harness, token or not', async () => {
    const routes = [...OPEN_TEST, ...TOKEN_GATED_TEST];
    expect(await statuses(plain(), routes, TOKEN)).toEqual(all(routes, 404));
  });

  it('keeps the migration routes behind the token', async () => {
    expect(await statuses(plain(), MIGRATION)).toEqual(all(MIGRATION, 401));
    expect(await statuses(plain(), ['GET /_migrate/status?user=x'], TOKEN)).toEqual(['GET /_migrate/status?user=x 200']);
  });

  it('identifies nobody from the harness headers, which test mode does', async () => {
    const headers = { ...TOKEN, 'tailscale-user-login': 'seed@example.com' };
    expect(await statuses(plain(), ['GET /api/v1/decks'], headers)).toEqual(['GET /api/v1/decks 401']);
    expect(await statuses(plain(), ['GET /notify'], headers)).toEqual(await statuses(plain(), ['GET /notify']));
    expect(await statuses(workerEnv().env, ['GET /notify'], headers)).toEqual(['GET /notify 200']);
  });
});
