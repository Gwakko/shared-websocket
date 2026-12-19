import './utils/disposable';
import { MessageBus } from './MessageBus';
import { SubscriptionManager } from './SubscriptionManager';
import { BUS, LIFECYCLE } from './constants';
import type { Channel, EventHandler, FrameKind, FramePayload, Logger, Unsubscribe } from './types';

/** Everything AuthManager needs from its owner, injected to keep it decoupled. */
export interface AuthManagerDeps {
  bus: MessageBus;
  subs: SubscriptionManager;
  isLeader: () => boolean;
  /** Current leader socket state, or undefined when this tab holds no socket. */
  socketState: () => string | undefined;
  /** Force a reconnect of the leader socket. */
  reconnect: () => void;
  /** Route an outgoing frame (leader transmits; follower forwards via bus). */
  dispatch: (kind: FrameKind, payload: FramePayload) => void;
  /** Leave a topic subscription (SharedWebSocket.unsubscribe). */
  unsubscribeTopic: (topic: string) => void;
  /**
   * Called whenever this tab learns whether credentials exist: `false` on
   * deauthenticate / remote logout / server revocation, `true` on authenticate /
   * remote login / an adopted snapshot. The owner uses it to switch the socket
   * between guest mode (no connect-time token) and normal mode.
   */
  onCredentials?: (present: boolean) => void;
  /** Server event that signals auth was revoked (proto.authRevoked). */
  authRevokedEvent: string;
  /** Token provider for periodic refresh (options.refresh ?? options.auth). */
  refresh?: () => string | Promise<string>;
  /** Refresh interval in ms; disabled when unset or <= 0. */
  refreshInterval?: number;
  log: Logger;
}

/**
 * Owns runtime authentication: login/logout, cross-tab auth-state sync, the
 * leader-only token refresh timer, re-auth on reconnect, server-revocation
 * handling, and the auth-scoped channel/topic sets that auto-leave on logout.
 *
 * Extracted from SharedWebSocket so this cross-cutting concern is one unit.
 * It still leans on the owner for the things it can't own alone (the socket,
 * the dispatch pipeline, topic teardown) via the injected deps.
 */
export class AuthManager implements Disposable {
  private _isAuthenticated = false;
  /**
   * Current runtime token. Private on purpose: it is NOT in the app-visible sync
   * store. It is fanned out to the other tabs (BUS.AUTH_TOKEN) only so a tab
   * promoted to leader can re-login.
   */
  private token: string | undefined;
  /**
   * True once this tab learned its auth state from a live event (own call, a
   * remote broadcast, or revocation). A late-joiner snapshot is older than that
   * and must not overwrite it.
   */
  private stateTouched = false;
  /** Auth-scoped channels — auto-left on deauth/revocation. */
  private readonly authChannels = new Map<string, Channel>();
  /** Auth-scoped topics — auto-unsubscribed on deauth/revocation. */
  private readonly authTopics = new Set<string>();
  private refreshTimer: ReturnType<typeof setTimeout> | null = null;
  /** Wall-clock time of the last token refresh — drives the catch-up check. */
  private lastRefreshAt = 0;
  /** Guards against overlapping refreshes (interval tick vs. catch-up). */
  private refreshing = false;
  /** True when the refresh loop is not running (not leader / stopped / disposed). */
  private refreshStopped = true;
  private cleanups: Unsubscribe[] = [];

  constructor(private readonly deps: AuthManagerDeps) {
    // Token fan-out from whichever tab called authenticate()/deauthenticate().
    this.cleanups.push(
      this.deps.bus.subscribe<{ token?: string }>(BUS.AUTH_TOKEN, (msg) => {
        this.stateTouched = true;
        this.token = msg.token;
      }),
    );

    // A follower that (re-)authenticated hints the leader — no token in the hint,
    // the leader already has it via BUS.AUTH_TOKEN (ordered before this message).
    // If the leader's socket had given up (auth-failure close code) restart it;
    // reauthenticate() then logs in on connect. Otherwise log in on the live socket.
    this.cleanups.push(
      this.deps.bus.subscribe<void>(BUS.AUTH_RESUME, () => {
        if (!this.deps.isLeader()) return;
        if (this.deps.socketState() === 'failed') {
          this.deps.log.info('[SharedWS] resume requested after auth — reconnecting failed socket');
          this.deps.reconnect();
        } else if (this.token) {
          this.deps.dispatch('auth-login', { data: this.token });
        }
      }),
    );

    // Server-initiated auth revocation — tear down auth-scoped subscriptions.
    this.cleanups.push(
      this.deps.subs.on(this.deps.authRevokedEvent, () => {
        this.leaveAuthSubscriptions();
        this._isAuthenticated = false;
        this.clearCredentials();
        this.deps.subs.emit(LIFECYCLE.AUTH, false);
        this.deps.log.warn('[SharedWS] auth revoked by server');
      }),
    );
  }

