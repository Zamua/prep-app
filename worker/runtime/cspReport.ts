// The content policy's report sink: one console line per request, nothing
// stored. Unauthenticated (a browser sends reports without credentials worth
// reading) and answered before composition.
import { violationLine } from '../domain/cspReport.js';

export const CSP_REPORT_PATH = '/csp-report';
export const MAX_REPORT_BYTES = 16 * 1024;

const CONTENT_TYPES = new Set(['application/csp-report', 'application/reports+json']);

/** The body as text, or null past the cap. Counted off the stream: a
 * declared length is the sender's claim. */
async function boundedText(request: Request): Promise<string | null> {
  if (!request.body) return '';
  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  let size = 0;
  let text = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    size += value.byteLength;
    if (size > MAX_REPORT_BYTES) {
      await reader.cancel();
      return null;
    }
    text += decoder.decode(value, { stream: true });
  }
}

export async function serveCspReport(request: Request): Promise<Response> {
  if (request.method !== 'POST') return new Response('Method Not Allowed', { status: 405 });
  const type = (request.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase();
  if (!CONTENT_TYPES.has(type)) return new Response('Unsupported Media Type', { status: 415 });
  const text = await boundedText(request);
  const line = text === null ? null : violationLine(text);
  if (line) console.log(JSON.stringify(line));
  return new Response(null, { status: 204 });
}
