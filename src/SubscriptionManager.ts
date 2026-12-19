import { callAll } from './utils/safe';
import './utils/disposable';
import { reportHandlerError } from './utils/safe';
import type { EventHandler, StreamOptions, Unsubscribe } from './types';

export class SubscriptionManager implements Disposable {
  private handlers = new Map<string, Set<EventHandler>>();
  /**
   * Last payload per event, for `getLastMessage`. Bounded: event names can be
   * high-cardinality (ids in the name), and an unbounded map would pin every
   * payload ever received. Least-recently-emitted entries are evicted first.
   */
  private lastMessages = new Map<string, unknown>();
  private static readonly MAX_LAST_MESSAGES = 1000;
  /** once() wrapper → the caller's original handler, so `off(event, original)` can find it. */
  private readonly onceOriginals = new WeakMap<EventHandler, EventHandler>();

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
    this.onceOriginals.set(wrapper, handler);
    const unsub = this.on(event, wrapper);
    return unsub;
  }

  off(event: string, handler?: EventHandler): void {
    if (handler) {
      const set = this.handlers.get(event);
      if (!set) return;
      set.delete(handler);
      // Also drop once() registrations made with this handler.
      for (const fn of [...set]) {
        if (this.onceOriginals.get(fn) === handler) set.delete(fn);
      }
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

  /**
   * Async iterator over an event. Validates `options` eagerly (at call time,
   * not on the first `next()`), then delegates to the lazy generator.
   */
  stream(event: string, signal?: AbortSignal, options?: StreamOptions): AsyncGenerator<unknown> {
    const maxQueue = options?.maxQueue;
    if (maxQueue !== undefined && (!Number.isInteger(maxQueue) || maxQueue < 1)) {
      throw new RangeError(`stream: maxQueue must be a positive integer, got ${String(maxQueue)}`);
    }
    const overflow = options?.overflow ?? 'drop-oldest';
    if (overflow !== 'drop-oldest' && overflow !== 'drop-newest') {
      throw new RangeError(`stream: overflow must be 'drop-oldest' or 'drop-newest', got ${String(overflow)}`);
    }
    const onOverflow = options?.onOverflow;
    if (onOverflow !== undefined && typeof onOverflow !== 'function') {
      throw new TypeError('stream: onOverflow must be a function');
    }
    return this.streamImpl(event, signal, maxQueue ?? Infinity, overflow, onOverflow);
  }

  private async *streamImpl(
    event: string,
    signal: AbortSignal | undefined,
    maxQueue: number,
    overflow: 'drop-oldest' | 'drop-newest',
    onOverflow: ((dropped: unknown) => void) | undefined,
  ): AsyncGenerator<unknown> {
    // Already aborted: nothing to wait for (the 'abort' event would never fire
    // again, so the loop below would block forever).
    if (signal?.aborted) return;
    const queue: unknown[] = [];
    let resolve: (() => void) | null = null;
    let done = false;

    const unsub = this.on(event, (data) => {
      if (queue.length >= maxQueue) {
        // drop-newest: discard the incoming event; drop-oldest: evict the head
        // to make room for the fresh one.
        const dropped = overflow === 'drop-newest' ? data : queue.shift();
        if (onOverflow) {
          try { onOverflow(dropped); } catch (err) { reportHandlerError(err); }
        }
        if (overflow === 'drop-newest') return;
      }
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
