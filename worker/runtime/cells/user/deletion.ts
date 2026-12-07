// An account's deletion, in its two steps.
import type { UserRepos } from '../../../app/ports.js';
import type { TombstoneReason } from '../../../app/entities.js';
import type { CellStorage } from '../../storage.js';

/** Step one: the size, `deleteAll`, then the tombstone alone. Retry-safe. */
export async function destroy(storage: CellStorage, repos: UserRepos, reason: TombstoneReason, at: string): Promise<void> {
  if (repos.tombstone.get()) return;
  const formerBytes = repos.tombstone.databaseSize();
  await storage.deleteAll();
  repos.tombstone.write(reason, at, formerBytes);
}

/** Step two, its own RPC: zero-fill to the former size so the next snapshot holds no row bodies. */
export function scrub(repos: UserRepos, at: string): void {
  repos.tombstone.scrub(at);
}
