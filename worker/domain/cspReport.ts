// What a content-policy violation report is reduced to before it is logged.
// A report carries page URLs, and those hold deck names, so only the
// directive, the blocked keyword or origin, the page's first path segment
// and our own script paths survive.

export interface Violation {
  directive: string;
  blocked: string;
  page: string;
  source: string;
  line: number;
}

const MAX_VIOLATIONS = 5;
const WORD = /^[a-z0-9._-]{1,40}$/;

const asRecord = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' ? (v as Record<string, unknown>) : {});
const asString = (v: unknown): string => (typeof v === 'string' ? v : '');

function parsed(value: string): URL | null {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

/** `inline`, `eval`, a scheme such as `data`, or an origin. */
function blockedOf(value: string): string {
  const url = parsed(value);
  if (!url) return WORD.test(value) ? value : '';
  return url.origin === 'null' ? url.protocol.slice(0, -1) : url.origin;
}

function pageOf(value: string): string {
  const segment = parsed(value)?.pathname.split('/')[1];
  if (segment === undefined) return '';
  return segment === '' || WORD.test(segment) ? `/${segment}` : '/other';
}

function sourceOf(value: string): string {
  const url = parsed(value);
  if (!url) return '';
  return url.pathname.startsWith('/static/') ? url.pathname.slice(0, 120) : blockedOf(value);
}

/** The legacy `csp-report` object spells fields `a-b`; a Reporting API entry
 * spells the same ones `aB` / `aURL`. */
function violation(body: Record<string, unknown>): Violation {
  const pick = (...names: string[]) => names.map((n) => asString(body[n])).find((v) => v !== '') ?? '';
  const directive = pick('effective-directive', 'effectiveDirective', 'violated-directive').split(' ')[0]!;
  const line = Number(body['line-number'] ?? body['lineNumber']);
  return {
    directive: WORD.test(directive) ? directive : '',
    blocked: blockedOf(pick('blocked-uri', 'blockedURL')),
    page: pageOf(pick('document-uri', 'documentURL')),
    source: sourceOf(pick('source-file', 'sourceFile')),
    line: Number.isInteger(line) && line > 0 ? line : 0,
  };
}

/** The log line for one request body, or null when it holds no report. */
export function violationLine(text: string): { event: 'csp-violation'; count: number; reports: Violation[] } | null {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return null;
  }
  const bodies = Array.isArray(json)
    ? json.filter((e) => asRecord(e)['type'] === 'csp-violation').map((e) => asRecord(asRecord(e)['body']))
    : [asRecord(asRecord(json)['csp-report'])].filter((b) => Object.keys(b).length > 0);
  if (!bodies.length) return null;
  return { event: 'csp-violation', count: bodies.length, reports: bodies.slice(0, MAX_VIOLATIONS).map(violation) };
}
