// The notify surface and the push fanout. Delivery itself is the `WebPush`
// port; this layer decides what is sent and what is recorded.
import type { NotificationSource } from '../entities.js';
import { DEFAULT_NOTIFICATION_PREFS } from '../entities.js';
import { detail, json, type ApiResult } from '../http.js';
import { page, type ViewResult } from '../pageResult.js';
import type { UserRepos, WebPush } from '../ports.js';
import { PrefsInvalid, validatePrefs } from './prefs.js';
import type { Subscription } from './requests.js';
import { isRecord } from '../../domain/records.js';

export interface NotifyDeps {
  repos: UserRepos;
  webPush: WebPush;
  vapidPublicKey: string;
}

export const LOG_LIMIT = 50;

/** Opening the page IS the "I saw these" gesture. */
export function notificationLog(deps: NotifyDeps): ViewResult {
  const entries = deps.repos.notify.listRecent(LOG_LIMIT);
  deps.repos.notify.markAllSeen();
  return page('notify/log.html', { entries });
}

export function notifySettings(deps: NotifyDeps): ViewResult {
  return page('notify_settings.html', {
    prefs: deps.repos.prefs.getNotificationPrefs(),
    devices: deps.repos.pushSubs.count(),
    vapid_key: deps.vapidPublicKey,
  });
}

/** Merge over the stored prefs so the scheduler-only fields survive. */
export function savePrefs(deps: NotifyDeps, body: unknown): ApiResult {
  if (!isRecord(body)) return detail(400, 'expected an object');
  const existing = deps.repos.prefs.getNotificationPrefs();
  const merged: Record<string, unknown> = { ...DEFAULT_NOTIFICATION_PREFS, ...existing, ...body };
  // Scheduler-managed state stays untouched even when the client sends it.
  merged['last_digest_date'] = existing.last_digest_date;
  merged['last_when_ready_at'] = existing.last_when_ready_at;
  let prefs;
  try {
    prefs = validatePrefs(merged);
  } catch (e) {
    if (e instanceof PrefsInvalid) return detail(422, e.errors);
    throw e;
  }
  deps.repos.prefs.setNotificationPrefs(prefs);
  return json({ ok: true, prefs });
}

export function subscribe(deps: NotifyDeps, sub: Subscription): ApiResult {
  deps.repos.pushSubs.upsert(sub.endpoint, sub.p256dh, sub.auth);
  return json({ ok: true });
}

/** The endpoint is the natural key: it can only belong to one user. */
export function unsubscribe(deps: NotifyDeps, endpoint: string): ApiResult {
  deps.repos.pushSubs.deleteByEndpoint(endpoint);
  return json({ ok: true });
}

export interface FanoutCounts {
  sent: number;
  failed: number;
  pruned: number;
}

/**
 * Push to every device the user has subscribed, pruning the ones the push
 * service rejects. The log row is appended before delivery so a failure
 * still leaves a record of what was attempted.
 */
export async function sendToUser(
  deps: NotifyDeps,
  message: { title: string; body: string; url?: string | null; source?: NotificationSource; tag?: string | null },
): Promise<FanoutCounts> {
  const url = message.url || '/';
  const payload: Record<string, unknown> = { title: message.title, body: message.body, url };
  if (message.tag) payload['tag'] = message.tag;
  deps.repos.notify.append({ title: message.title, body: message.body, url, source: message.source ?? 'manual' });
  const body = JSON.stringify(payload);
  let sent = 0;
  let failed = 0;
  let pruned = 0;
  for (const sub of deps.repos.pushSubs.list()) {
    const outcome = await deps.webPush.send(sub, body);
    if (outcome === 'ok') sent++;
    else if (outcome === 'gone') {
      deps.repos.pushSubs.deleteByEndpoint(sub.endpoint);
      pruned++;
    } else failed++;
  }
  return { sent, failed, pruned };
}

export async function sendTest(deps: NotifyDeps): Promise<ApiResult> {
  return json(
    await sendToUser(deps, {
      title: 'Prep \u2014 test push',
      body: 'If you can read this, notifications are working on this device.',
      url: '/notify',
    }),
  );
}
