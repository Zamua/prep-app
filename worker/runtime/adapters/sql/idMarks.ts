// How many ids two tables handed out across a piece of work, reading nothing
// for work that writes neither. The counters only grow, so a mark taken just
// before the first write to either is the mark from before the work.
import { readCacheOf } from './readCache.js';
import type { CellStorage } from '../../storage.js';

const TABLES = ['reviews', 'decks'] as const;

export type IdCounts = Record<(typeof TABLES)[number], number>;

function marks(storage: CellStorage): IdCounts {
  const out: IdCounts = { reviews: 0, decks: 0 };
  const rows = storage.sql.exec<{ name: keyof IdCounts; seq: number }>("SELECT name, seq FROM sqlite_sequence WHERE name IN ('reviews', 'decks')");
  for (const r of rows.toArray()) out[r.name] = Number(r.seq);
  return out;
}

/** Starts counting; the returned call stops and answers the ids handed out. */
export function countIds(storage: CellStorage): () => IdCounts {
  let before: IdCounts | null = null;
  const cache = readCacheOf(storage);
  const unwatch = cache?.beforeWrite(TABLES, () => (before = marks(storage)));
  if (!cache) before = marks(storage);
  return () => {
    unwatch?.();
    if (before === null) return { reviews: 0, decks: 0 };
    const after = marks(storage);
    return { reviews: after.reviews - before.reviews, decks: after.decks - before.decks };
  };
}
