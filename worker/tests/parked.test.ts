// A parked deploy answers without a cell, and the same Worker without the var
// serves the app again.
import { describe, expect, it } from 'vitest';
import { signSvix } from '../runtime/adapters/svix.js';
import { NoIdentityProvider } from '../runtime/adapters/fakeIdentity.js';
import { UserCell } from '../runtime/cells/UserCell.js';
import { composeWith } from '../runtime/compose.js';
import type { Env } from '../runtime/env.js';
import worker from '../runtime/worker.js';
import { FakeDirectory, FakeUserCells } from './fakes/cells.js';
import { IDENTIFIED, cellNamespace, fakeEnv, req } from './helpers.js';

const BUILD = 'ce11d0000000';

/** Any cell lookup is a failure, so a 200 or a 503 proves none happened. */
const noCells = new Proxy({} as DurableObjectNamespace, {
  get: () => () => {
    throw new Error('a parked request reached a cell');
  },
});

const parkedEnv = (over: Partial<Env> = {}): Env =>
  fakeEnv({ PREP_PARKED: '1', USER: noCells, DIRECTORY: noCells, INSTANT_LIMITER: noCells, JOB: noCells, ...over });

const BROWSER = { accept: 'text/html,*/*', cookie: 'prep_anon=whatever', ...IDENTIFIED };

describe('a parked deploy', () => {
  it.each(['/', '/deck/capitals', '/study/capitals', '/privacy', '/offline', '/sw.js', '/manifest.json', '/_test/reset'])(
    'serves the parked page for %s',
    async (path) => {
      const res = await worker.fetch(req(path, { headers: BROWSER }), parkedEnv());
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toContain('text/html');
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(res.headers.get('set-cookie')).toBeNull();
      expect(res.headers.get('content-security-policy')).toContain("script-src 'self'");
      const html = await res.text();
      expect(html).toContain('data-parked');
      expect(html).toContain('prep is paused.');
      expect(html).toContain('Your data is kept');
      expect(html).toContain(`/static/css/v${BUILD}/index.css`);
    },
  );

  it.each<[string, RequestInit]>([
    ['/api/v1/decks', { headers: { authorization: 'Bearer prep_pat_x.y' } }],
    ['/api/v1', {}],
    ['/mcp', { method: 'POST', body: '{}' }],
    ['/api/offline/sync', { method: 'POST', body: '{}', headers: IDENTIFIED }],
    ['/api/instant/generate', { method: 'POST', body: '{}' }],
    ['/api/workflow-badge', { headers: { 'hx-request': 'true' } }],
    ['/', { headers: { accept: 'application/json' } }],
  ])('answers %s with a JSON 503', async (path, init) => {
    const res = await worker.fetch(req(path, init), parkedEnv());
    expect(res.status).toBe(503);
    expect(res.headers.get('retry-after')).toBe('86400');
    expect(((await res.json()) as { detail: string }).detail).toContain('paused');
  });

  it('refuses a form post, so a write never reads as saved', async () => {
    const res = await worker.fetch(req('/decks/new', { method: 'POST', body: 'name=x', headers: BROWSER }), parkedEnv());
    expect(res.status).toBe(503);
  });

  it('keeps liveness and static files', async () => {
    expect(await (await worker.fetch(req('/healthz'), parkedEnv())).text()).toBe('ok');
    expect(await (await worker.fetch(req(`/static/css/v${BUILD}/index.css`), parkedEnv())).text()).toBe('asset');
  });

  it('still wipes an account deleted upstream', async () => {
    const secret = 'whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw';
    const env: Env = fakeEnv({ PREP_PARKED: '1', CLERK_WEBHOOK_SECRET: secret, USER: cellNamespace((state, e) => new UserCell(state, e), () => env) });
    const directory = new FakeDirectory();
    const cells = new FakeUserCells(env);
    composeWith(env, { identity: new NoIdentityProvider(), directory, userCells: cells });
    const send = async (type: string) => {
      const body = JSON.stringify({ type, data: { id: 'user_2clerk', first_name: 'Ada' } });
      const ts = String(Math.floor(Date.parse('2026-03-14T15:00:00Z') / 1000));
      const signature = await signSvix(secret, 'msg_1', ts, body);
      const headers = { 'svix-id': 'msg_1', 'svix-timestamp': ts, 'svix-signature': signature };
      return worker.fetch(req('/webhooks/clerk', { method: 'POST', headers, body }), env);
    };
    expect((await send('user.created')).status).toBe(200);
    expect((await send('user.deleted')).status).toBe(200);
    expect((await cells.cell('user_2clerk').precheck()).tombstoned).toBe('deleted');
  });
});

describe('without the var', () => {
  it.each([undefined, '0'])('serves the app (PREP_PARKED=%s)', async (value) => {
    const res = await worker.fetch(req('/privacy'), fakeEnv(value === undefined ? {} : { PREP_PARKED: value }));
    expect(res.status).toBe(200);
    expect(await res.text()).not.toContain('data-parked');
  });
});
