// What a card is: its types and its content fields. Write paths and exports
// derive from these lists. A stored row may hold a type outside the list, and
// any content field whatever its type.

export const QUESTION_TYPES = ['code', 'mcq', 'multi', 'short'] as const;
export type QuestionType = (typeof QUESTION_TYPES)[number];

/** The type a string names, or null. */
export const asQuestionType = (raw: string): QuestionType | null =>
  (QUESTION_TYPES as readonly string[]).includes(raw) ? (raw as QuestionType) : null;

const ANSWERED_BY: Record<QuestionType, 'typing' | 'choosing'> = { code: 'typing', mcq: 'choosing', multi: 'choosing', short: 'typing' };

const answeredBy = (type: string) => {
  const known = asQuestionType(type);
  return known === null ? null : ANSWERED_BY[known];
};

export const isChoiceType = (type: string): boolean => answeredBy(type) === 'choosing';
export const isTypedAnswer = (type: string): boolean => answeredBy(type) === 'typing';

/** A writer's type in its canonical spelling, or as sent when none matches. */
export const canonicalType = (raw: string): string => asQuestionType(raw.trim().toLowerCase()) ?? raw;

/** Whether a new card of this type would have nothing to choose from. */
export const lacksChoices = (type: string, choices: readonly unknown[] | null | undefined): boolean => isChoiceType(canonicalType(type)) && !choices?.length;

/** Other names a model gives a type, with the punctuation removed. */
const GENERATED_SPELLINGS = new Map<string, QuestionType>([
  ['coding', 'code'],
  ['multiplechoice', 'mcq'],
  ['multipleanswer', 'multi'],
  ['multipleselect', 'multi'],
  ['multiselect', 'multi'],
  ['shortanswer', 'short'],
]);

/** The type a model's spelling names, or null. */
export function generatedType(raw: string): QuestionType | null {
  const key = raw.toLowerCase().replace(/[^a-z]/g, '');
  return asQuestionType(key) ?? GENERATED_SPELLINGS.get(key) ?? null;
}

/** The type a generated card is stored under, or null when it must not be
 * stored: a type no list names, or nothing to choose from. */
export function storableType(raw: string, choices: readonly unknown[] | null | undefined): QuestionType | null {
  const type = generatedType(raw);
  return type === null || lacksChoices(type, choices) ? null : type;
}

/** The text fields a card may leave empty. */
export const OPTIONAL_FIELDS = ['topic', 'rubric', 'skeleton', 'language', 'explanation', 'answer_regex'] as const;
export type OptionalField = (typeof OPTIONAL_FIELDS)[number];

export function pickOptional<F extends OptionalField, V>(fields: readonly F[], read: (field: F) => V): Record<F, V> {
  return Object.fromEntries(fields.map((f) => [f, read(f)])) as Record<F, V>;
}

type ContentField = 'type' | 'prompt' | 'answer' | 'choices' | OptionalField;

/** A card's own content, in the order every export writes it: the JSON
 * view, the MCP tools and the CSV header. */
export const CARD_FIELDS = ['type', 'topic', 'prompt', 'answer', 'choices', 'rubric', 'skeleton', 'language', 'answer_regex', 'explanation'] as const satisfies readonly ContentField[];

// Fails to compile when a content field is missing from `CARD_FIELDS`.
const everyFieldExported: [Exclude<ContentField, (typeof CARD_FIELDS)[number]>] extends [never] ? true : never = true;
void everyFieldExported;
