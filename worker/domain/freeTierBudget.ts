// The shared free tier's call budget for signed-in owners: every model call
// the shared credential funds outside the instant endpoint (plans,
// transforms, trivia, grading) takes one row. The instant endpoint keeps
// its own ledger and windows; this one caps everything else.
//
// Spend outcomes (`pending`, `ok`, `failed_spent`) count; `failed_free` is
// an upstream refusal that never ran, so it does not.
import { DAY_WINDOW_S, MINUTE_WINDOW_S, retryAfter, SPEND_OUTCOMES, type Refusal } from './instant/limiter.js';
import { parseIso } from './time.js';

export interface CallLimits {
  perUserPerDay: number;
  globalPerDay: number;
  globalPerMinute: number;
}

export const DEFAULT_CALL_LIMITS: CallLimits = {
  perUserPerDay: 60,
  globalPerDay: 600,
  globalPerMinute: 10,
};

export const CALL_OUTCOMES = ['ok', 'failed_spent', 'failed_free'] as const;
export type CallOutcome = (typeof CALL_OUTCOMES)[number];

export interface CallRow {
  user_id: string;
  created_at: string | null;
  outcome: string;
}

export const USER_DAY_LIMIT = "You've used today's free AI allowance. It resets within a day, or add a personal API key on /settings/agent to keep going.";
export const GLOBAL_DAY_LIMIT = 'The free AI has reached its daily limit. Try again tomorrow, or add a personal API key on /settings/agent.';

export const GLOBAL_MINUTE_LIMIT = 'The free AI is busy right now. Try again in a minute.';

/** The per-minute breaker is contention, which passes; a day window is not. */
export const isContention = (r: Refusal): boolean => r.kind === 'busy' && r.retryAfterS !== null;

/** What a refusal tells the owner. */
export function refusalMessage(r: Refusal): string {
  if (r.kind === 'day') return USER_DAY_LIMIT;
  return isContention(r) ? GLOBAL_MINUTE_LIMIT : GLOBAL_DAY_LIMIT;
}

/**
 * The first window `rows` trips for one more call by `userId`, or null to
 * admit. `day` is the owner's own window; `busy` with a retry is the global
 * minute breaker, `busy` without one the global day breaker.
 */
export function checkCallWindows(rows: readonly CallRow[], req: { userId: string; at: Date }, limits: CallLimits = DEFAULT_CALL_LIMITS): Refusal | null {
  const now = req.at.getTime();
  const spend: { row: CallRow; t: number }[] = [];
  for (const row of rows) {
    if (!row.created_at || !(SPEND_OUTCOMES as readonly string[]).includes(row.outcome)) continue;
    let t: number;
    try {
      t = parseIso(row.created_at).getTime();
    } catch {
      continue;
    }
    if (t >= now - DAY_WINDOW_S * 1000) spend.push({ row, t });
  }

  const mine = spend.filter((s) => s.row.user_id === req.userId).sort((a, b) => a.t - b.t);
  if (mine.length >= limits.perUserPerDay) {
    const oldest = mine[mine.length - limits.perUserPerDay];
    return { kind: 'day', retryAfterS: retryAfter(req.at, oldest?.row.created_at ?? null, DAY_WINDOW_S) };
  }
  if (spend.filter((s) => s.t >= now - MINUTE_WINDOW_S * 1000).length >= limits.globalPerMinute) {
    return { kind: 'busy', retryAfterS: MINUTE_WINDOW_S };
  }
  if (spend.length >= limits.globalPerDay) return { kind: 'busy', retryAfterS: null };
  return null;
}
