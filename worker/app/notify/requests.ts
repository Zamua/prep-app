// The push-subscription bodies, parsed once at the route edge.
import { detail, Refused } from '../http.js';
import { isRecord } from '../../domain/records.js';

export interface Subscription {
  endpoint: string;
  p256dh: string;
  auth: string;
}

const text = (v: unknown): string => (typeof v === 'string' ? v : '');

export function parseSubscription(body: unknown): Subscription {
  if (!isRecord(body) || !('endpoint' in body)) throw new Refused(detail(400, 'bad subscription payload'));
  const keys = isRecord(body['keys']) ? body['keys'] : {};
  const sub = { endpoint: text(body['endpoint']), p256dh: text(keys['p256dh']), auth: text(keys['auth']) };
  if (!sub.endpoint || !sub.p256dh || !sub.auth) throw new Refused(detail(400, 'subscription missing endpoint/keys.p256dh/keys.auth'));
  return sub;
}

export function parseEndpoint(body: unknown): string {
  const endpoint = isRecord(body) ? text(body['endpoint']) : '';
  if (!endpoint) throw new Refused(detail(400, 'missing endpoint'));
  return endpoint;
}
