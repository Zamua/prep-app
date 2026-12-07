// The one test for "a JSON object": not null, not an array.

export const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The value as an object, or an empty one when it is not. */
export const asRecord = (v: unknown): Record<string, unknown> => (isRecord(v) ? v : {});
