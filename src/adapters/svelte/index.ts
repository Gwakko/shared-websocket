// Svelte adapter — framework-free stores for SharedWebSocket.
//
// These implement Svelte's store contract (`subscribe(run) → unsubscribe`, plus
// `set` for writable ones), so they work with `$store` syntax in Svelte 3/4/5
// WITHOUT importing svelte. Each store attaches its socket listeners on the
// first subscriber and detaches on the last, so unused stores cost nothing.
import type { SharedWebSocket } from '../../SharedWebSocket';
import type { SocketState, TabRole, Unsubscribe } from '../../types';

export interface Readable<T> {
  subscribe(run: (value: T) => void): Unsubscribe;
}

export interface Writable<T> extends Readable<T> {
  set(value: T): void;
  update(fn: (value: T) => T): void;
}

/** Minimal store: `start` runs on first subscriber and returns its cleanup. */
function createStore<T>(
  initial: () => T,
  start: (set: (value: T) => void) => Unsubscribe,
): Readable<T> & { _set(value: T): void; _get(): T } {
  let value = initial();
  const subs = new Set<(v: T) => void>();
  let stop: Unsubscribe | null = null;
  const set = (v: T) => {
    value = v;
    for (const fn of [...subs]) fn(v);
  };
  return {
    subscribe(run) {
      if (subs.size === 0) {
        value = initial();
        stop = start(set);
      }
      subs.add(run);
      run(value);
      return () => {
        if (!subs.delete(run)) return;
        if (subs.size === 0) {
          stop?.();
          stop = null;
        }
      };
    },
    _set: set,
    _get: () => value,
  };
}

/**
 * Latest value of a server event, shared across tabs. `undefined` until the
 * first event arrives (or `initial`).
 *
 * @example
 * const price = socketEvent<Tick>(ws, 'tick');   // {$price?.value}
 */
export function socketEvent<T>(ws: SharedWebSocket, event: string, initial?: T): Readable<T | undefined> {
  return createStore<T | undefined>(
    () => initial,
    (set) => ws.on(event, (data) => set(data as T)),
  );
}

export interface SocketStatus {
  connected: boolean;
  state: SocketState;
  tabRole: TabRole;
  isAuthenticated: boolean;
}

/** Connection state, tab role and auth state, updated from socket events (no polling). */
export function socketStatus(ws: SharedWebSocket): Readable<SocketStatus> {
  const read = (): SocketStatus => ({
    connected: ws.connected,
    state: ws.connectionState,
    tabRole: ws.tabRole,
    isAuthenticated: ws.isAuthenticated,
  });
  return createStore<SocketStatus>(read, (set) => {
    const refresh = () => set(read());
    const unsubs = [
      ws.onConnect(refresh),
      ws.onDisconnect(refresh),
      ws.onReconnecting(refresh),
      ws.onReconnectFailed(refresh),
      ws.onLeaderChange(refresh),
      ws.onAuthChange(refresh),
    ];
    refresh();
    // Safety net for transitions without an event (e.g. 'connecting').
    const interval = setInterval(refresh, 1000);
    return () => {
      clearInterval(interval);
      unsubs.forEach((u) => u());
    };
  });
}

/**
 * Two-way state synced across tabs: `set` on any tab updates every tab's store.
 *
 * @example
 * const cart = socketSync<Cart>(ws, 'cart', { items: [] });
 * cart.set({ items: [1] });       // or: $cart = { items: [1] }
 */
export function socketSync<T>(ws: SharedWebSocket, key: string, initial: T): Writable<T> {
  const store = createStore<T>(
    () => ws.getSync<T>(key) ?? initial,
    // `undefined` means the key was removed with unsync(): fall back to `initial`.
    (set) => ws.onSync<T | undefined>(key, (v) => set(v === undefined ? initial : v)),
  );
  return {
    subscribe: store.subscribe,
    set(value) {
      ws.sync(key, value);
    },
    update(fn) {
      ws.sync(key, fn(ws.getSync<T>(key) ?? initial));
    },
  };
}
