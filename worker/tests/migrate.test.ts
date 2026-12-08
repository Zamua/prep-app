import { describe, expect, it } from 'vitest';
import { currentVersion, DIRECTORY_MIGRATIONS, ID_BLOCK, migrate, resetSequences, seedSequences, USER_MIGRATIONS, type Migration } from '../runtime/adapters/sql/migrate.js';
import { AUTOINCREMENT_TABLES } from '../runtime/adapters/sql/schema.js';
import { Db } from '../runtime/adapters/sql/storage.js';
import { FakeCellStorage } from './fakes/sqlStorage.js';

describe('migrate', () => {
  it('takes a fresh cell from version 0 to the latest and is a no-op the second time', () => {
    const storage = new FakeCellStorage();
    const db = new Db(storage.sql);
    expect(currentVersion(db)).toBe(0);
    expect(migrate(storage.sql, USER_MIGRATIONS)).toBe(USER_MIGRATIONS.at(-1)!.version);
    const before = db.all("SELECT name, sql FROM sqlite_master ORDER BY name");
    expect(migrate(storage.sql, USER_MIGRATIONS)).toBe(USER_MIGRATIONS.at(-1)!.version);
    expect(db.all("SELECT name, sql FROM sqlite_master ORDER BY name")).toEqual(before);
    expect(db.all('SELECT version FROM schema_version')).toEqual([{ version: USER_MIGRATIONS.at(-1)!.version }]);
  });

  it('applies only the steps above the stored version, each once', () => {
    const storage = new FakeCellStorage();
    const applied: number[] = [];
    const steps: Migration[] = [
      { version: 1, apply: (db) => { applied.push(1); db.script('CREATE TABLE IF NOT EXISTS a (x); CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL)'); } },
      { version: 2, apply: (db) => { applied.push(2); db.script('CREATE TABLE IF NOT EXISTS b (y)'); } },
    ];
    migrate(storage.sql, steps.slice(0, 1));
    migrate(storage.sql, steps);
    migrate(storage.sql, steps);
    expect(applied).toEqual([1, 2]);
  });

  it('re-migrates a wiped cell on its next activation', async () => {
    const storage = new FakeCellStorage();
    migrate(storage.sql, USER_MIGRATIONS);
    await storage.deleteAll();
    expect(currentVersion(new Db(storage.sql))).toBe(0);
    expect(migrate(storage.sql, USER_MIGRATIONS)).toBe(USER_MIGRATIONS.at(-1)!.version);
    expect(new Db(storage.sql).tables()).toContain('decks');
  });

  it('turns foreign keys on', () => {
    const storage = new FakeCellStorage();
    migrate(storage.sql, USER_MIGRATIONS);
    expect(() => new Db(storage.sql).run("INSERT INTO questions (deck_id, type, prompt, answer, created_at) VALUES (999, 'short', 'p', 'a', 't')")).toThrow(/FOREIGN KEY/);
  });
});

describe('the id block', () => {
  it('seeds every autoincrement counter to idx * 2^32 and never lowers one', () => {
    const storage = new FakeCellStorage();
    migrate(storage.sql, USER_MIGRATIONS);
    const db = new Db(storage.sql);
    seedSequences(storage.sql, 3);
    const deck = db.insert("INSERT INTO decks (name, created_at) VALUES ('d', 't')");
    expect(deck).toBe(3 * ID_BLOCK + 1);
    for (const t of AUTOINCREMENT_TABLES) {
      expect(Number(db.first<{ seq: number }>('SELECT seq FROM sqlite_sequence WHERE name = ?', t)?.seq)).toBeGreaterThanOrEqual(3 * ID_BLOCK);
    }
    seedSequences(storage.sql, 1);
    expect(db.insert("INSERT INTO decks (name, created_at) VALUES ('e', 't')")).toBe(3 * ID_BLOCK + 2);
    expect(3 * ID_BLOCK + 2).toBeLessThan(Number.MAX_SAFE_INTEGER);
  });

  it('block 0 is the reset: ids restart at 1', () => {
    const storage = new FakeCellStorage();
    migrate(storage.sql, USER_MIGRATIONS);
    const db = new Db(storage.sql);
    seedSequences(storage.sql, 2);
    db.insert("INSERT INTO decks (name, created_at) VALUES ('d', 't')");
    db.run('DELETE FROM decks');
    resetSequences(storage.sql);
    expect(db.insert("INSERT INTO decks (name, created_at) VALUES ('d', 't')")).toBe(1);
  });

  it('two million users stay below 2^53', () => {
    expect(2_000_000 * ID_BLOCK + ID_BLOCK).toBeLessThan(2 ** 53);
  });
});

