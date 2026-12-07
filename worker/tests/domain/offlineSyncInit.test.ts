// A page rendered with no account must not ask the server for anything:
// each request would be refused.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const MODULE = new URL('../../../static/js/offline/sync.js', import.meta.url).href;

/** An IndexedDB holding nothing but the device record. */
function emptyDeviceDb() {
  const request = (result: unknown) => {
    const r = { result, onsuccess: null as null | (() => void) };
    queueMicrotask(() => r.onsuccess?.());
    return r;
  };
  const store = {
    get: (key: string) => request(key === 'device' ? { device_id: 'd1' } : undefined),
    getAll: () => request([]),
  };
  return { open: () => request({ transaction: () => ({ objectStore: () => store }) }) };
}

const fetched = vi.fn(async (_url: string) => ({ status: 401 }));
let sync: { init(page: { hasAccount: boolean }): Promise<void> };

beforeAll(async () => {
  vi.stubGlobal('indexedDB', emptyDeviceDb());
  vi.stubGlobal('fetch', fetched);
  vi.stubGlobal('document', { querySelector: () => null });
  sync = (await import(MODULE)) as typeof sync;
});
afterAll(() => vi.unstubAllGlobals());

describe('offline sync on page load', () => {
  it('asks the server for nothing without an account', async () => {
    await sync.init({ hasAccount: false });
    expect(fetched).not.toHaveBeenCalled();
  });

  it('fetches the snapshot with one', async () => {
    await sync.init({ hasAccount: true });
    expect(fetched).toHaveBeenCalledTimes(1);
    expect(fetched.mock.calls[0]![0]).toMatch(/\/api\/offline\/snapshot$/);
  });
});
