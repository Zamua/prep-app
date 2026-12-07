// The refusals a page use case raises. The route adapter turns one into
// the error page, so no use case names an HTTP status.

/** Why a request was not carried out. The edge picks the status. */
export type Problem = 'invalid' | 'forbidden' | 'missing' | 'too_large' | 'upstream_failed' | 'unavailable' | 'internal';

export class AppError extends Error {
  constructor(
    readonly problem: Problem,
    readonly detail: string,
  ) {
    super(detail);
  }
}

export const notFound = (detail: string): AppError => new AppError('missing', detail);
export const badRequest = (detail: string): AppError => new AppError('invalid', detail);
