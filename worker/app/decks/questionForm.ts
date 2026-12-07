// The new-question and edit-question forms take the same fields in the
// same shape, so one parse serves both: the entity when it validates, the
// raw fields the template re-renders so typed input survives an error.
import { isChoiceType, OPTIONAL_FIELDS, pickOptional } from '../../domain/cards.js';
import { asQuestionType, QUESTION_TYPES, type NewQuestion, type Question } from '../entities.js';


/** Split on every Unicode line boundary, not just `\n`. */
export function splitLines(s: string): string[] {
  return s.split(/\r\n|[\n\r\v\f\x1c\x1d\x1e\x85\u2028\u2029]/);
}

export type QuestionFormRaw = Record<string, string>;

export interface ParsedQuestionForm {
  question: NewQuestion | null;
  raw: QuestionFormRaw;
  error: string | null;
}

/** The form has no explanation box, so an edit leaves the stored one alone. */
const FORM_FIELDS = OPTIONAL_FIELDS.filter((f) => f !== 'explanation');

const field = (form: URLSearchParams, name: string): string => (form.get(name) ?? '').trim();

export function parseQuestionForm(form: URLSearchParams): ParsedQuestionForm {
  const qtype = field(form, 'type');
  const prompt = field(form, 'prompt');
  const answerRaw = field(form, 'answer');
  const optional = pickOptional(FORM_FIELDS, (f) => field(form, f) || null);
  const choicesRaw = field(form, 'choices');
  const lines = splitLines(choicesRaw).map((s) => s.trim()).filter(Boolean);
  const choices = lines.length ? lines : null;

  const raw: QuestionFormRaw = {
    type: qtype,
    prompt,
    answer: answerRaw,
    ...pickOptional(FORM_FIELDS, (f) => optional[f] ?? ''),
    choices: choicesRaw,
  };

  let error: string | null = null;
  const type = asQuestionType(qtype);
  if (type === null) error = `Type must be one of: ${QUESTION_TYPES.join(', ')}.`;
  else if (!prompt) error = 'Prompt is required.';
  else if (!answerRaw) error = 'Answer is required.';
  else if (isChoiceType(qtype) && !choices) {
    error = `${qtype.toUpperCase()} questions need at least one choice (one per line).`;
  } else if (qtype === 'code' && !optional.language) error = 'Code questions need a language.';

  if (error || type === null) return { question: null, raw, error };

  // `multi` answers store a JSON array; accept either a JSON literal or a
  // newline-separated list.
  let answer = answerRaw;
  if (qtype === 'multi') {
    let parsed: unknown;
    try {
      parsed = JSON.parse(answerRaw);
    } catch {
      answer = JSON.stringify(splitLines(answerRaw).map((s) => s.trim()).filter(Boolean));
      parsed = undefined;
    }
    if (Array.isArray(parsed)) answer = JSON.stringify(parsed);
  }

  return {
    question: { type, prompt, answer, choices, ...optional },
    raw,
    error: null,
  };
}

/** The stored question as the form block expects it: list fields
 * newline-joined, a multi answer unwrapped from its JSON. */
export function questionFormFromEntity(q: Question): QuestionFormRaw {
  let answer = q.answer || '';
  if (q.type === 'multi') {
    try {
      const parsed: unknown = answer ? JSON.parse(answer) : [];
      if (Array.isArray(parsed)) answer = parsed.join('\n');
    } catch {
      // A hand-written answer that is not JSON renders verbatim.
    }
  }
  return {
    type: q.type,
    prompt: q.prompt,
    choices: q.choices ? q.choices.join('\n') : '',
    answer,
    ...pickOptional(FORM_FIELDS, (f) => q[f] ?? ''),
  };
}
