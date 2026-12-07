// `questions`, and the `cards` row an SRS question carries.
import type { Clock, QuestionRepo } from '../../../app/ports.js';
import { QuestionNotFound } from '../../../app/ports.js';
import type { DeckCard, NewQuestion, Question, QuestionType } from '../../../app/entities.js';
import { CARD_FIELDS, OPTIONAL_FIELDS, pickOptional, type OptionalField } from '../../../domain/cards.js';
import { transformCard, type TransformCard } from '../../../domain/jobs/snapshot.js';
import { refuseOverRowCap } from './caps.js';
import { Db, type CellStorage, type Row } from './storage.js';
import { isoNow } from './time.js';

/** A JSON `choices` column decoded, or null when unreadable. */
export function decodeChoices(raw: unknown): string[] | null {
  if (typeof raw !== 'string') return (raw as string[] | null) ?? null;
  try {
    return JSON.parse(raw) as string[];
  } catch {
    return null;
  }
}

const optionalColumns = <F extends OptionalField>(r: Row, fields: readonly F[]): Record<F, string | null> =>
  pickOptional(fields, (f) => (r[f] as string | null) ?? null);

export function rowToQuestion(r: Row): Question {
  return {
    id: Number(r['id']),
    deck_id: Number(r['deck_id']),
    type: String(r['type']) as QuestionType,
    prompt: String(r['prompt']),
    choices: decodeChoices(r['choices']),
    answer: String(r['answer']),
    created_at: String(r['created_at']),
    suspended: Boolean(r['suspended'] ?? 0),
    ...optionalColumns(r, OPTIONAL_FIELDS),
  };
}

/** The deck page lists no explanation. */
const DECK_CARD_FIELDS = OPTIONAL_FIELDS.filter((f) => f !== 'explanation');

/** The Go `cardForTransform` projection, column for column. */
const TRANSFORM_COLUMNS = `SELECT id AS question_id, type, prompt, choices, answer,
                ${OPTIONAL_FIELDS.map((f) => `COALESCE(${f}, '') AS ${f}`).join(', ')}
           FROM questions`;

/** `choices` reaches the snapshot decoded, the way Go unmarshalled it. */
const rowFields = (r: Row): Record<string, unknown> => ({ ...r, choices: decodeChoices(r['choices']) ?? [] });

function rowToDeckCard(r: Row): DeckCard {
  return {
    id: Number(r['id']),
    type: String(r['type']) as QuestionType,
    prompt: String(r['prompt']),
    choices: decodeChoices(r['choices']),
    answer: String(r['answer']),
    suspended: Boolean(r['suspended'] ?? 0),
    ...optionalColumns(r, DECK_CARD_FIELDS),
    step: Number(r['step'] || 0),
    next_due: (r['next_due'] as string | null) ?? null,
    last_review: (r['last_review'] as string | null) ?? null,
    rights: Number(r['rights'] || 0),
    attempts: Number(r['attempts'] || 0),
  };
}

/** A `NewQuestion` as its content columns: a `multi` answer list as JSON, a
 * rubric list as bullets, a skeleton and language on code cards only. */
function columnsOf(q: NewQuestion): Record<(typeof CARD_FIELDS)[number], string | null> {
  const isCode = q.type === 'code';
  return {
    ...pickOptional(OPTIONAL_FIELDS, (f) => (f === 'rubric' ? null : (q[f] ?? null))),
    type: q.type,
    prompt: q.prompt,
    answer: Array.isArray(q.answer) ? JSON.stringify(q.answer) : q.answer,
    choices: q.choices && q.choices.length ? JSON.stringify(q.choices) : null,
    rubric: Array.isArray(q.rubric) ? q.rubric.map((b) => `- ${b}`).join('\n') : (q.rubric ?? null),
    skeleton: isCode && q.skeleton ? q.skeleton : null,
    language: isCode ? (q.language ?? null) : null,
  };
}

export class SqlQuestionRepo implements QuestionRepo {
  private readonly db: Db;

  constructor(
    private readonly storage: CellStorage,
    private readonly clock: Clock,
  ) {
    this.db = new Db(storage.sql);
  }

  add(deckId: number, q: NewQuestion): number {
    const columns = columnsOf(q);
    const ts = isoNow(this.clock);
    return this.storage.transactionSync(() => {
      refuseOverRowCap(this.db, { newQuestions: 1 });
      const qid = this.db.insert(
        `INSERT INTO questions (deck_id, created_at, ${CARD_FIELDS.join(', ')})
         VALUES (?, ?, ${CARD_FIELDS.map(() => '?').join(', ')})`,
        deckId,
        ts,
        ...CARD_FIELDS.map((f) => columns[f]),
      );
      const deck = this.db.first<{ deck_type: string }>(`SELECT COALESCE(deck_type, 'srs') AS deck_type FROM decks WHERE id = ?`, deckId);
      if (deck && deck.deck_type === 'srs') {
        this.db.run('INSERT INTO cards (question_id, step, next_due) VALUES (?, 0, ?)', qid, ts);
      }
      return qid;
    });
  }

  /** An edit from a form with no explanation box, which keeps the stored one. */
  update(qid: number, q: NewQuestion): void {
    this.write(qid, q, CARD_FIELDS.filter((f) => f !== 'explanation'));
  }

  replace(qid: number, q: NewQuestion): void {
    this.write(qid, q, CARD_FIELDS);
  }

