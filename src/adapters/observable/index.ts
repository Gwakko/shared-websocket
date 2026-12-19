// Observable adapter — RxJS/TC39-observable-compatible streams for SharedWebSocket.
//
// Dependency-free: the returned objects implement `subscribe(observer | next)`
// returning `{ unsubscribe }` and the interop symbol, so they work with
// Angular's `async` pipe, `toSignal()`, RxJS `from()`, and Solid's `from()`
// without importing any of those libraries. Listeners attach on the first
// subscriber and detach on the last, like the Svelte stores they wrap.
import type { SharedWebSocket } from '../../SharedWebSocket';
import { socketEvent, socketStatus, socketSync, type Readable, type SocketStatus } from '../svelte';

export type { SocketStatus };

export interface Subscription {
  unsubscribe(): void;
  readonly closed: boolean;
}

export interface Observer<T> {
  next?: (value: T) => void;
  error?: (err: unknown) => void;
  complete?: () => void;
}

export interface Observable<T> {
  subscribe(observerOrNext?: Observer<T> | ((value: T) => void)): Subscription;
}

// RxJS looks for `Symbol.observable` or the string '@@observable'.
const SYMBOL_OBSERVABLE: symbol | string =
  (typeof Symbol === 'function' && (Symbol as unknown as { observable?: symbol }).observable) || '@@observable';

/** Wrap a store-contract readable as an observable. */
export function toObservable<T>(store: Readable<T>): Observable<T> {
  const obs = {
    subscribe(observerOrNext?: Observer<T> | ((value: T) => void)): Subscription {
      const next = typeof observerOrNext === 'function' ? observerOrNext : observerOrNext?.next?.bind(observerOrNext);
      let closed = false;
      const off = store.subscribe((v) => {
        if (!closed) next?.(v);
      });
      return {
        unsubscribe() {
          if (closed) return;
          closed = true;
          off();
        },
        get closed() {
          return closed;
        },
      };
    },
    [SYMBOL_OBSERVABLE as symbol]() {
      return obs;
    },
  };
  return obs as Observable<T>;
}

/** Latest value of a server event (emits `initial` / nothing until the first event). */
export function eventStream<T>(ws: SharedWebSocket, event: string, initial?: T): Observable<T | undefined> {
  return toObservable(socketEvent<T>(ws, event, initial));
}

/** Connection state, tab role and auth state. Emits the current status on subscribe. */
export function statusStream(ws: SharedWebSocket): Observable<SocketStatus> {
  return toObservable(socketStatus(ws));
}

/** Two-way synced state: subscribe for values, `next()` / `set()` to publish to all tabs. */
export function syncStream<T>(
  ws: SharedWebSocket,
  key: string,
  initial: T,
): Observable<T> & { next(value: T): void; set(value: T): void } {
  const store = socketSync<T>(ws, key, initial);
  return Object.assign(toObservable(store), {
    next: (value: T) => store.set(value),
    set: (value: T) => store.set(value),
  });
}
