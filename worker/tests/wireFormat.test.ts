// The bytes every surface writes for a card or a study session, held to the
// files under tests/golden/wire. The stored rows include ones no current
// write path would produce, because cells hold them. A diff in a golden file
// is a change of wire format.
import { describe, expect, it } from 'vitest';
import { csvToDeck, deckToCsv } from '../app/api/deckIo.js';
import { dispatch } from '../app/api/mcp.js';
import { TOOLS } from '../app/api/tools.js';
import { CARD_FIELDS, QUESTION_TYPES } from '../app/entities.js';
import { listCards } from '../app/api/v1.js';
import { deckToPrepdeck, prepdeckToDeck } from '../app/decks/archive.js';
import { parseQuestionForm, questionFormFromEntity } from '../app/decks/questionForm.js';
import { mergeModification } from '../app/jobs/transform.js';
import { toNewQuestion } from '../app/jobs/plan.js';
import { snapshot } from '../app/offline/snapshot.js';
import * as study from '../app/study/api.js';
import { SqlJsApkg } from '../runtime/adapters/apkg.js';
import { FflateZip } from '../runtime/adapters/zip.js';
import { cell, type Cell } from './repos/setup.js';

const zip = new FflateZip();
const AT = '2026-03-14T15:00:00Z';

const golden = (name: string, text: string) => expect(text).toMatchFileSnapshot(`./golden/wire/${name}`);
const lines = (values: readonly unknown[]): string => values.map((v) => JSON.stringify(v)).join('\n') + '\n';
/** For objects that never leave the process, where key order means nothing. */
const sortedLines = (values: readonly unknown[]): string =>
  lines(JSON.parse(JSON.stringify(values), (_k, v: unknown) => (v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort()) : v)) as unknown[]);

interface Stored {
  type: string;
  prompt: string;
  answer: string;
  topic?: string;
  choices?: string;
  rubric?: string;
  skeleton?: string;
  language?: string;
  explanation?: string;
  answer_regex?: string;
  suspended?: number;
}

const STORED: readonly Stored[] = [
  { type: 'mcq', prompt: 'Capital of Peru?', answer: 'Lima', choices: '["Lima","Cusco"]', topic: 'geo' },
  { type: 'multi', prompt: 'Pick the primes', answer: '["2","3"]', choices: '["2","3","4"]' },
  { type: 'multi', prompt: 'Hand-written multi', answer: 'a, b', choices: '["a","b"]' },
  { type: 'code', prompt: 'Reverse a list', answer: 'xs[::-1]', skeleton: 'def rev(xs):\n    ', language: 'python', rubric: '- slices\n- copies' },
  { type: 'short', prompt: 'Odd short, "quoted", ünïcode', answer: 'yes', choices: '["yes","no"]', rubric: 'r', explanation: 'because\nsecond line', answer_regex: 'y(es)?' },
  { type: 'short', prompt: 'Legacy skeleton', answer: 'x', skeleton: 'old', language: 'go' },
  { type: 'essay', prompt: 'A type no list names', answer: 'free', choices: '[]' },
  { type: 'mcq', prompt: 'Unreadable choices', answer: 'a', choices: 'not json' },
  { type: 'short', prompt: 'Bare and suspended', answer: 'z', suspended: 1 },
];

const COLUMNS = ['type', 'topic', 'prompt', 'choices', 'answer', 'rubric', 'skeleton', 'language', 'explanation', 'answer_regex'] as const;

function fixture(): { c: Cell; deckId: number; ids: number[] } {
  const c = cell();
  const deckId = c.repos.decks.create('wire');
  const ids = STORED.map((s) => {
    c.storage.sql.exec(
      `INSERT INTO questions (deck_id, created_at, suspended, ${COLUMNS.join(', ')}) VALUES (?, ?, ?, ${COLUMNS.map(() => '?').join(', ')})`,
      deckId,
      AT,
      s.suspended ?? 0,
      ...COLUMNS.map((k) => s[k] ?? null),
    );
    const id = Number(c.storage.rows('questions').at(-1)!['id']);
    c.storage.sql.exec('INSERT INTO cards (question_id, step, next_due) VALUES (?, 0, ?)', id, AT);
    return id;
  });
  return { c, deckId, ids };
}

