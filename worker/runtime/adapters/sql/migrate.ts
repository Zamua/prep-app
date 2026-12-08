// Versioned, idempotent migrations for each cell class. Every step is
// re-runnable (IF NOT EXISTS, column checks) and the version is written
// last, so a step that fails mid-way replays on the next activation.
import { AUTOINCREMENT_TABLES, DECK_COUNTS, DIRECTORY_SCHEMA, JOB_SCHEMA, LIMITER_SCHEMA, READ_INDEXES, TRIVIA_COUNTS, USER_SCHEMA } from './schema.js';
import { ID_BLOCK } from '../../../domain/ids.js';
import { Db, writeStatement, type Sql, type SqlValue } from './storage.js';

export interface Migration {
  version: number;
  apply(db: Db): void;
}

export const USER_MIGRATIONS: readonly Migration[] = [
  { version: 1, apply: (db) => db.script(USER_SCHEMA) },
  { version: 2, apply: addJobProgress },
  { version: 3, apply: addStepResults },
  { version: 4, apply: addLearningSteps },
  { version: 5, apply: (db) => db.script(READ_INDEXES) },
  { version: 6, apply: addReadSummaries },
  { version: 7, apply: addTriviaCounts },
  { version: 9, apply: dropTriviaTail },
  { version: 10, apply: queueUnqueuedTrivia },
];

/** The read model `WorkflowRunner.status` answers from, on cells created
 * before the runner existed. */
function addJobProgress(db: Db): void {
  db.script(
    `CREATE TABLE IF NOT EXISTS job_progress (
  workflow_id TEXT PRIMARY KEY,
  payload     TEXT NOT NULL,
  transition  INTEGER NOT NULL,
  updated_at  TEXT NOT NULL
)`,
  );
}

/** What a redelivered write step answers from, for the steps whose ops are
 * not each individually keyed. */
function addStepResults(db: Db): void {
  db.script(
    `CREATE TABLE IF NOT EXISTS steps_idempotency (
  idempotency_key TEXT PRIMARY KEY,
  result          TEXT NOT NULL,
  created_at      TEXT NOT NULL
)`,
  );
}

function addLearningSteps(db: Db): void {
  const has = db.first("SELECT name FROM pragma_table_info('cards') WHERE name = 'learning_steps'");
  if (!has) db.script('ALTER TABLE cards ADD COLUMN learning_steps INTEGER NOT NULL DEFAULT 0');
}

/**
 * The counters the dashboard and deck page read instead of every question and
 * review. A card's counters cover its reviews up to `counted_through`; readers
 * add whatever lies past it, so a review written without them is still counted.
 */
function addReadSummaries(db: Db): void {
  for (const column of ['review_count', 'right_count', 'counted_through']) {
    const has = db.first("SELECT name FROM pragma_table_info('cards') WHERE name = ?", column);
    if (!has) db.script(`ALTER TABLE cards ADD COLUMN ${column} INTEGER NOT NULL DEFAULT 0`);
  }
  db.run(
    `UPDATE cards SET review_count = a.n, right_count = a.rights, counted_through = a.last
       FROM (SELECT question_id, COUNT(*) AS n, SUM(result = 'right') AS rights, MAX(id) AS last FROM reviews GROUP BY question_id) AS a
      WHERE cards.question_id = a.question_id AND cards.counted_through = 0`,
  );
  db.script(DECK_COUNTS);
  db.run(
    `INSERT INTO deck_card_counts (deck_id, cards) SELECT deck_id, COUNT(*) FROM questions WHERE true GROUP BY deck_id
       ON CONFLICT(deck_id) DO UPDATE SET cards = excluded.cards`,
  );
}

/** Every figure is overwritten, so a replay counts nothing twice. */
function addTriviaCounts(db: Db): void {
  db.script(TRIVIA_COUNTS);
  db.run(
    `INSERT INTO deck_trivia_counts (deck_id, total, unanswered, wrong, mastered)
       SELECT q.deck_id, COUNT(*), SUM(tq.last_answered_at IS NULL), SUM(tq.last_answered_correctly IS 0), SUM(tq.last_answered_correctly IS 1)
         FROM trivia_queue tq JOIN questions q ON q.id = tq.question_id WHERE true GROUP BY q.deck_id
       ON CONFLICT(deck_id) DO UPDATE SET total = excluded.total, unanswered = excluded.unanswered, wrong = excluded.wrong, mastered = excluded.mastered`,
  );
}

/** Version 8 kept each deck's queue end in a derived table. */
function dropTriviaTail(db: Db): void {
  for (const trigger of ['insert', 'position', 'delete', 'question_delete', 'move']) db.script(`DROP TRIGGER IF EXISTS trg_trivia_tail_${trigger}`);
  db.script('DROP TABLE IF EXISTS deck_trivia_tail');
}

/** A trivia deck picks only from the queue, so a card without a row is never
 * asked. Each takes an unanswered row at the end, in id order. */
