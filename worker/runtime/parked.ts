// The paused app: one static page for browsers, a 503 for everything that
// reads JSON. Nothing here reaches a cell except Clerk's webhook, so that an
// account deleted upstream is still wiped.
import { isPatSurface } from '../domain/pat.js';
import { appBase } from './appBase.js';
import { serveStatic } from './assets.js';
import { wantsJson } from './cells/router.js';
import type { Composition } from './compose.js';
import type { Env } from './env.js';
import { anonymousContext, htmlResponse } from './errors.js';
import { clerkWebhook } from './webhooks.js';

const DETAIL = 'prep is paused. Your data is kept.';
const HEADERS = { 'cache-control': 'no-store' };

export async function serveParked(request: Request, url: URL, env: Env, c: Composition): Promise<Response> {
  const path = url.pathname;
  const asset = await serveStatic(request, env, c.buildToken);
  if (asset) return asset;
  if (path === '/webhooks/clerk' && request.method === 'POST') return clerkWebhook(request, c);
  const machine =
    isPatSurface(path) || path.startsWith('/api/') || request.headers.has('authorization') || request.headers.has('hx-request') || wantsJson(request);
  if (machine) return Response.json({ detail: DETAIL }, { status: 503, headers: { ...HEADERS, 'retry-after': '86400' } });
  // A 200 for a page load, so a deploy check can read it. A write is refused:
  // a client must not take the page as its change having landed.
  const status = request.method === 'GET' || request.method === 'HEAD' ? 200 : 503;
  return htmlResponse(c.renderer.render('parked.html', anonymousContext(c.buildToken, appBase(request))), status, HEADERS);
}
