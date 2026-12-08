// The user's own scheduler: what one fire does, and when the next one lands.
import type { UserRepos } from '../../../app/ports.js';
import { canGenerate, nextWakeAt, runWake, type WakeDeps } from '../../../app/notify/wake.js';
import type { Composition } from '../../compose.js';
import type { ReadCachedStorage } from '../../storage.js';

/** A wake is never asked for the past: a due-now alarm lands just after now. */
const ALARM_FLOOR_MS = 1;

/**
 * How soon a plan that is still due after a whole pass may come back. A task
 * that throws leaves its stamp unwritten, and one whose effect is a job the
 * deck is still waiting on cannot stamp anything yet; either way the retry
 * belongs a few minutes out, not on the next millisecond, or a deck that
 * cannot progress spins the alarm. A wake already in the future is
 * untouched.
 */
export const TICK_MS = 300_000;

export interface AlarmHost {
  c: Composition;
  storage: ReadCachedStorage;
}

/**
 * One activation: the digest, when-ready, each trivia deck's refill and
 * notification, and the 24h prune. Every task's guard is a stamp it writes,
 * so a duplicate fire costs a read.
 */
export async function fire(host: AlarmHost, repos: UserRepos): Promise<void> {
  if (host.c.parked || repos.tombstone.get()) {
    await host.storage.deleteAlarm();
    return;
  }
  const owner = repos.prefs.get()?.login ?? '';
  const report = await runWake(wakeDeps(host.c, repos, owner));
  if (report.failed.length) console.warn(`wake for ${owner}: ${report.failed.join('; ')}`);
  await ensure(host, repos, TICK_MS);
}

/** One shape for the arm and the run, so the two cannot answer differently. */
function wakeDeps(c: Composition, repos: UserRepos, owner: string): WakeDeps {
  return {
    repos,
    webPush: c.webPush,
    vapidPublicKey: c.vapidPublicKey,
    runner: c.runner({ owner, repos }),
    clock: c.clock,
    freeTierConfigured: c.freeTierConfigured,
    jobsEnabled: c.jobsEnabled,
  };
}

/**
 * Derived from the rows and nothing else, at the end of every write and in
 * the constructor, so an eviction, a node restart and a duplicate fire all
 * converge. `stillDue` is the gap a plan that has not moved forward waits
 * out; a wake the plan puts in the future is armed as asked either way.
 */
export async function ensure({ c, storage }: AlarmHost, repos: UserRepos, stillDue = ALARM_FLOOR_MS): Promise<void> {
  const current = await storage.getAlarm();
  const wake = repos.tombstone.get() || !c.periodicWork ? null : nextWakeAt(repos, c.clock, canGenerate({ repos, freeTierConfigured: c.freeTierConfigured, jobsEnabled: c.jobsEnabled }));
  if (wake === null) {
    if (current !== null) await storage.deleteAlarm();
    return;
  }
  const now = c.clock.now().getTime();
  const wanted = new Date(wake).getTime();
  const target = wanted <= now ? now + stillDue : Math.max(wanted, now + ALARM_FLOOR_MS);
  if (current !== target) await storage.setAlarm(target);
}