  private write(qid: number, q: NewQuestion, fields: readonly (typeof CARD_FIELDS)[number][]): void {
    const columns = columnsOf(q);
    const n = this.db.run(`UPDATE questions SET ${fields.map((f) => `${f} = ?`).join(', ')} WHERE id = ?`, ...fields.map((f) => columns[f]), qid);
    if (n === 0) throw new QuestionNotFound(`question ${qid} not found for user`);
  }

  setAnswerRegex(qid: number, regex: string, expected: string | null): boolean {
    return this.db.run('UPDATE questions SET answer_regex = ? WHERE id = ? AND answer_regex IS ?', regex, qid, expected) > 0;
  }

  get(qid: number): Question | null {
    const row = this.db.first('SELECT q.*, cards.step, cards.next_due FROM questions q LEFT JOIN cards ON cards.question_id = q.id WHERE q.id = ?', qid);
    return row ? rowToQuestion(row) : null;
  }

  moveToDeck(questionIds: readonly number[], destDeckId: number): number {
    if (questionIds.length === 0) return 0;
    const dst = this.db.first('SELECT id FROM decks WHERE id = ?', destDeckId);
    if (!dst) return 0;
    const marks = questionIds.map(() => '?').join(',');
    return this.db.run(`UPDATE questions SET deck_id = ? WHERE id IN (${marks})`, destDeckId, ...questionIds);
  }

  listInDeck(deckId: number): DeckCard[] {
    return this.deckCards('q.deck_id = ?', 'cards.next_due ASC, q.id ASC', null, deckId);
  }

  newestInDeck(deckId: number, limit: number, before: number | null): DeckCard[] {
    // The deck index holds a deck's ids in order, so this stops at `limit`.
    if (before === null) return this.deckCards('q.deck_id = ?', 'q.id DESC', limit, deckId);
    return this.deckCards('q.deck_id = ? AND q.id < ?', 'q.id DESC', limit, deckId, before);
  }

  private deckCards(where: string, order: string, limit: number | null, ...bindings: number[]): DeckCard[] {
    return this.db
      .all(
        `SELECT q.id, q.type, q.prompt, q.suspended, q.answer, q.choices,
                ${DECK_CARD_FIELDS.map((f) => `q.${f}`).join(', ')},
                cards.step, cards.next_due, cards.last_review,
                COALESCE(cards.review_count, 0) + COUNT(r.id) AS attempts,
                CASE WHEN COALESCE(cards.review_count, 0) + COUNT(r.id) > 0
                     THEN COALESCE(cards.right_count, 0) + COALESCE(SUM(r.result = 'right'), 0) END AS rights
           FROM questions q
           LEFT JOIN cards ON cards.question_id = q.id
           LEFT JOIN reviews r ON r.question_id = q.id AND r.id > COALESCE(cards.counted_through, 0)
          WHERE ${where}
          GROUP BY q.id
          ORDER BY ${order}${limit === null ? '' : ' LIMIT ?'}`,
        ...bindings,
        ...(limit === null ? [] : [limit]),
      )
      .map(rowToDeckCard);
  }

  listFullInDeck(deckId: number): Question[] {
    return this.db
      .all('SELECT q.*, cards.step, cards.next_due FROM questions q LEFT JOIN cards ON cards.question_id = q.id WHERE q.deck_id = ? ORDER BY q.id', deckId)
      .map(rowToQuestion);
  }

  dueInDeck(deckId: number, at: string): number {
    // Off the due index, which holds only due cards, not the deck's.
    const row = this.db.first<{ n: number }>(
      `SELECT COUNT(*) AS n FROM cards CROSS JOIN questions q ON q.id = cards.question_id
        WHERE cards.next_due <= ? AND q.deck_id = ? AND COALESCE(q.suspended, 0) = 0`,
      at,
      deckId,
    );
    return Number(row?.n ?? 0);
  }

  countInDeck(deckId: number): number {
    return Number(this.db.first<{ n: number }>('SELECT cards AS n FROM deck_card_counts WHERE deck_id = ?', deckId)?.n ?? 0);
  }

  cardForTransform(qid: number): TransformCard | null {
    const row = this.db.first(`${TRANSFORM_COLUMNS} WHERE id = ?`, qid);
    return row ? transformCard(rowFields(row)) : null;
  }

  cardsForTransform(deckId: number): TransformCard[] {
    return this.db.all(`${TRANSFORM_COLUMNS} WHERE deck_id = ? AND COALESCE(suspended, 0) = 0 ORDER BY id`, deckId).map((r) => transformCard(rowFields(r)));
  }

  promptsInDeck(deckId: number): string[] {
    return this.db.all<{ prompt: string }>('SELECT prompt FROM questions WHERE deck_id = ?', deckId).map((r) => r.prompt);
  }

  findByPrompt(deckId: number, prompt: string): number | null {
    const row = this.db.first<{ id: number }>('SELECT id FROM questions WHERE deck_id = ? AND LOWER(TRIM(prompt)) = ? ORDER BY id LIMIT 1', deckId, prompt.trim().toLowerCase());
    return row ? Number(row.id) : null;
  }

  setSuspended(qid: number, suspended: boolean): void {
    this.db.run('UPDATE questions SET suspended = ? WHERE id = ?', suspended ? 1 : 0, qid);
  }

  delete(qid: number): boolean {
    return this.db.run('DELETE FROM questions WHERE id = ?', qid) > 0;
  }
}
