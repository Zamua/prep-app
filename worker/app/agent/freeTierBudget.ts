// The shared free tier's budget outside the instant endpoint. Every call the
// shared credential funds for a signed-in owner takes a row in the global
// ledger first, and a start the budget would refuse is refused before it
// books a job. The windows are the domain's (domain/freeTierBudget.ts).
import { AppError } from '../errors.js';
import { isContention, refusalMessage } from '../../domain/freeTierBudget.js';
import type { Refusal } from '../../domain/instant/limiter.js';
import { isoUtc } from '../../domain/time.js';
import { AgentBudgetExhausted, AgentBusy, AgentTimeout, type AgentPort, type AgentRequest, type FreeTierLedger } from '../ports.js';

/** The ledger could not be asked: fail closed, as contention. */
export const LEDGER_UNREACHABLE = 'The free AI is busy right now. Try again in a few minutes.';

/** One owner's view of the global ledger. */
export interface FreeTierAllowance {
  owner: string;
  ledger: FreeTierLedger;
  now(): Date;
}

/** Raised when the budget refuses. A day window is the owner's to wait out
 * or to lift with a key; the minute breaker is contention. */
export function refusalError(r: Refusal): AgentBudgetExhausted | AgentBusy {
  return isContention(r) ? new AgentBusy(refusalMessage(r)) : new AgentBudgetExhausted(refusalMessage(r));
}

/** Throws when one more call by this owner would be refused. Reads only. */
export async function requireAllowance(allowance: FreeTierAllowance): Promise<void> {
  let refusal: Refusal | null;
  try {
    refusal = await allowance.ledger.checkCall({ userId: allowance.owner, at: isoUtc(allowance.now()) });
  } catch {
    throw new AgentBusy(LEDGER_UNREACHABLE);
  }
  if (refusal) throw refusalError(refusal);
}

/** `agent` behind the ledger: reserve, call, then record what the call cost. */
export class MeteredAgent implements AgentPort {
  constructor(
    private readonly agent: AgentPort,
    private readonly allowance: FreeTierAllowance,
    private readonly site: string,
  ) {}

  async complete(request: AgentRequest): Promise<string> {
    const { ledger, owner } = this.allowance;
    let gate;
    try {
      gate = await ledger.reserveCall({ userId: owner, site: this.site, at: isoUtc(this.allowance.now()) });
    } catch {
      throw new AgentBusy(LEDGER_UNREACHABLE);
    }
    if ('refusal' in gate) throw refusalError(gate.refusal);
    const id = gate.reservation.id;
    try {
      const text = await this.agent.complete(request);
      await settle(ledger, id, 'ok');
      return text;
    } catch (e) {
      // A busy refusal never reached the model; a timeout did.
      await settle(ledger, id, e instanceof AgentBusy && !(e instanceof AgentTimeout) ? 'failed_free' : 'failed_spent');
      throw e;
    }
  }
}

/** Settling never changes the answer: an unsettled row stays `pending`,
 * which already counts as spend. */
async function settle(ledger: FreeTierLedger, id: number, outcome: 'ok' | 'failed_spent' | 'failed_free'): Promise<void> {
  try {
    await ledger.resolveCall(id, outcome);
  } catch {
    // fail closed
  }
}

/** A failed job start as the page answers it: the budget's refusal is the
 * owner's to read, as a 429; anything else is the start breaking. */
export function startError(e: unknown, what: string): AppError {
  if (e instanceof AgentBudgetExhausted || e instanceof AgentBusy) return new AppError(429, e.message);
  return new AppError(500, `${what}: ${e instanceof Error ? e.message : String(e)}`);
}