describe('the learning rung migration', () => {
  it('defaults existing rows to zero, is idempotent and matches the fresh schema', () => {
    const upgraded = new FakeCellStorage();
    migrate(upgraded.sql, USER_MIGRATIONS.filter((m) => m.version < 4));
    const db = new Db(upgraded.sql);
    for (const column of ['learning_steps', 'review_count', 'right_count', 'counted_through']) db.script(`ALTER TABLE cards DROP COLUMN ${column}`);
    db.run("INSERT INTO decks (id, name, created_at) VALUES (1, 'd', '2026-03-14T15:00:00+00:00')");
    db.run("INSERT INTO questions (id, deck_id, type, prompt, answer, created_at) VALUES (1, 1, 'short', 'q', 'a', '2026-03-14T15:00:00+00:00')");
    db.run("INSERT INTO cards (question_id, step, next_due, last_review, stability, difficulty, fsrs_state) VALUES (1, 1, '2026-03-14T15:10:00+00:00', '2026-03-14T15:00:00+00:00', 2.3065, 2.11810397, 1)");
    const before = db.first('SELECT * FROM cards');

    expect(migrate(upgraded.sql, USER_MIGRATIONS)).toBe(10);
    expect(db.first('SELECT * FROM cards')).toEqual({ ...before, learning_steps: 0, review_count: 0, right_count: 0, counted_through: 0 });
    const once = db.all('SELECT * FROM cards');
    USER_MIGRATIONS.find((m) => m.version === 4)!.apply(db);
    expect(db.all('SELECT * FROM cards')).toEqual(once);

    const fresh = new FakeCellStorage();
    migrate(fresh.sql, USER_MIGRATIONS);
    expect(db.all("PRAGMA table_info('cards')")).toEqual(new Db(fresh.sql).all("PRAGMA table_info('cards')"));
  });
});

describe('the read index migration', () => {
  it('adds the indexes to a cell that predates them, idempotently, matching the fresh schema', () => {
    const indexes = (db: Db) => db.all("SELECT name, tbl_name, sql FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL ORDER BY name");
    const upgraded = new FakeCellStorage();
    migrate(upgraded.sql, USER_MIGRATIONS.filter((m) => m.version < 5));
    const db = new Db(upgraded.sql);
    for (const name of ['idx_notifications_log_unseen', 'idx_trivia_queue_unanswered', 'idx_active_workflows_type_deck']) db.script(`DROP INDEX ${name}`);

    expect(migrate(upgraded.sql, USER_MIGRATIONS)).toBe(10);
    const once = indexes(db);
    USER_MIGRATIONS.find((m) => m.version === 5)!.apply(db);
    expect(indexes(db)).toEqual(once);

    const fresh = new FakeCellStorage();
    migrate(fresh.sql, USER_MIGRATIONS);
    expect(once).toEqual(indexes(new Db(fresh.sql)));
  });
});

