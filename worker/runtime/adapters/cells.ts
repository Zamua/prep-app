// The global cells and the user cells as ports over their namespace
// stubs. A cell is unreachable for a few seconds after a node restart, so
// idempotent calls retry with backoff; the one non-idempotent call does not.
import type { Directory, FreeTierLedger, JobCellRpc, JobCells, Limiter, UserCellRpc, UserCells } from '../../app/ports.js';
import { RowCapReached } from '../../domain/limits.js';
import { ChunkRejected } from '../../domain/migrate.js';
import { UnknownTable } from '../storage.js';

export const GLOBAL = 'global';

export interface RetryPolicy {
  attempts: number;
  baseMs: number;
  sleep(ms: number): Promise<void>;
}

/** Five tries over roughly eight seconds: the restart window measured in spike 6. */
export const DEFAULT_RETRY: RetryPolicy = { attempts: 5, baseMs: 250, sleep: (ms) => new Promise((r) => setTimeout(r, ms)) };

/** No inline retry: for a caller that already retries through persisted rows.
 * Sleeping inside the RPC there would hold the cell for seconds and repeat
 * work the ledger is about to schedule anyway. */
export const NO_RETRY: RetryPolicy = { attempts: 1, baseMs: 0, sleep: async () => {} };

/** The class behind this binding has no such method: a deploy mismatch, not
 * a cell out of reach. */
export class NoRpcMethod extends TypeError {}

/**
 * A decision the cell reached, not a cell that could not be reached. Calling
 * again repeats the decision, so the caller would pay the whole backoff for
 * an answer it already has. Errors with no class behind them stay retryable:
 * a wrong guess there costs one wasted call, the wrong guess the other way
 * costs a lost write.
 */
function decided(e: unknown): boolean {
  return e instanceof RowCapReached || e instanceof NoRpcMethod || e instanceof ChunkRejected || e instanceof UnknownTable;
}

export async function retrying<T>(fn: () => Promise<T>, policy: RetryPolicy = DEFAULT_RETRY): Promise<T> {
  let delay = policy.baseMs;
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (e) {
      if (attempt >= policy.attempts || decided(e)) throw e;
      await policy.sleep(delay);
      delay *= 2;
    }
  }
}

/** Every method of the stub behind the retry, except the names in `direct`;
 * the stub itself is fetched per call, so nothing reaches a namespace at
 * composition time. */
function lazy<T extends object>(stub: () => object, policy: RetryPolicy, direct: ReadonlySet<string>): T {
  return new Proxy({} as T, {
    get(_target, prop) {
      const name = String(prop);
      return (...args: unknown[]) => {
        const call = async () => {
          const target = stub() as Record<string, (...a: unknown[]) => Promise<unknown>>;
          if (typeof target[name] !== 'function') throw new NoRpcMethod(`no rpc method ${name}`);
          // Called as a member: on a Workers stub every member is an RPC
          // proxy, so `.apply` would be a remote call to a method named apply.
          try {
            return await target[name](...args);
          } catch (e) {
            // A Workers stub answers every name, so a missing method only
            // shows when it is called.
            if (e instanceof TypeError && /does not implement the method/.test(e.message)) throw new NoRpcMethod(e.message);
            throw e;
          }
        };
        return direct.has(name) ? call() : retrying(call, policy);
      };
    },
  });
}

const NONE: ReadonlySet<string> = new Set();

export function namespaceDirectory(ns: DurableObjectNamespace, policy: RetryPolicy = DEFAULT_RETRY): Directory {
  return lazy<Directory>(() => ns.get(ns.idFromName(GLOBAL)), policy, NONE);
}

export function namespaceLimiter(ns: DurableObjectNamespace, policy: RetryPolicy = DEFAULT_RETRY): Limiter {
  return lazy<Limiter>(() => ns.get(ns.idFromName(GLOBAL)), policy, NONE);
}

/** The same global cell, seen as the free tier's call budget. A retried
 * reservation can only over-count, which fails closed. */
export function namespaceFreeTierLedger(ns: DurableObjectNamespace, policy: RetryPolicy = DEFAULT_RETRY): FreeTierLedger {
  return lazy<FreeTierLedger>(() => ns.get(ns.idFromName(GLOBAL)), policy, NONE);
}

const NOT_IDEMPOTENT: ReadonlySet<string> = new Set(['createInstantDeck']);

/** Every JobCell method is idempotent: a start re-inserts nothing, a signal
 * resolves a gate that is already resolved into a no-op, and a terminate on a
 * terminal job returns. So all of them retry through the restart window. */
export function namespaceJobs(ns: DurableObjectNamespace, policy: RetryPolicy = DEFAULT_RETRY): JobCells {
  return {
    cell: (id: string) => lazy<JobCellRpc>(() => ns.get(ns.idFromName(id)), policy, NONE),
  };
}

export function namespaceUserCells(ns: DurableObjectNamespace, policy: RetryPolicy = DEFAULT_RETRY): UserCells {
  return {
    cell: (id: string) => lazy<UserCellRpc>(() => ns.get(ns.idFromName(id)), policy, NOT_IDEMPOTENT),
  };
}
