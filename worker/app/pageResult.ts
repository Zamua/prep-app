// What a page use case is given and what it answers with. Neither names
// Request, Response or a status - the cell's route table parses the one and
// builds the other.
import type { Problem } from './errors.js';
import type { BytesResult, JsonResult, TextResult } from './http.js';

/** One `multipart/form-data` file part, already read. The three importers
 * are the only routes that take a body a form cannot express. */
export interface Upload {
  filename: string | null;
  bytes: Uint8Array;
}

export interface PageRequest {
  /** Path parameters, already decoded. */
  params: Record<string, string>;
  /** The route's `{name:int}` parameters, parsed. */
  ids: Record<string, number>;
  query: URLSearchParams;
  /** The urlencoded body, empty on a GET. */
  form: URLSearchParams;
  /** `HX-Request: true`, which several routes answer differently. */
  htmx: boolean;
  /** The raw header: `/settings/api/tokens/{id}/delete` branches on any value. */
  hxHeader: string | null;
  userAgent: string | null;
  cookies: Record<string, string>;
  /** The request instant, ISO UTC: the clock is the router's to choose. */
  now: string;
  /** The `file` part on an upload route, null when the caller sent none. */
  upload?: Upload | null;
}

/** The one header a use case writes itself: the OpenRouter sign-in binding. */
type CookieHeader = { 'set-cookie': string };

export interface ViewResult {
  page: string;
  context: Record<string, unknown>;
  /** Set when the view is reporting a refusal. */
  problem?: Problem;
  headers?: CookieHeader;
}

export interface RedirectResult {
  redirect: string;
  /** Land on the Referer instead when it is same-origin. */
  back?: true;
  headers?: CookieHeader;
}

/** Done, with nothing to show. */
export interface DoneResult {
  empty: true;
}

export type PageResult = ViewResult | RedirectResult | DoneResult | JsonResult | TextResult | BytesResult;

export const HTML = 'text/html; charset=utf-8';

export const page = (name: string, context: Record<string, unknown>, problem?: Problem): ViewResult => ({ page: name, context, problem });
export const redirect = (to: string): RedirectResult => ({ redirect: to });
export const redirectBack = (to: string): RedirectResult => ({ redirect: to, back: true });
export const empty = (): DoneResult => ({ empty: true });

/** A `{name:int}` path parameter. Missing means the handler is mounted on a
 * route that does not declare it, a wiring bug rather than a bad request. */
export function idParam(req: Pick<PageRequest, 'ids'>, name: string): number {
  const id = req.ids[name];
  if (id === undefined) throw new Error(`route declares no {${name}:int}`);
  return id;
}