  get isAuthenticated(): boolean {
    return this._isAuthenticated;
  }

  /** Track an auth-scoped channel so it auto-leaves on deauth/revocation. */
  registerAuthChannel(name: string, ch: Channel): void {
    this.authChannels.set(name, ch);
  }

  unregisterAuthChannel(name: string): void {
    this.authChannels.delete(name);
  }

  registerAuthTopic(topic: string): void {
    this.authTopics.add(topic);
  }

  unregisterAuthTopic(topic: string): void {
    this.authTopics.delete(topic);
  }

  onAuthChange(fn: (authenticated: boolean) => void): Unsubscribe {
    return this.deps.subs.on(LIFECYCLE.AUTH, fn as EventHandler);
  }

  /**
   * Authenticate on the existing connection: sync the token to all tabs and
   * send the auth-login frame. If the leader socket had failed (e.g. expired
   * creds), the fresh token restarts it.
   */
  authenticate(token: string): void {
    this._isAuthenticated = true;
    this.stateTouched = true;
    this.lastRefreshAt = Date.now(); // a fresh token resets refresh staleness
    this.token = token;
    this.deps.onCredentials?.(true);
    this.deps.bus.broadcast(BUS.AUTH_TOKEN, { token });
    this.deps.bus.broadcast(BUS.LIFECYCLE, { type: 'auth', authenticated: true });
    this.deps.log.info('[SharedWS] authenticated');

    // If the leader's socket gave up, the new creds should restart it.
    // reauthenticate() resends auth-login from the stored token once reconnected.
    if (this.deps.isLeader() && this.deps.socketState() === 'failed') {
      this.deps.reconnect();
      return;
    }

    if (!this.deps.isLeader()) {
      // Follower: don't push the token through the dispatch pipeline — just hint
      // the leader, which already received it via BUS.AUTH_TOKEN.
      this.deps.bus.publish(BUS.AUTH_RESUME, undefined);
      return;
    }

    this.deps.dispatch('auth-login', { data: token });
  }

  /**
   * Deauthenticate: auto-leave auth channels/topics, send auth-logout, and
   * sync the cleared state across tabs. The connection stays open for public
   * events.
   */
  deauthenticate(): void {
    this.leaveAuthSubscriptions();

    this._isAuthenticated = false;
    this.deps.dispatch('auth-logout', {});
    this.clearCredentials();
    this.deps.bus.broadcast(BUS.AUTH_TOKEN, { token: undefined });
    this.deps.bus.broadcast(BUS.LIFECYCLE, { type: 'auth', authenticated: false });
    this.deps.log.info('[SharedWS] deauthenticated');
  }

  /**
   * Apply an auth-state change broadcast over the bus (fired by every tab,
   * including the originator via broadcast self-delivery): update local state,
   * drop auth-scoped subscriptions on logout, and notify `onAuthChange`.
   */
  applyRemoteAuthState(authenticated: boolean | undefined): void {
    this.stateTouched = true;
    this._isAuthenticated = !!authenticated;
    // Logout/revocation elsewhere: this tab's private channels/topics must go
    // too, otherwise their handlers and registry entries survive and get
    // re-joined on the next reconnect or leader handover.
    if (!authenticated) {
      this.leaveAuthSubscriptions();
      this.clearCredentials();
    } else {
      this.deps.onCredentials?.(true);
    }
    this.deps.subs.emit(LIFECYCLE.AUTH, authenticated);
  }

  /** Forget the runtime token and tell the owner to stop reusing any static connect token. */
  private clearCredentials(): void {
    this.stateTouched = true;
    this.token = undefined;
    this.deps.onCredentials?.(false);
  }

  /**
   * Leave every auth-scoped channel/topic held by THIS tab (handlers, registry
   * entries, and — via the dispatch pipeline — the server-side subscription).
   * Runs in every tab, not just the leader: each tab owns its own handles.
   */
  private leaveAuthSubscriptions(): void {
    const channels = [...this.authChannels.values()];
    const topics = [...this.authTopics];
    this.authChannels.clear();
    this.authTopics.clear();
    for (const ch of channels) ch.leave();
    for (const topic of topics) this.deps.unsubscribeTopic(topic);
  }

