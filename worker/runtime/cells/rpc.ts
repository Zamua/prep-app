// The cell RPCs only the runtime speaks: migration, moves between runtimes
// and the test harness. The app never calls them, so they are not ports; the
// cell classes implement them and the routes reach the cells through them.
import type { CellImage, ImageRestore } from '../../domain/cellImage.js';
import type { DumpPage } from '../storage.js';

/** The verifier's paged read. */
export interface DumpPageRpc {
  dumpPage(table: string, after: number | null, limit: number, columns: readonly string[] | null): Promise<DumpPage>;
}

/** A global cell's side of the migration: a straight row move. */
export interface GlobalMigrationRpc {
  importMigrationRows(table: string, rows: readonly Record<string, unknown>[]): Promise<number>;
  migrationCounts(tables: readonly string[]): Promise<Record<string, number>>;
}

export interface MigrationRun {
  snapshot: string;
  openedAt: string;
}

/** The fleet-wide run and seal, which the directory holds. */
export interface MigrationSealRpc {
  sealMigration(): Promise<void>;
  migrationSealed(): Promise<boolean>;
  beginMigrationRun(snapshot: string): Promise<MigrationRun>;
  migrationRun(): Promise<MigrationRun | null>;
}

/** A whole cell, for a move to another runtime. */
export interface ImageRpc {
  image(): Promise<CellImage>;
  restoreImage(input: unknown): Promise<ImageRestore>;
}

/** The seed's reset of a cell that keeps no profile. */
export interface WipeRpc {
  wipe(): Promise<void>;
}

/** The directory's own rows, which only the test dump reads. */
export interface DirectoryDumpRpc {
  dumpTables(): Promise<Record<string, Record<string, unknown>[]>>;
}
