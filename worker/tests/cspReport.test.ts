// The report sink: both wire formats become one reduced log line, nothing
// else is kept, and it answers before composition.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { violationLine } from '../domain/cspReport.js';
import { MAX_REPORT_BYTES } from '../runtime/cspReport.js';
import worker from '../runtime/worker.js';
import { fakeEnv, req } from './helpers.js';

const legacy = JSON.stringify({
  'csp-report': {
    'document-uri': 'https://prep.example.test/deck/private-name?q=1',
    'effective-directive': 'script-src-elem',
    'blocked-uri': 'inline',
    'source-file': 'https://prep.example.test/static/js/vabc1234/app.js',
    'line-number': 7,
  },
});

const modern = JSON.stringify([
  {
    type: 'csp-violation',
    body: {
      documentURL: 'https://prep.example.test/',
      effectiveDirective: 'connect-src',
      blockedURL: 'https://other.example/path?token=secret',
    },
  },
  { type: 'deprecation', body: {} },
]);

const post = (body: string, type: string) => req('/csp-report', { method: 'POST', headers: { 'content-type': type }, body });

afterEach(() => vi.restoreAllMocks());

describe('violation line', () => {
  it('keeps no full URL and no deck name', () => {
    expect(violationLine(legacy)?.reports).toEqual([
      { directive: 'script-src-elem', blocked: 'inline', page: '/deck', source: '/static/js/vabc1234/app.js', line: 7 },
    ]);
    expect(violationLine(modern)).toEqual({
      event: 'csp-violation',
      count: 1,
      reports: [{ directive: 'connect-src', blocked: 'https://other.example', page: '/', source: '', line: 0 }],
    });
  });

  it('is null for anything that is not a report', () => {
    for (const text of ['', 'nope', '{}', '[]', 'null', '[null]']) expect(violationLine(text), text).toBeNull();
  });
});

describe('POST /csp-report', () => {
  it.each([
    [legacy, 'application/csp-report'],
    [modern, 'application/reports+json; charset=utf-8'],
  ])('answers 204 and logs one line', async (body, type) => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const res = await worker.fetch(post(body, type), fakeEnv());
    expect(res.status).toBe(204);
    expect(log).toHaveBeenCalledTimes(1);
    expect(String(log.mock.calls[0]![0])).toContain('"event":"csp-violation"');
  });

  it('answers on a worker that cannot compose', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const env = fakeEnv({ PREP_ENV: 'prod', PREP_TEST_MODE: '0', CLERK_ISSUER: 'https://half.example' });
    expect((await worker.fetch(post(legacy, 'application/csp-report'), env)).status).toBe(204);
  });

  it('drops an oversize body', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const body = JSON.stringify({ 'csp-report': { 'blocked-uri': 'x'.repeat(MAX_REPORT_BYTES) } });
    expect((await worker.fetch(post(body, 'application/csp-report'), fakeEnv())).status).toBe(204);
    expect(log).not.toHaveBeenCalled();
  });

  it('refuses another method or content type', async () => {
    expect((await worker.fetch(req('/csp-report'), fakeEnv())).status).toBe(405);
    expect((await worker.fetch(post(legacy, 'application/json'), fakeEnv())).status).toBe(415);
  });
});
