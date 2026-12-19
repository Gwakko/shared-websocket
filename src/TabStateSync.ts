import './utils/disposable';
import { generateId } from './utils/id';
import { MessageBus } from './MessageBus';
import { BUS, busStateReply, WS_DEFAULTS } from './constants';
import type { Logger, SocketState, Unsubscribe } from './types';

/** Auth part of a snapshot: lets a late tab report `isAuthenticated` and re-login after a handover. */
export interface AuthSnapshot {
  authenticated: boolean;
  token?: string;
}

interface StateSnapshot {
  sync: Array<[string, unknown]>;
  auth?: AuthSnapshot;
  /** Connection state as the sharing tab last saw it from the leader. */
  connection?: SocketState;
}

export interface TabStateSyncDeps {
  bus: MessageBus;
  /** Current app-visible sync entries to share. */
  syncEntries: () => Array<[string, unknown]>;
  /** Apply one snapshot entry (store + notify `onSync` listeners). */
  applySync: (key: string, value: unknown) => void;
  /** Auth state to share, or `undefined` when there is nothing worth sharing. */
  exportAuth: () => AuthSnapshot | undefined;
  /** Apply a snapshot's auth state (no-op if this tab already learned it live). */
  applyAuth: (snapshot: AuthSnapshot) => void;
  /** Connection state to share, or `undefined` while there is nothing to report (closed/never connected). */
  exportConnection: () => SocketState | undefined;
  /** Adopt a snapshot's connection state (no-op if this tab already learned it live). */
  applyConnection: (state: SocketState) => void;
  log: Logger;
}

/**
 * Late-joiner bootstrap. Shared state (`sync()` values, auth state/token) only
 * travels as live broadcasts, so a tab opened AFTER those happened would start
 * empty: `getSync()` blank, `isAuthenticated === false`, and — worse — no token
 * to re-login with if it is later promoted to leader.
 *
 * On creation a tab publishes a snapshot request; any tab that has state answers
 * on a one-shot reply topic and the FIRST reply wins. Anything this tab received
 * live in the meantime is newer than the snapshot and is never overwritten.
 * Every tab also answers other tabs' requests (all tabs hold the same state, so
 * no leader is needed — and none may exist yet).
 */
export class TabStateSync implements Disposable {
  private cleanups: Unsubscribe[] = [];
  private timer: ReturnType<typeof setTimeout> | null = null;
  /** Keys that arrived live since the request went out — they beat the snapshot. */
  private readonly touched = new Set<string>();
  private pending = false;

  constructor(private readonly deps: TabStateSyncDeps) {
    this.cleanups.push(
      deps.bus.subscribe<{ replyId: string }>(BUS.STATE_REQUEST, (req) => {
        const sync = deps.syncEntries();
        const auth = deps.exportAuth();
        const connection = deps.exportConnection();
        if (sync.length === 0 && !auth && !connection) return; // nothing to tell the newcomer
        const snapshot: StateSnapshot = {
          sync,
          ...(auth ? { auth } : {}),
          ...(connection ? { connection } : {}),
        };
        deps.bus.publish(busStateReply(req.replyId), snapshot);
      }),
    );
  }

  /** A sync key just arrived via a live broadcast — keep it over any snapshot value. */
  noteLiveSync(key: string): void {
    if (this.pending) this.touched.add(key);
  }

  /** Ask the other tabs for their state. Call once, after listeners are wired. */
  request(timeoutMs: number = WS_DEFAULTS.STATE_SNAPSHOT_TIMEOUT): void {
    const replyId = generateId();
    this.pending = true;
    const finish = () => {
      this.pending = false;
      this.touched.clear();
      unsub();
      if (this.timer) clearTimeout(this.timer);
      this.timer = null;
    };
    const unsub = this.deps.bus.subscribe<StateSnapshot>(busStateReply(replyId), (snap) => {
      if (!this.pending) return;
      for (const [key, value] of snap.sync ?? []) {
        if (!this.touched.has(key)) this.deps.applySync(key, value);
      }
      if (snap.auth) this.deps.applyAuth(snap.auth);
      if (snap.connection) this.deps.applyConnection(snap.connection);
      this.deps.log.debug('[SharedWS] applied state snapshot from another tab', { keys: snap.sync?.length ?? 0 });
      finish(); // first reply wins
    });
    this.cleanups.push(unsub);
    this.deps.bus.publish(BUS.STATE_REQUEST, { replyId });
    this.timer = setTimeout(finish, timeoutMs);
  }

  [Symbol.dispose](): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.pending = false;
    for (const unsub of this.cleanups) unsub();
    this.cleanups = [];
    this.touched.clear();
  }
}