function queueUnqueuedTrivia(db: Db): void {
  db.run(
    `INSERT INTO trivia_queue (question_id, queue_position)
       SELECT q.id, (SELECT COALESCE(MAX(queue_position), 0) FROM trivia_queue) + ROW_NUMBER() OVER (ORDER BY q.id)
         FROM decks d JOIN questions q ON q.deck_id = d.id
        WHERE d.deck_type = 'trivia' AND NOT EXISTS (SELECT 1 FROM trivia_queue tq WHERE tq.question_id = q.id)`,
  );
}

export const JOB_MIGRATIONS: readonly Migration[] = [{ version: 1, apply: (db) => db.script(JOB_SCHEMA) }];
export const DIRECTORY_MIGRATIONS: readonly Migration[] = [
  { version: 1, apply: (db) => db.script(DIRECTORY_SCHEMA) },
  { version: 2, apply: addMergeAttempts },
  { version: 3, apply: addReapClaims },
];

/** The merge's give-up counter, on markers written before it existed. */
function addMergeAttempts(db: Db): void {
  const has = db.first("SELECT name FROM pragma_table_info('merge_markers') WHERE name = 'attempts'");
  if (!has) db.script('ALTER TABLE merge_markers ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0');
}

/** The reaper's hold on the account it is deleting, which `beginMerge` honours. */
function addReapClaims(db: Db): void {
  db.script(
    `CREATE TABLE IF NOT EXISTS reap_claims (
  id         TEXT PRIMARY KEY,
  claimed_at TEXT NOT NULL
)`,
  );
}
export const LIMITER_MIGRATIONS: readonly Migration[] = [{ version: 1, apply: (db) => db.script(LIMITER_SCHEMA) }];

/** 0 when the version table does not exist yet (a fresh or wiped cell).
 * Read on every activation, so it asks the table, not the schema. */
export function currentVersion(db: Db): number {
  let row: { version: number } | null;
  try {
    row = db.first<{ version: number }>('SELECT version FROM schema_version LIMIT 1');
  } catch (e) {
    if (e instanceof Error && /no such table: schema_version/.test(e.message)) return 0;
    throw e;
  }
  return row ? Number(row.version) : 0;
}

/** Applies every migration above the stored version; returns the version now stored. */
export function migrate(sql: Sql, migrations: readonly Migration[]): number {
  const db = new Db(sql);
  try {
    db.script('PRAGMA foreign_keys = ON');
  } catch {
    // A runtime that owns the pragma refuses it; foreign keys are then its default.
  }
  let version = currentVersion(db);
  for (const m of migrations) {
    if (m.version <= version) continue;
    m.apply(db);
    if (db.run('UPDATE schema_version SET version = ?', m.version) === 0) {
      db.run('INSERT INTO schema_version (version) VALUES (?)', m.version);
    }
    version = m.version;
  }
  return version;
}

export { ID_BLOCK };

/**
 * Seeds every autoincrement counter to the start of the cell's id block so
 * ids are unique across cells. Block 0 (idx 0) is the seed's and the
 * migration importer's; a counter already past its block start is left.
 */
export function seedSequences(sql: Sql, idx: number): void {
  const db = new Db(sql);
  const base = idx * ID_BLOCK;
  for (const table of AUTOINCREMENT_TABLES) {
    const row = db.first<{ seq: number }>('SELECT seq FROM sqlite_sequence WHERE name = ?', table);
    if (row === null) {
      db.run('INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)', table, base);
    } else if (Number(row.seq) < base) {
      db.run('UPDATE sqlite_sequence SET seq = ? WHERE name = ?', base, table);
    }
  }
}

/**
 * Rows into a global cell's table, keyed by the primary key they carry, so a
 * replay writes nothing and the second pass carries what changed: a merge
 * that was `started` at the first snapshot and `completed` at the second has
 * to arrive as the second one. Column names are checked against the
 * catalogue first: an identifier cannot be bound.
 */
export function importGlobalRows(sql: Sql, table: string, rows: readonly Record<string, unknown>[]): number {
  const db = new Db(sql);
  const columns = db.columns(table);
  if (columns.size === 0) throw new RangeError(`no such table: ${table}`);
  const primaryKey = db.primaryKey(table);
  const statements = new Map<string, string>();
  let written = 0;
  for (const row of rows) {
    const keys = Object.keys(row).filter((k) => columns.has(k));
    if (keys.length === 0) continue;
    const cacheKey = keys.join(',');
    let statement = statements.get(cacheKey);
    if (statement === undefined) {
      statement = writeStatement(table, keys, primaryKey, 'update');
      statements.set(cacheKey, statement);
    }
    written += db.run(statement, ...keys.map((k) => row[k] as SqlValue));
  }
  return written;
}

export function countRows(sql: Sql, table: string): number {
  const db = new Db(sql);
  if (db.columns(table).size === 0) throw new RangeError(`no such table: ${table}`);
  return Number(db.first<{ n: number }>(`SELECT COUNT(*) AS n FROM "${table}"`)?.n ?? 0);
}

/** Drops every counter so ids restart at 1: the seed pins block 0. */
export function resetSequences(sql: Sql): void {
  new Db(sql).run('DELETE FROM sqlite_sequence');
}