const questionRows = (c: Cell, deckName: string): string => {
  const deckId = c.repos.decks.findId(deckName);
  return lines(c.storage.rows('questions').filter((r) => r['deck_id'] === deckId).map(({ id: _id, deck_id: _deck, ...rest }) => rest));
};

const mcp = async (c: Cell, method: string, params: unknown): Promise<string> => {
  const result = await dispatch(c.repos, { jsonrpc: '2.0', id: 1, method, params }, { apkg: new SqlJsApkg(), subject: 'seed@example.com', now: AT });
  return JSON.stringify('json' in result ? result.json : result);
};
const call = (c: Cell, name: string, args: unknown) => mcp(c, 'tools/call', { name, arguments: args });

const deps = (c: Cell): study.StudyDeps => ({
  repos: c.repos,
  clock: c.clock,
  userAgent: null,
  agentAvailable: false,
  freeTierConfigured: false,
  runner: { start: async () => { throw new Error('no job'); } } as unknown as study.StudyDeps['runner'],
});

describe('the wire format of stored cards', () => {
  it('REST and CSV', async () => {
    const { c, deckId } = fixture();
    await golden('v1-cards.json', JSON.stringify(listCards(c.repos, 'wire')));
    await golden('deck.csv', deckToCsv(c.repos, deckId));
  });

  it('MCP, the tool catalogue included', async () => {
    const { c, ids } = fixture();
    await golden('mcp-tools.json', await mcp(c, 'tools/list', {}));
    const cards = [await call(c, 'prep_list_cards', { name: 'wire' })];
    for (const id of ids) cards.push(await call(c, 'prep_get_card', { card_id: id }));
    await golden('mcp-cards.jsonl', cards.join('\n') + '\n');
  });

  it('prepdeck', async () => {
    const { c, deckId } = fixture();
    const entries = zip.read(deckToPrepdeck(c.repos, deckId, zip, AT));
    await golden('prepdeck.txt', entries.map((e) => `== ${e.name}\n${new TextDecoder().decode(e.bytes)}`).join(''));
  });

  it('offline snapshot', async () => {
    const { c } = fixture();
    await golden('offline-snapshot.json', JSON.stringify(snapshot({ repos: c.repos, clock: c.clock }, { id: 'u', displayName: 'U', previousIds: [] })));
  });

  it('study payloads, edit forms and the transform input', async () => {
    const { c, deckId, ids } = fixture();
    const questions = ids.map((id) => c.repos.questions.get(id)!);
    await golden('study-cards.jsonl', lines(questions.flatMap((q) => [study.cardPayload(q), study.revealedPayload(q)])));
    await golden('edit-forms.jsonl', sortedLines(questions.map(questionFormFromEntity)));
    await golden('entities.jsonl', sortedLines([...questions, ...c.repos.questions.listInDeck(deckId)]));
    await golden('transform-input.jsonl', lines(c.repos.questions.cardsForTransform(deckId)));
  });
});

