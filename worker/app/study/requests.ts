// The study API's request bodies, parsed once at the route edge. The use cases
// take these types and re-check nothing. An absent or null optional field
// takes its default; a field of the wrong type is refused.
import type { ReviewResult } from '../entities.js';
import { json, Refused } from '../http.js';
import { asInt, boolType, intType, missing, RequestValidationError, stringType, type ValidationDetail } from '../validation.js';

export interface BeginBody {
  /** Abandon the open session and start over. */
  fresh: boolean;
}

export interface VersionBody {
  version: number;
}

export interface DraftBody extends VersionBody {
  draft: string;
}

export interface SubmitBody {
  question_id: number;
  /** Required of a session submission only, which the use case knows. */
  version: number | null;
  answer: string;
  idk: boolean;
  /** A self-grade after the reveal. */
  verdict: ReviewResult | null;
}

/** The raw duration choice; `parseUntil` judges it against the clock. */
export interface SnoozeBody {
  preset: string;
  custom: string | number | null;
  unit: string | null;
}

export interface AuthorBody {
  prompt: string;
  answer: string;
  /** Null files the card in the inbox. */
  deck_id: number | null;
}

type Fields = Record<string, unknown>;

const fields = (body: unknown): Fields => (typeof body === 'object' && body !== null && !Array.isArray(body) ? (body as Fields) : {});

const invalid = (detail: ValidationDetail): RequestValidationError => new RequestValidationError([detail]);

const refuse = (code: string, message: string): Refused => new Refused(json({ error: { code, message } }, 422));

function optionalInt(o: Fields, key: string): number | null {
  const raw = o[key];
  if (raw === undefined || raw === null) return null;
  const n = asInt(raw);
  if (n === null) throw invalid(intType(['body', key], raw));
  return n;
}

function requiredInt(o: Fields, key: string, body: unknown): number {
  const n = optionalInt(o, key);
  if (n === null) throw invalid(missing(['body', key], body));
  return n;
}

function optionalString(o: Fields, key: string): string | null {
  const raw = o[key];
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string') throw invalid(stringType(['body', key], raw));
  return raw;
}

function optionalBool(o: Fields, key: string): boolean {
  const raw = o[key];
  if (raw === undefined || raw === null) return false;
  if (typeof raw !== 'boolean') throw invalid(boolType(['body', key], raw));
  return raw;
}

export const parseBegin = (body: unknown): BeginBody => ({ fresh: optionalBool(fields(body), 'fresh') });

export const parseVersion = (body: unknown): VersionBody => ({ version: requiredInt(fields(body), 'version', body) });

export function parseDraft(body: unknown): DraftBody {
  const { version } = parseVersion(body);
  return { version, draft: optionalString(fields(body), 'draft') ?? '' };
}

export function parseSubmit(body: unknown): SubmitBody {
  const o = fields(body);
  const questionId = requiredInt(o, 'question_id', body);
  const version = optionalInt(o, 'version');
  const verdict = o['verdict'] ?? null;
  if (verdict !== null && verdict !== 'right' && verdict !== 'wrong') throw refuse('invalid_verdict', "verdict must be 'right' or 'wrong'");
  return { question_id: questionId, version, answer: optionalString(o, 'answer') ?? '', idk: optionalBool(o, 'idk'), verdict };
}

export function parseSnooze(body: unknown): SnoozeBody {
  const o = fields(body);
  const custom = o['custom'] ?? null;
  if (custom !== null && typeof custom !== 'string' && typeof custom !== 'number') throw invalid(stringType(['body', 'custom'], custom));
  return { preset: (optionalString(o, 'preset') ?? '').trim().toLowerCase(), custom, unit: optionalString(o, 'unit') };
}

export function parseAuthor(body: unknown): AuthorBody {
  const o = fields(body);
  const errors = ['prompt', 'answer'].flatMap((key) => {
    const raw = o[key];
    if (raw === undefined || raw === null) return [missing(['body', key], body)];
    return typeof raw === 'string' ? [] : [stringType(['body', key], raw)];
  });
  if (errors.length) throw new RequestValidationError(errors);
  const prompt = (o['prompt'] as string).trim();
  const answer = (o['answer'] as string).trim();
  if (!prompt || !answer) throw refuse('invalid_card', 'both the front and the back are required');
  return { prompt, answer, deck_id: optionalInt(o, 'deck_id') };
}