describe('the read summary migration', () => {
  it('counts what a cell already holds, idempotently, matching the fresh schema', () => {
    const upgraded = new FakeCellStorage();
    migrate(upgraded.sql, USER_MIGRATIONS.filter((m) => m.version < 6));
    const db = new Db(upgraded.sql);
    for (const name of ['insert', 'delete', 'move']) db.script(`DROP TRIGGER trg_deck_counts_${name}`);
    db.script('DROP TABLE deck_card_counts');
    for (const column of ['review_count', 'right_count', 'counted_through']) db.script(`ALTER TABLE cards DROP COLUMN ${column}`);
    db.run("INSERT INTO decks (id, name, created_at) VALUES (1, 'd', 't'), (2, 'empty', 't')");
    db.run("INSERT INTO questions (id, deck_id, type, prompt, answer, created_at) VALUES (1, 1, 'short', 'q', 'a', 't'), (2, 1, 'short', 'r', 'a', 't')");
    db.run("INSERT INTO cards (question_id, next_due) VALUES (1, 't'), (2, 't')");
    db.run("INSERT INTO reviews (id, question_id, ts, result) VALUES (4, 1, 't', 'right'), (7, 1, 't', 'wrong'), (9, 1, 't', 'right')");

    expect(migrate(upgraded.sql, USER_MIGRATIONS)).toBe(10);
    const summaries = () => ({
      cards: db.all('SELECT question_id, review_count, right_count, counted_through FROM cards ORDER BY question_id'),
      decks: db.all('SELECT * FROM deck_card_counts'),
    });
    const once = summaries();
    expect(once).toEqual({
      cards: [
        { question_id: 1, review_count: 3, right_count: 2, counted_through: 9 },
        { question_id: 2, review_count: 0, right_count: 0, counted_through: 0 },
      ],
      decks: [{ deck_id: 1, cards: 2 }],
    });
    USER_MIGRATIONS.find((m) => m.version === 6)!.apply(db);
    expect(summaries()).toEqual(once);

    const fresh = new Db((() => { const s = new FakeCellStorage(); migrate(s.sql, USER_MIGRATIONS); return s; })().sql);
    for (const query of ["PRAGMA table_info('cards')", "PRAGMA table_info('deck_card_counts')", "SELECT name, sql FROM sqlite_master WHERE type = 'trigger' ORDER BY name"]) {
      expect(db.all(query)).toEqual(fresh.all(query));
    }
  });
});

describe('the trivia count migration', () => {
  it('counts what a cell already holds, idempotently, matching the fresh schema', () => {
    const upgraded = new FakeCellStorage();
    migrate(upgraded.sql, USER_MIGRATIONS.filter((m) => m.version < 7));
    const db = new Db(upgraded.sql);
    for (const name of ['insert', 'delete', 'answer', 'question_delete', 'move']) db.script(`DROP TRIGGER trg_trivia_counts_${name}`);
    db.script('DROP TABLE deck_trivia_counts');
    db.run("INSERT INTO decks (id, name, created_at) VALUES (1, 'd', 't'), (2, 'empty', 't')");
    for (const id of [1, 2, 3]) db.run("INSERT INTO questions (id, deck_id, type, prompt, answer, created_at) VALUES (?, 1, 'short', 'q', 'a', 't')", id);
    db.run("INSERT INTO trivia_queue (question_id, queue_position, last_answered_at, last_answered_correctly) VALUES (1, 1, 't', 1), (2, 2, 't', 0), (3, 3, NULL, NULL)");

    expect(migrate(upgraded.sql, USER_MIGRATIONS)).toBe(10);
    const counted = () => db.all('SELECT * FROM deck_trivia_counts');
    expect(counted()).toEqual([{ deck_id: 1, total: 3, unanswered: 1, wrong: 1, mastered: 1 }]);
    USER_MIGRATIONS.find((m) => m.version === 7)!.apply(db);
    expect(counted()).toEqual([{ deck_id: 1, total: 3, unanswered: 1, wrong: 1, mastered: 1 }]);

    const fresh = new FakeCellStorage();
    migrate(fresh.sql, USER_MIGRATIONS);
    for (const query of ["PRAGMA table_info('deck_trivia_counts')", "SELECT name, sql FROM sqlite_master WHERE type = 'trigger' ORDER BY name"]) {
      expect(db.all(query)).toEqual(new Db(fresh.sql).all(query));
    }
  });
});

describe('the trivia tail removal', () => {
  it('drops the table and triggers version 8 left, idempotently, matching the fresh schema', () => {
    const schema = (db: Db) => db.all("SELECT type, name, sql FROM sqlite_master WHERE name LIKE '%trivia%' ORDER BY type, name");
    const upgraded = new FakeCellStorage();
    migrate(upgraded.sql, USER_MIGRATIONS.filter((m) => m.version < 9));
    const db = new Db(upgraded.sql);
    db.script('CREATE TABLE deck_trivia_tail (deck_id INTEGER PRIMARY KEY, position INTEGER NOT NULL)');
    const triggers = { insert: 'INSERT ON trivia_queue', position: 'UPDATE OF queue_position ON trivia_queue', delete: 'DELETE ON trivia_queue', question_delete: 'DELETE ON questions', move: 'UPDATE OF deck_id ON questions' };
    for (const [name, event] of Object.entries(triggers)) db.script(`CREATE TRIGGER trg_trivia_tail_${name} AFTER ${event} BEGIN DELETE FROM deck_trivia_tail; END`);
    db.run('UPDATE schema_version SET version = 8');

    expect(migrate(upgraded.sql, USER_MIGRATIONS)).toBe(10);
    USER_MIGRATIONS.find((m) => m.version === 9)!.apply(db);
    const fresh = new FakeCellStorage();
    migrate(fresh.sql, USER_MIGRATIONS);
    expect(schema(db)).toEqual(schema(new Db(fresh.sql)));
  });
});

