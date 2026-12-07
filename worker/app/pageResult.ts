// What a page use case is given and what it answers with. Neither names
// Request, Response or a status - the cell's route table parses the one and
// builds the other.
import type { Problem } from './errors.js';
import type { JsonResult, TextResult } from './http.js';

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
  /** The caller updates its own page, so several routes answer with only
   * what changed. */
  inPlace: boolean;
  userAgent: string | null;
  cookies: Record<string, string>;
  /** The request instant, ISO UTC: the clock is the router's to choose. */
  now: string;
  /** The `file` part on an upload route, null when the caller sent none. */
  upload?: Upload | null;
}

/** The one header a use case writes itself: the OpenRouter sign-in binding. */
type CookieHeader = { 'set-cookie': string };

/** The templates a page use case may answer with, the job partials among them. */
export type View =
  | 'deck.html'
  | 'partials/deck_cards.html'
  | 'deck_edit_ai.html'
  | 'deck_export.html'
  | 'deck_import_anki.html'
  | 'deck_import_csv.html'
  | 'deck_import_prepdeck.html'
  | 'deck_new_chooser.html'
  | 'deck_new_srs.html'
  | 'deck_new_trivia.html'
  | 'deck_split.html'
  | 'index.html'
  | 'notify/log.html'
  | 'notify_settings.html'
  | 'partials/deck_menus.html'
  | 'partials/notif_edit.html'
  | 'partials/pin_form.html'
  | 'partials/plan_progress.html'
  | 'partials/transform_progress.html'
  | 'partials/trivia_generating_progress.html'
  | 'partials/workflow_badge.html'
  | 'plan.html'
  | 'question_edit.html'
  | 'question_new.html'
  | 'reorganize.html'
  | 'settings_account.html'
  | 'settings_agent.html'
  | 'settings_api.html'
  | 'settings_editor.html'
  | 'settings_srs.html'
  | 'study_shell.html'
  | 'transform.html'
  | 'trivia/card.html'
  | 'trivia/generating.html'
  | 'trivia/session_done.html';

export interface ViewResult {
  page: View;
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

export type FileKind = 'csv' | 'prepdeck' | 'apkg';

/** A download. `name` carries no extension: the kind supplies it. */
export interface FileResult {
  file: { name: string; kind: FileKind; body: string | Uint8Array };
}

export type PageResult = ViewResult | RedirectResult | DoneResult | FileResult | JsonResult | TextResult;

export const page = (name: View, context: Record<string, unknown>, problem?: Problem): ViewResult => ({ page: name, context, problem });
export const redirect = (to: string): RedirectResult => ({ redirect: to });
export const redirectBack = (to: string): RedirectResult => ({ redirect: to, back: true });
export const empty = (): DoneResult => ({ empty: true });
export const file = (name: string, kind: FileKind, body: string | Uint8Array): FileResult => ({ file: { name, kind, body } });

/** A `{name:int}` path parameter. Missing means the handler is mounted on a
 * route that does not declare it, a wiring bug rather than a bad request. */
export function idParam(req: Pick<PageRequest, 'ids'>, name: string): number {
  const id = req.ids[name];
  if (id === undefined) throw new Error(`route declares no {${name}:int}`);
  return id;
}
