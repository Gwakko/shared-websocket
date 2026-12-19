import { callAll } from './utils/safe';
import './utils/disposable';
import type { EventHandler, Unsubscribe } from './types';

export class SubscriptionManager implements Disposable {
  private handlers = new Map<string, Set<EventHandler>>();
  /**
   * Last payload per event, for `getLastMessage`. Bounded: event names can be
   * high-cardinality (ids in the name), and an unbounded map would pin every
   * payload ever received. Least-recently-emitted entries are evicted first.
   */
  private lastMessages = new Map<string, unknown>();
  private static readonly MAX_LAST_MESSAGES = 1000;

  on(event: string, handler: EventHandler): Unsubscribe {
    let set = this.handlers.get(event);
    if (!set) {
      set = new Set();
      this.handlers.set(event, set);
    }
    set.add(handler);
    return () => set!.delete(handler);
  }

  once(event: string, handler: EventHandler): Unsubscribe {
    const wrapper: EventHandler = (data, raw) => {
      unsub();
      handler(data, raw);
    };
    const unsub = this.on(event, wrapper);
    return unsub;
  }

  off(event: string, handler?: EventHandler): void {
    if (handler) {
      this.handlers.get(event)?.delete(handler);
    } else {
      this.handlers.delete(event);
    }
  }

  emit(event: string, data: unknown, raw?: unknown): void {
    this.lastMessages.delete(event); // re-insert → most recent last
    this.lastMessages.set(event, data);
    if (this.lastMessages.size > SubscriptionManager.MAX_LAST_MESSAGES) {
      const oldest = this.lastMessages.keys().next().value;
      if (oldest !== undefined) this.lastMessages.delete(oldest);
    }
    const set = this.handlers.get(event);
    if (set) callAll(set, data, raw);
  }

  getLastMessage(event: string): unknown | undefined {
    return this.lastMessages.get(event);
  }

  async *stream(event: string, signal?: AbortSignal): AsyncGenerator<unknown> {
    // Already aborted: nothing to wait for (the 'abort' event would never fire
    // again, so the loop below would block forever).
    if (signal?.aborted) return;
    const queue: unknown[] = [];
    let resolve: (() => void) | null = null;
    let done = false;

    const unsub = this.on(event, (data) => {
      queue.push(data);
      resolve?.();
    });

    const onAbort = () => {
      done = true;
      resolve?.();
    };
    signal?.addEventListener('abort', onAbort);

    try {
      while (!done) {
        if (queue.length > 0) {
          yield queue.shift()!;
        } else {
          await new Promise<void>((r) => { resolve = r; });
          resolve = null;
        }
      }
    } finally {
      unsub();
      signal?.removeEventListener('abort', onAbort);
    }
  }

  offAll(): void {
    this.handlers.clear();
    this.lastMessages.clear();
  }

  [Symbol.dispose](): void {
    this.offAll();
  }
}
