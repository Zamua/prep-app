// scripts/smoke.sh against a local stand-in for a deploy that is still rolling out.
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SCRIPT = fileURLToPath(new URL('../../scripts/smoke.sh', import.meta.url).href);
const OLD = 'a'.repeat(40);
const NEW = 'b'.repeat(40);

/** Serves the old build for the first `stale` landing requests. */
async function smoke(stale: number, waitSeconds: number, opts: { served?: boolean; expect?: boolean; staleApi?: number } = {}): Promise<{ code: number; stderr: string; landings: number }> {
  let landings = 0;
  let apiCalls = 0;
  const server = createServer((req, res) => {
    const path = new URL(req.url!, 'http://x').pathname;
    if (path === '/healthz') return res.end('ok');
    if (path === '/manifest.json') return res.end(JSON.stringify({ short_name: 'prep', start_url: '/' }));
    if (path === '/api/v1/decks' && opts.served) {
      const stale = ++apiCalls <= (opts.staleApi ?? 0);
      return res.writeHead(stale ? 401 : 503).end(JSON.stringify({ detail: stale ? 'missing Authorization header' : 'paused' }));
    }
    if (path === '/openapi.json') return res.end(JSON.stringify({ openapi: '3.1.0', info: { title: 'prep' }, paths: { '/': {} } }));
    const build = ++landings > stale ? NEW : OLD;
    const marker = opts.served ? '<body data-parked>' : '';
    return res.end(`<!doctype html><title>prep</title><link href="/static/css/v${build}/index.css">${marker}`);
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    return await new Promise((done) =>
      execFile('sh', [SCRIPT, base, NEW], { env: { ...process.env, SMOKE_BUILD_WAIT_S: String(waitSeconds), SMOKE_PARKED: opts.expect ? '1' : '0' } }, (error, _stdout, stderr) =>
        done({ code: error ? Number(error.code) : 0, stderr, landings }),
      ),
    );
  } finally {
    server.close();
  }
}

describe('smoke.sh build check', () => {
  it('passes once a stale answer gives way to the expected build', async () => {
    expect(await smoke(1, 30)).toMatchObject({ code: 0, landings: 2 });
  }, 20_000);

  it('fails with the diagnostics when the build never arrives', async () => {
    const out = await smoke(Infinity, 2);
    expect(out.code).toBe(1);
    expect(out.stderr).toContain('smoke FAILED: landing-build');
    expect(out.stderr).toContain(`expected build ${NEW}, page carries ${OLD} after 2s`);
    expect(out.stderr).toContain('body, first 20 lines:');
    expect(out.landings).toBeGreaterThan(1);
  }, 20_000);
});

describe('smoke.sh parked check', () => {
  it('passes a parked deploy when asked for one', async () => {
    expect(await smoke(0, 2, { served: true, expect: true })).toMatchObject({ code: 0 });
  }, 20_000);

  it('waits out an API answer from the previous version', async () => {
    expect(await smoke(0, 20, { served: true, expect: true, staleApi: 1 })).toMatchObject({ code: 0 });
  }, 20_000);

  it.each([
    [true, false],
    [false, true],
  ])('fails when the deploy is parked=%s and parked=%s was expected', async (served, expected) => {
    const out = await smoke(0, 1, { served, expect: expected });
    expect(out.code).toBe(1);
    expect(out.stderr).toContain('smoke FAILED: landing-parked');
  }, 20_000);
});