  /** Auth state to hand to a newly opened tab, or `undefined` if there is none. */
  exportState(): { authenticated: boolean; token?: string } | undefined {
    if (!this._isAuthenticated) return undefined;
    return { authenticated: true, ...(this.token ? { token: this.token } : {}) };
  }

  /**
   * Adopt auth state from a late-joiner snapshot. Ignored if this tab already
   * saw a live auth event (that is newer). Notifies `onAuthChange` listeners.
   */
  applyState(snapshot: { authenticated: boolean; token?: string }): void {
    if (this.stateTouched || !snapshot.authenticated) return;
    this._isAuthenticated = true;
    this.token = snapshot.token;
    this.deps.onCredentials?.(true);
    this.deps.subs.emit(LIFECYCLE.AUTH, true);
    this.deps.log.debug('[SharedWS] auth state adopted from another tab');
  }

  /** Re-send the auth-login frame from synced state after a fresh connect. */
  reauthenticate(): void {
    if (!this._isAuthenticated) return;
    const token = this.token;
    if (token) {
      this.deps.dispatch('auth-login', { data: token });
      this.deps.log.debug('[SharedWS] re-authenticated after reconnect');
    }
  }

  /**
   * Start the leader-only periodic token refresh. When the timer fires and the
   * connection is authenticated, the new token flows back through
   * `authenticate()` so subscribers stay synced and the socket re-issues
   * auth-login. Idempotent.
   */
  startRefresh(): void {
    if (!this.refreshStopped) return; // already running
    if (!this.canRefresh() || !this.deps.isLeader()) return;
    this.refreshStopped = false;
    this.lastRefreshAt = Date.now();
    this.scheduleRefresh();
  }

  stopRefresh(): void {
    this.refreshStopped = true;
    if (this.refreshTimer) {
      clearTimeout(this.refreshTimer);
      this.refreshTimer = null;
    }
  }

  /**
   * Catch up a refresh that a backgrounded leader missed. Browsers throttle (or
   * freeze) timers in hidden tabs, so the periodic refresh can lapse and the
   * token expire. Call this when the tab becomes visible again: if more than an
   * interval has elapsed since the last refresh, refresh immediately. No-op on
   * followers or when refresh isn't configured.
   */
  refreshIfStale(): void {
    if (this.refreshStopped || this.refreshing) return;
    if (!this.deps.isLeader() || !this._isAuthenticated) return;
    const interval = this.deps.refreshInterval;
    if (!this.deps.refresh || !interval || interval <= 0) return;
    if (Date.now() - this.lastRefreshAt >= interval) {
      void this.runRefresh();
    }
  }

  private canRefresh(): boolean {
    const interval = this.deps.refreshInterval;
    return !!this.deps.refresh && !!interval && interval > 0;
  }

  /**
   * Self-rescheduling tick (not setInterval): each run lines up the next from
   * *now*, so a catch-up refresh on re-activation also resets the cadence
   * instead of racing a still-pending interval.
   */
  private scheduleRefresh(): void {
    if (this.refreshTimer) clearTimeout(this.refreshTimer);
    this.refreshTimer = setTimeout(() => { void this.runRefresh(); }, this.deps.refreshInterval);
  }

  private async runRefresh(): Promise<void> {
    if (this.refreshing) return;
    if (this.deps.isLeader() && this._isAuthenticated && this.deps.refresh) {
      this.refreshing = true;
      try {
        const token = await this.deps.refresh();
        // The user may have logged out (or been revoked / lost leadership)
        // while the refresh was in flight — never resurrect that session.
        if (!this._isAuthenticated || !this.deps.isLeader() || this.refreshStopped) {
          this.deps.log.debug('[SharedWS] refresh result discarded — no longer authenticated');
        } else if (token) {
          this.lastRefreshAt = Date.now();
          this.authenticate(token);
        } else {
          this.deps.log.warn('[SharedWS] refresh() returned empty token — skipping');
        }
      } catch (err) {
        this.deps.log.warn('[SharedWS] refresh() failed', err);
      } finally {
        this.refreshing = false;
      }
    }
    // Reschedule unless we were stopped/disposed while awaiting.
    if (!this.refreshStopped) this.scheduleRefresh();
  }

  [Symbol.dispose](): void {
    this.stopRefresh();
    this.token = undefined;
    for (const unsub of this.cleanups) unsub();
    this.cleanups = [];
    this.authChannels.clear();
    this.authTopics.clear();
  }
}
