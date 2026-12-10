import { EventEmitter } from 'node:events';

/**
 * In-process event bus feeding the Server-Sent-Events stream. One process = one bus; when the
 * API is scaled horizontally this is the single place to swap in PostgreSQL LISTEN/NOTIFY or Redis.
 */
export interface LiveEvent {
  type: 'measurement' | 'alert' | 'device' | 'notification';
  orgId: string;
  farmId?: string | null;   // used to filter events for users restricted to some farms
  userId?: string;          // set for user-targeted events (in-app notifications)
  [key: string]: unknown;
}

const emitter = new EventEmitter();
emitter.setMaxListeners(0);

export const publish = (event: LiveEvent) => emitter.emit('event', event);
export function subscribe(listener: (event: LiveEvent) => void): () => void {
  emitter.on('event', listener);
  return () => emitter.off('event', listener);
}
