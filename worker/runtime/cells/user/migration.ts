// A user cell's side of the migration: one chunk in, the resume point out.
import type { MigrationStatus, MigrationWrite } from '../../../app/entities.js';
import type { UserRepos } from '../../../app/ports.js';
import { isRefusal } from '../../../domain/jobs/refusal.js';
import { ChunkRejected } from '../../../domain/migrate.js';

/**
 * One migration chunk under one transaction, so a run killed mid-user
 * leaves whole chunks and never half a row. The id block is raised before
 * the insert: a migrated row keeps its source id, far below the block, and
 * seeding first is what stops a row minted later from taking the same one.
 *
 * A row already here is overwritten when it differs, which is what makes
 * the second pass a delta rather than a no-op, and the count returned is
 * rows inserted or changed.
 */
export function importChunk(host: { repos: UserRepos; seedIdBlock(idx: number): void }, write: MigrationWrite): Record<string, number> {
  const { repos } = host;
  const tomb = repos.tombstone.get();
  if (tomb) throw new ChunkRejected(`this account was ${tomb.reason}`);
  try {
    return repos.tx.sync(() => {
      host.seedIdBlock(write.idx);
      if (write.profile) {
        repos.export.importProfile(write.profile);
        repos.prefs.setIdBase(write.idx);
      }
      if (!write.table || write.rows.length === 0) return {};
      return repos.export.importRows({ profile: null, tables: { [write.table]: [...write.rows] } }, { idempotentBy: 'id', conflict: 'update' });
    });
  } catch (e) {
    // A refusal is the runtime declining and retries; anything else is the
    // rows themselves, usually a child sent before its parent.
    if (isRefusal(e)) throw e;
    throw new ChunkRejected(e instanceof Error ? e.message : String(e));
  }
}

export function migrationStatus(repos: UserRepos): MigrationStatus {
  if (repos.tombstone.get()) return { profile: false, idx: 0, tables: {} };
  const { profile, tables } = repos.export.counts();
  return { profile, idx: profile ? repos.prefs.getIdBase() : 0, tables };
}