describe('the reap claim migration', () => {
  it('adds the table to a directory that predates it, idempotently, matching the fresh schema', () => {
    const upgraded = new FakeCellStorage();
    migrate(upgraded.sql, DIRECTORY_MIGRATIONS.filter((m) => m.version < 3));
    const db = new Db(upgraded.sql);
    db.script('DROP TABLE reap_claims');
    db.run("INSERT INTO merge_markers (anon_id, target_id, audit_id, started_at) VALUES ('anon:a', 't', 1, '2026-03-14T15:00:00+00:00')");

    expect(migrate(upgraded.sql, DIRECTORY_MIGRATIONS)).toBe(3);
    expect(db.all('SELECT anon_id FROM merge_markers')).toEqual([{ anon_id: 'anon:a' }]);
    DIRECTORY_MIGRATIONS.find((m) => m.version === 3)!.apply(db);

    const fresh = new FakeCellStorage();
    migrate(fresh.sql, DIRECTORY_MIGRATIONS);
    expect(db.all("PRAGMA table_info('reap_claims')")).toEqual(new Db(fresh.sql).all("PRAGMA table_info('reap_claims')"));
  });
});

describe('the trivia queue backfill', () => {
  it('queues each unqueued trivia card once, at the end in id order, and touches nothing else', () => {
    const storage = new FakeCellStorage();
    migrate(storage.sql, USER_MIGRATIONS.filter((m) => m.version < 10));
    const db = new Db(storage.sql);
    db.run("INSERT INTO decks (id, name, created_at, deck_type) VALUES (1, 't', 't', 'trivia'), (2, 'u', 't', 'trivia'), (3, 's', 't', 'srs')");
    for (const [id, deck] of [[1, 1], [2, 1], [3, 2], [4, 1], [5, 3], [6, 2]]) {
      db.run("INSERT INTO questions (id, deck_id, type, prompt, answer, created_at) VALUES (?, ?, 'short', 'q', 'a', 't')", id!, deck!);
    }
    // Two trivia cards queued already, one of them answered; the SRS card holds a row from a trivia deck it left.
    db.run("INSERT INTO trivia_queue (question_id, queue_position, last_answered_at, last_answered_correctly) VALUES (2, 7, 't', 1), (6, 3, NULL, NULL), (5, 2, 't', 0)");
    const tables = () => ['decks', 'questions', 'cards'].map((t) => db.all(`SELECT * FROM ${t}`));
    const before = tables();
    const queue = () => db.all('SELECT * FROM trivia_queue ORDER BY question_id');
    const row = (question_id: number, queue_position: number) => ({ question_id, queue_position, last_answered_at: null, last_answered_correctly: null });

    expect(migrate(storage.sql, USER_MIGRATIONS)).toBe(10);
    const once = [row(1, 8), { question_id: 2, queue_position: 7, last_answered_at: 't', last_answered_correctly: 1 }, row(3, 9), row(4, 10), { question_id: 5, queue_position: 2, last_answered_at: 't', last_answered_correctly: 0 }, row(6, 3)];
    expect(queue()).toEqual(once);
    expect(db.all('SELECT * FROM deck_trivia_counts ORDER BY deck_id')).toEqual([
      { deck_id: 1, total: 3, unanswered: 2, wrong: 0, mastered: 1 },
      { deck_id: 2, total: 2, unanswered: 2, wrong: 0, mastered: 0 },
      { deck_id: 3, total: 1, unanswered: 0, wrong: 1, mastered: 0 },
    ]);
    expect(tables()).toEqual(before);
    USER_MIGRATIONS.find((m) => m.version === 10)!.apply(db);
    expect(queue()).toEqual(once);
  });

  it('writes nothing on a cell with no unqueued card', () => {
    const storage = new FakeCellStorage();
    migrate(storage.sql, USER_MIGRATIONS);
    const db = new Db(storage.sql);
    USER_MIGRATIONS.find((m) => m.version === 10)!.apply(db);
    expect(db.all('SELECT * FROM trivia_queue')).toEqual([]);
  });
});
