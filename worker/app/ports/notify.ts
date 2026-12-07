// The notification log and web push.
import type { NotificationLogEntry, NotificationSource, PushSubscription } from '../entities.js';

export interface NotifyRepo {
  append(entry: { title: string; body: string; url: string; source: NotificationSource }): number;
  listRecent(limit?: number): NotificationLogEntry[];
  countUnseen(): number;
  markAllSeen(): void;
}

export interface PushSubRepo {
  upsert(endpoint: string, p256dh: string, auth: string): void;
  list(): PushSubscription[];
  count(): number;
  deleteByEndpoint(endpoint: string): void;
}

export type PushOutcome = 'ok' | 'gone' | 'fail';

export interface WebPush {
  send(subscription: PushSubscription, payload: string): Promise<PushOutcome>;
}
