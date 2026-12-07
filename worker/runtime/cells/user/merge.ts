// What a user cell does as one side of an account merge.
import type { CellSnapshot } from '../../../app/entities.js';
import type { CarriedPreferences, UserRepos } from '../../../app/ports.js';
import { carryPreferences, TARGET_COLUMNS, type Row } from '../../../domain/merge.js';

export function mergeView(repos: UserRepos): CellSnapshot {
  return repos.export.project(TARGET_COLUMNS);
}

export function importRows(repos: UserRepos, snapshot: CellSnapshot): Record<string, number> {
  return repos.export.importRows(snapshot, { idempotentBy: 'id', conflict: 'ignore' });
}

/** The COPY-IF-NULL carry, decided by the domain against this cell's own
 * row: a column the target already chose is never overwritten, so a repeat
 * moves nothing and counts nothing. */
export function carryInto(repos: UserRepos, carried: CarriedPreferences): Record<string, number> {
  const target = repos.prefs.get();
  if (!target) return {};
  const { row, counts } = carryPreferences(carried as unknown as Row, target as unknown as Row);
  if (counts['users.desired_retention']) repos.prefs.setDesiredRetention(row['desired_retention'] as number | null);
  if (counts['users.editor_input_mode']) repos.prefs.setEditorInputMode(String(row['editor_input_mode']));
  return counts;
}
