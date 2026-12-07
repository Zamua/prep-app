// Each user's rows are numbered from that cell's own block of ids, so ids are
// unique across cells. The block is an internal matter: a person is shown the
// id's place within it.
export const ID_BLOCK = 2 ** 32;

/** The number shown for a row id. Anything that is not a number is itself. */
export function shownNumber(id: unknown): unknown {
  const n = Number(id);
  return Number.isSafeInteger(n) ? n % ID_BLOCK : id;
}