describe('what a write stores', () => {
  const card = (type: string) => ({
    deck: 'wire',
    type,
    prompt: `new ${type}`,
    answer: type === 'multi' ? '["a"]' : 'a',
    topic: 't',
    choices: ['a', 'b'],
    rubric: 'r',
    skeleton: 's',
    language: 'go',
    answer_regex: 'a',
    explanation: 'e',
  });

  it('through MCP add and update', async () => {
    const { c } = fixture();
    const answers = [];
    for (const type of ['code', 'mcq', 'multi', 'short', 'Essay']) answers.push(await call(c, 'prep_add_card', card(type)));
    const id = Number(c.storage.rows('questions').at(-1)!['id']);
    answers.push(await call(c, 'prep_update_card', { card_id: id, type: 'mcq', prompt: 'updated', answer: 'b' }));
    await golden('write-mcp.jsonl', answers.join('\n') + '\n' + questionRows(c, 'wire'));
  });

  it('through CSV and prepdeck imports', async () => {
    const { c, deckId } = fixture();
    const csv = csvToDeck(c.repos, 'from-csv', deckToCsv(c.repos, deckId));
    const pack = prepdeckToDeck(c.repos, 'from-pack', deckToPrepdeck(c.repos, deckId, zip, AT), zip);
    await golden('write-imports.jsonl', lines([csv.errors, pack.errors]) + questionRows(c, 'from-csv') + questionRows(c, 'from-pack'));
  });

  it('through the question form, the plan job and the transform job', async () => {
    const { c, ids } = fixture();
    const forms = ['code', 'mcq', 'multi', 'short', 'essay', ''].map((type) =>
      parseQuestionForm(new URLSearchParams({ type, prompt: ' p ', answer: 'a\nb', choices: 'a\n\nb', language: 'go', skeleton: 's', answer_regex: 'a' })),
    );
    const planned = ['code', 'essay'].map((type) => toNewQuestion({ type, prompt: 'p', answer: 'a', rubric: '' }));
    const merged = mergeModification(c.repos.questions.get(ids[4]!)!, { question_id: ids[4]!, type: '', prompt: '', answer: '', rubric: '' });
    await golden('write-forms-jobs.jsonl', sortedLines([...forms, ...planned, merged]));

    for (const [i, id] of [ids[4]!, ids[3]!].entries()) {
      const q = { type: 'short' as const, prompt: `edited ${i}`, answer: 'a', skeleton: 'dropped', language: 'dropped' };
      if (i === 0) c.repos.questions.update(id, q);
      else c.repos.questions.replace(id, q);
    }
    await golden('write-update-replace.jsonl', questionRows(c, 'wire'));
  });
});

describe('the wire format of a study session', () => {
  const ROWS: readonly (readonly [name: string, columns: Record<string, string | number | null>])[] = [
    ['awaiting', {}],
    ['grading', { state: 'grading', current_grading_workflow_id: 'grade-1' }],
    ['grading-with-no-job', { state: 'grading' }],
    ['result', { state: 'showing-result', last_answered_qid: 1, last_answered_verdict: '{"result":"right","feedback":"Correct."}', last_answered_state: '{"interval_minutes":10}' }],
    ['result-with-no-card', { state: 'showing-result' }],
    ['completed', { status: 'completed', current_question_id: null }],
    ['completed-mid-result', { status: 'completed', state: 'showing-result' }],
    ['abandoned', { status: 'abandoned', current_question_id: null }],
    ['no-card', { current_question_id: null }],
  ];

  it('views, listings and the active lookup', async () => {
    const out: unknown[] = [];
    for (const [name, columns] of ROWS) {
      const { c, deckId, ids } = fixture();
      const row = { id: name, deck_id: deckId, created_at: AT, last_active: AT, status: 'active', state: 'awaiting-answer', current_question_id: ids[0]!, current_draft: 'typed', version: 3, ...columns };
      c.storage.sql.exec(
        `INSERT INTO study_sessions (${Object.keys(row).join(', ')}) VALUES (${Object.keys(row).map(() => '?').join(', ')})`,
        ...Object.values(row),
      );
      out.push([name, c.repos.sessions.listRecent(), study.sessionNext(deps(c), name), c.repos.sessions.get(name)?.status]);
    }
    await golden('study-sessions.jsonl', lines(out));
  });
});

describe('the published schemas name the spec', () => {
  const schemaOf = (tool: string) => TOOLS.find((t) => t.name === tool)!.inputSchema['properties'] as Record<string, { enum?: string[] }>;

  it.each(['prep_add_card', 'prep_update_card'])('%s takes every card field and type', (tool) => {
    const props = schemaOf(tool);
    expect(CARD_FIELDS.filter((f) => !(f in props))).toEqual([]);
    expect([...props['type']!.enum!].sort()).toEqual([...QUESTION_TYPES].sort());
  });
});
