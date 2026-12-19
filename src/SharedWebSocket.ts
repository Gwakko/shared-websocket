import './utils/disposable';
import { generateId } from './utils/id';
import { callAll, reportHandlerError } from './utils/safe';
import { SendLimiter } from './utils/sendLimits';
import { SyncPersistence } from './utils/syncPersistence';
import { MessageBus, abortReason } from './MessageBus';
import { TabCoordinator } from './TabCoordinator';
import { SharedSocket } from './SharedSocket';
import { WorkerSocket } from './WorkerSocket';
import { SubscriptionManager } from './SubscriptionManager';
import { FramePipeline } from './FramePipeline';
import { IncomingPipeline } from './IncomingPipeline';
import { Outbox } from './Outbox';
import { SubscriptionRegistry } from './SubscriptionRegistry';
import { AuthManager } from './AuthManager';
import { TabStateSync } from './TabStateSync';
import { PushManager, type PushConfig } from './PushManager';
import { BUS, LIFECYCLE, WS_DEFAULTS, MESSAGE_BUS_CHANNEL, syncEventKey } from './constants';
import type { SharedWebSocketOptions, SocketState, TabRole, Unsubscribe, EventHandler, Channel, EventProtocol, EventMap, RequestMap, RequestOptions, WaitForOptions, WhenConnectedOptions, OnOptions, PatternHandler, LooseFor, Logger, Middleware, FrameKind, FramePayload, ChannelAckResult, StreamOptions, SocketStats } from './types';

const DEFAULT_PROTOCOL: EventProtocol = {
  eventField: 'event',
  dataField: 'data',
  channelJoin: '$channel:join',
  channelLeave: '$channel:leave',
  ping: { type: 'ping' },
  defaultEvent: 'message',
  topicSubscribe: '$topic:subscribe',
  topicUnsubscribe: '$topic:unsubscribe',
  authLogin: '$auth:login',
  authLogout: '$auth:logout',
  authRevoked: '$auth:revoked',
};

const NOOP_LOGGER: Logger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
};

/**
 * Internal separator for channel-scoped subscription keys. ASCII RECORD
 * SEPARATOR (U+001E) — chosen because it cannot collide with characters
 * users put in channel or event names. Wire format keeps `:` for server
 * compatibility; this is storage-only.
 */
const CHANNEL_KEY_SEP = '\u001e';

/** Common interface for both SharedSocket and WorkerSocket. */
interface SocketAdapter {
  readonly state: string;
  connect(): void | Promise<void>;
  send(data: unknown): boolean | void;
  reconnect(): void;
  /** Guest mode: connect without any connect-time token (neither `auth()` nor `authToken`). */
  setGuest?(guest: boolean): void;
  disconnect(): void;
  onMessage(fn: EventHandler): Unsubscribe;
  onStateChange(fn: (state: string) => void): Unsubscribe;
  [Symbol.dispose](): void;
}

/**
 * SharedWebSocket — shares ONE WebSocket connection across browser tabs.
 *
 * @typeParam TEvents - Event map for type-safe subscriptions.
 *
 * @example
 * // Typed events
 * type Events = {
 *   'chat.message': { text: string; userId: string };
 *   'order.created': { id: string; total: number };
 * };
 * const ws = new SharedWebSocket<Events>(url);
 * ws.on('chat.message', (msg) => msg.text); // ← msg: { text, userId }
 */
export class SharedWebSocket<TEvents extends EventMap = EventMap, TRequests extends RequestMap = RequestMap> implements Disposable {
  private bus: MessageBus;
  private coordinator: TabCoordinator;
  private socket: SocketAdapter | null = null;
  private subs = new SubscriptionManager();
  private syncStore = new Map<string, unknown>();
  private _lastEventId: string | null = null;
  private readonly patternHandlers = new Map<string, { regex: RegExp; handlers: Set<PatternHandler> }>();
  private readonly lastValues = new Map<string, { data: unknown; raw: unknown }>();
  private readonly syncPersistence: SyncPersistence | null;
  private tabId: string;
  private cleanups: Unsubscribe[] = [];
  /** Removes all DOM (document/window) listeners at once on dispose. */
  private readonly domListeners = new AbortController();
  private disposed = false;
  private readonly proto: EventProtocol;
  private readonly log: Logger;
  /** Outgoing frame building + middleware + socket write. */
  private readonly framePipeline: FramePipeline;
  /** Incoming frame transform: middleware + extract + per-event deserialize. */
  private readonly incoming: IncomingPipeline;
  /** At-least-once buffer + replay for follower-originated dispatches. */
  private readonly outbox: Outbox;
  private readonly sendLimiter: SendLimiter | null;
  private serializers = new Map<string, (data: unknown) => unknown>();
  /** Pending leader-side request ids per event name, oldest first (legacy echo matching). */
  private readonly pendingRequestsByEvent = new Map<string, string[]>();
  /** Frames already consumed by a legacy (no-requestId) request match. */
  private readonly claimedLegacyFrames = new WeakSet<object>();
  /**
   * Channel/topic bookkeeping + cross-tab subscription replay. Holds the full
   * set used for incoming-event routing and leader-handover replay; auth-scoped
   * subscriptions are tracked separately by AuthManager for auto-leave on deauth.
   */
  private readonly subscriptions: SubscriptionRegistry;
  /** Runtime auth: login/logout, token refresh, re-auth on connect, revocation. */
  private readonly auth: AuthManager;
  /** Routes events to render/native notifications by target tab. */
  private readonly pushManager: PushManager;
  /** Late-joiner bootstrap: pulls sync/auth state from tabs that were open first. */
  private readonly tabState: TabStateSync;
  /** Listeners for every raw incoming frame (post-deserialize, post-middleware). */
  private rawFrameListeners = new Set<(raw: unknown) => void>();
  /**
   * Unsubscribe for the leader-only `ws:request` responder. Tracked separately
   * from `cleanups` so it can be torn down on EACH leadership loss — otherwise
   * a demoted tab keeps answering requests with a null socket, and every
   * re-promotion stacks another responder (duplicate server sends).
   */
  private requestResponderCleanup: Unsubscribe | null = null;
  /** Incremented per 'connected' event; invalidates stale post-connect replays. */
  private connectionSeq = 0;
  /**
   * Connection state as every tab sees it, driven by the lifecycle events the
   * leader broadcasts (the leader's own events self-deliver). Lets a follower
   * answer `connected` honestly instead of assuming the leader is fine.
   */
  private connState: SocketState = 'closed';
  private reconnectCount = 0;
  private expiredCount = 0;
  private lastMessageAt: number | null = null;
  /** A live lifecycle event arrived — it beats any late-joiner snapshot. */
  private connTouched = false;
  /**
   * Set on logout/revocation, cleared on the next login: connects carry no token
   * (`auth()` isn't even called), so a dropped connection comes back as a guest
   * instead of silently re-authenticating — or failing — with a stale credential.
   */
  private guest = false;
  /** Set at the first logout/revocation: the static `authToken` option is retired for good, even for sockets created later (leader handover). */
  private staticTokenCleared = false;

  constructor(
    private readonly url: string,
    private readonly options: SharedWebSocketOptions<TEvents> = {} as SharedWebSocketOptions<TEvents>,
  ) {
    this.proto = { ...DEFAULT_PROTOCOL, ...options.events };
    this.log = options.debug ? (options.logger ?? console) : NOOP_LOGGER;
    this.tabId = generateId();
    this.log.debug('[SharedWS] init', { tabId: this.tabId, url });
    this.bus = new MessageBus(MESSAGE_BUS_CHANNEL, this.tabId);
    this.coordinator = new TabCoordinator(this.bus, this.tabId, {
      electionTimeout: options.electionTimeout,
      heartbeatInterval: options.leaderHeartbeat,
      leaderTimeout: options.leaderTimeout,
      leaderPingTimeout: options.leaderPingTimeout,
      locks: options.leaderLock && typeof navigator !== 'undefined' ? (navigator.locks ?? null) : null,
    });

    // Outgoing pipeline + outbox. The outbox replays via the pipeline's
    // transmit, which writes to whatever socket the pipeline currently holds.
    this.framePipeline = new FramePipeline(this.proto, this.log);
    this.incoming = new IncomingPipeline(this.proto, this.log);
    this.incoming.onInvalid = options?.onInvalid;
    this.syncPersistence = options.syncPersist
      ? new SyncPersistence(options.syncPersist === true ? {} : options.syncPersist)
      : null;
    for (const [k, v] of this.syncPersistence?.load() ?? []) this.syncStore.set(k, v);
    this.sendLimiter = options.sendLimits ? new SendLimiter(options.sendLimits) : null;
    this.outbox = new Outbox(
      this.bus,
      options.outboundBufferSize ?? WS_DEFAULTS.OUTBOUND_BUFFER_SIZE,
      (kind, payload) => this.framePipeline.transmit(kind, payload),
      this.log,
      options.messageTtl ?? 0,
      (payload) => this.noteExpired(payload),
    );
    this.subscriptions = new SubscriptionRegistry(
      this.bus,
      (kind, payload) => this.framePipeline.transmit(kind, payload),
      this.log,
    );
    this.auth = new AuthManager({
      bus: this.bus,
      subs: this.subs,
      isLeader: () => this.coordinator.isLeader,
      socketState: () => this.socket?.state,
      reconnect: () => this.reconnect(),
      dispatch: (kind, payload) => this.dispatch(kind, payload),
      unsubscribeTopic: (topic) => this.unsubscribe(topic),
      onCredentials: (present) => {
        this.guest = !present;
        if (!present) this.staticTokenCleared = true;
        this.socket?.setGuest?.(this.guest);
        // Logging out while the socket had given up (e.g. an expired token closed
        // it with an auth-failure code): come back as a guest right away.
        if (!present && this.coordinator.isLeader && this.socket?.state === 'failed') {
          this.socket.reconnect();
        }
      },
      authRevokedEvent: this.proto.authRevoked,
      refresh: this.options.refresh ?? this.options.auth,
      refreshInterval: this.options.refreshTokenInterval,
      log: this.log,
    });
    this.pushManager = new PushManager({
      on: (event, handler) => this.on(event, handler),
      isLeader: () => this.coordinator.isLeader,
      isActive: () => this.isActive,
      log: this.log,
    });

    this.tabState = new TabStateSync({
      bus: this.bus,
      syncEntries: () => [...this.syncStore.entries()],
      applySync: (key, value) => {
        this.syncStore.set(key, value);
        this.subs.emit(syncEventKey(key), value);
      },
      exportAuth: () => this.auth.exportState(),
      applyAuth: (snapshot) => this.auth.applyState(snapshot),
      exportConnection: () => (this.connState === 'closed' ? undefined : this.connState),
      applyConnection: (state) => {
        if (this.connTouched) return;
        this.applyConnectionState(state);
        this.log.debug('[SharedWS] connection state adopted from another tab', state);
      },
      log: this.log,
    });

    // Let the coordinator decide leader health from real socket state — a
    // backgrounded leader with a dead socket fails this check and is taken
    // over by the next active tab instead of clinging to leadership.
    this.coordinator.setHealthCheck(() => this.socket?.state === 'connected');

    // If self-verification finds this tab is leader with a dead socket,
    // reconnect rather than hand off — we already own the socket.
    this.cleanups.push(
      this.coordinator.onLeaderUnhealthy(() => {
        this.log.warn('[SharedWS] leader socket unhealthy on activate — reconnecting');
        this.socket?.reconnect();
      }),
    );

    // When ANY tab receives a WS message via bus → emit to local subscribers
    this.cleanups.push(
      this.bus.subscribe<{ event: string; data: unknown; raw?: unknown }>(BUS.MESSAGE, (msg) => {
        this.trackEventId(msg.raw);
        this.rememberLatest(msg.event, msg.data, msg.raw);
        // Bare emit — fires any handler registered with the literal event name
        this.subs.emit(msg.event, msg.data, msg.raw);

        // Channel-scoped emit — for each registered channel whose name is a
        // prefix of the incoming event (separated by ':'), also fire handlers
        // stored under `${name}<RS>${rest}`. This lets `Channel.on('msg', h)`
        // receive a wire event like 'chat:room:42:msg' without colon parsing.
        for (const channelName of this.subscriptions.channelNames()) {
          const prefix = channelName + ':';
          if (msg.event.length > prefix.length && msg.event.startsWith(prefix)) {
            const subEvent = msg.event.slice(prefix.length);
            this.subs.emit(`${channelName}${CHANNEL_KEY_SEP}${subEvent}`, msg.data, msg.raw);
          }
        }

        // Glob subscribers run after every exact-name handler.
        this.emitPatterns(msg.event, msg.data, msg.raw);

        // Raw-frame fanout — pending Channel.ready ack matchers listen here.
        if (this.rawFrameListeners.size > 0) {
          for (const fn of this.rawFrameListeners) {
            try { fn(msg.raw); } catch { /* matcher errors don't break dispatch */ }
          }
        }
      }),
    );

    // Leader listens for dispatch requests from followers — re-enters
    // transmit() so frameBuilder + outgoing middleware run on the tab that
    // actually owns the socket.
    this.cleanups.push(
      this.bus.subscribe<{ kind: FrameKind; payload: FramePayload; id?: string }>(BUS.DISPATCH, (msg) => {
        if (this.coordinator.isLeader && this.socket) {
          const result = this.framePipeline.transmit(msg.kind, msg.payload);
          // Tell the originator to drop the entry from its pending buffer.
          // Flush even when the frame was intentionally dropped (middleware,
          // frameBuilder → null): retrying a permanently-dropped frame is
          // pointless. But NOT when the socket couldn't take it (failed/closed):
          // the originator keeps it and the next connect's replay re-sends it.
          if (msg.id && result !== 'undeliverable') this.bus.publish(BUS.DISPATCH_FLUSHED, { id: msg.id });
        }
      }),
    );
    // The originator-side flush handler and pending-gather responder live in
    // Outbox (it owns the buffer those operate on).

    // Leader listens for reconnect requests from followers
    this.cleanups.push(
      this.bus.subscribe<void>(BUS.RECONNECT, () => {
        if (this.coordinator.isLeader && this.socket) {
          this.log.info('[SharedWS] manual reconnect requested by follower');
          this.socket.reconnect();
        }
      }),
    );

    // (Auth resume + revocation live in AuthManager; channels/topics gather
    // responder lives in SubscriptionRegistry.)

    // Sync across tabs
    this.cleanups.push(
      this.bus.subscribe<{ key: string; value?: unknown; deleted?: boolean }>(BUS.SYNC, (msg) => {
        this.tabState.noteLiveSync(msg.key); // live value beats a late-joiner snapshot
        if (msg.deleted) {
          this.syncStore.delete(msg.key);
          this.syncPersistence?.delete(msg.key);
          this.subs.emit(syncEventKey(msg.key), undefined);
          return;
        }
        this.syncStore.set(msg.key, msg.value);
        this.syncPersistence?.set(msg.key, msg.value);
        this.subs.emit(syncEventKey(msg.key), msg.value);
      }),
    );

    // Leader lifecycle
    this.coordinator.onBecomeLeader(() => {
      this.handleBecomeLeader();
      this.bus.broadcast(BUS.LIFECYCLE, { type: 'leader', isLeader: true });
    });
    this.coordinator.onLoseLeadership(() => {
      this.handleLoseLeadership();
      this.bus.broadcast(BUS.LIFECYCLE, { type: 'leader', isLeader: false });
    });

    // Lifecycle events from bus (all tabs receive)
    this.cleanups.push(
      this.bus.subscribe<{ type: string; isLeader?: boolean; error?: unknown; authenticated?: boolean }>(BUS.LIFECYCLE, (msg) => {
        switch (msg.type) {
          case 'connecting':
            this.connTouched = true;
            this.connState = 'connecting';
            break;
          case 'connect':
            this.applyConnectionState('connected');
            break;
          case 'disconnect':
            // 'failed' is followed by a disconnect — keep the more informative state.
            this.connTouched = true;
            if (this.connState !== 'failed') this.connState = 'closed';
            this.subs.emit(LIFECYCLE.DISCONNECT, undefined);
            break;
          case 'reconnecting':
            this.applyConnectionState('reconnecting');
            break;
          case 'reconnectFailed':
            this.applyConnectionState('failed');
            break;
          case 'leader':
            this.subs.emit(LIFECYCLE.LEADER, msg.isLeader);
            break;
          case 'error':
            this.subs.emit(LIFECYCLE.ERROR, msg.error);
            break;
          case 'auth':
            this.auth.applyRemoteAuthState(msg.authenticated);
            break;
        }
      }),
    );

    // Track tab visibility
    if (typeof document !== 'undefined') {
      const onVisibilityChange = () => {
        const active = !document.hidden;
        this.subs.emit(LIFECYCLE.ACTIVE, active);
        this.log.debug('[SharedWS]', active ? '👁 tab active' : '👁 tab hidden');
        if (active) {
          // Catch up a token refresh the throttled timer may have missed while
          // backgrounded (leader-only; no-op otherwise).
          this.auth.refreshIfStale();
          // Make sure the leader (and its socket) survived the idle period;
          // take over if it didn't. Opt-out via recoverOnActivate.
          if (this.options.recoverOnActivate ?? true) {
            void this.coordinator.verifyLeader();
          }
        }
      };
      document.addEventListener('visibilitychange', onVisibilityChange, { signal: this.domListeners.signal });
    }

    // Network came back: don't wait out the backoff delay (or stay `failed`
    // after retries ran out while offline) — the leader retries right away.
    // `closed` (explicit disconnect) and live/connecting sockets are left alone.
    if (typeof window !== 'undefined' && this.options.reconnectOnOnline !== false) {
      window.addEventListener(
        'online',
        () => {
          if (this.disposed || !this.coordinator.isLeader || !this.socket) return;
          const state = this.socket.state;
          if (state === 'reconnecting' || state === 'failed') {
            this.log.info('[SharedWS] network back online — reconnecting now');
            this.socket.reconnect();
          }
        },
        { signal: this.domListeners.signal },
      );
    }

    // Cleanup on tab close. Use `pagehide` rather than `beforeunload`:
    // beforeunload doesn't fire on mobile Safari, on tab discard, or when the
    // page enters the back/forward cache, so a leader could vanish without
    // ever relinquishing the socket. pagehide covers all of those.
    if (typeof window !== 'undefined') {
      const onPageHide = (e: PageTransitionEvent) => {
        if (e.persisted) {
          // Entering bfcache — frozen but may be restored. Don't tear down;
          // just relinquish leadership so a live tab takes over the socket.
          // We re-join coordination on `pageshow` if restored.
          this.coordinator.abdicate();
        } else {
          // Real unload — full teardown.
          this[Symbol.dispose]();
        }
      };
      const onPageShow = (e: PageTransitionEvent) => {
        // Restored from bfcache — re-enter the election (becomes leader if no
        // other tab claimed it, otherwise settles back to follower).
        if (e.persisted && !this.disposed) {
          void this.coordinator.elect();
        }
      };
      const signal = this.domListeners.signal;
      window.addEventListener('pagehide', onPageHide, { signal });
      window.addEventListener('pageshow', onPageShow, { signal });
    }

    // Everything is wired — catch up on shared state this tab missed by opening late.
    this.tabState.request();
  }

  /**
   * Whether the shared WebSocket is connected right now — for EVERY tab. A
   * follower reflects the leader's real state (it used to report `true`
   * unconditionally). If the leader tab crashes without notice this stays stale
   * until the next leader starts connecting (up to `leaderTimeout`).
   */
  get connected(): boolean {
    return this.connectionState === 'connected';
  }

  /**
   * Resolve once this tab sees the connection as `connected` (immediately if it
   * already is). Rejects on `timeout` or `signal` abort. Handy before a
   * one-off action that must not be buffered, e.g. `await ws.whenConnected()`.
   */
  whenConnected(options: WhenConnectedOptions = {}): Promise<void> {
    const { timeout, signal } = options;
    if (signal?.aborted) return Promise.reject(abortReason(signal));
    if (this.connected) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const cleanup = () => {
        off();
        if (timer !== undefined) clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
      };
      const onAbort = () => {
        cleanup();
        reject(abortReason(signal!));
      };
      const off = this.onConnect(() => {
        cleanup();
        resolve();
      });
      if (timeout !== undefined) {
        timer = setTimeout(() => {
          cleanup();
          reject(new Error('SharedWebSocket.whenConnected: timeout'));
        }, timeout);
      }
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  /** `'connecting' | 'connected' | 'reconnecting' | 'closed' | 'failed'`, as seen from this tab. */
  get connectionState(): SocketState {
    // The leader owns the socket: its own state is the truth.
    return this.coordinator.isLeader && this.socket ? (this.socket.state as SocketState) : this.connState;
  }

  /** Record a connection state and notify the matching `onConnect`/`onReconnecting`/`onReconnectFailed` listeners. */
  private applyConnectionState(state: SocketState): void {
    this.connTouched = true;
    this.connState = state;
    switch (state) {
      case 'connected': this.subs.emit(LIFECYCLE.CONNECT, undefined); break;
      case 'reconnecting': this.subs.emit(LIFECYCLE.RECONNECTING, undefined); break;
      case 'failed': this.subs.emit(LIFECYCLE.RECONNECT_FAILED, undefined); break;
    }
  }

  /** Diagnostic counters for this tab. See {@link SocketStats}. */
  get stats(): SocketStats {
    return {
      role: this.tabRole,
      state: this.connectionState,
      framesSent: this.framePipeline.framesSent,
      framesReceived: this.incoming.framesReceived,
      outgoingDropped: this.framePipeline.framesDropped,
      incomingDropped: this.incoming.framesDropped,
      reconnects: this.reconnectCount,
      expired: this.expiredCount,
      pendingOutbox: this.outbox.size,
      lastMessageAt: this.lastMessageAt,
    };
  }

  get tabRole(): TabRole {
    return this.coordinator.isLeader ? 'leader' : 'follower';
  }

  /** Whether the user is authenticated via runtime auth. */
  get isAuthenticated(): boolean {
    return this.auth.isAuthenticated;
  }

  /** Whether this tab is currently visible/focused. */
  get isActive(): boolean {
    return typeof document !== 'undefined' ? !document.hidden : true;
  }

  /** Start leader election and connect. */
  async connect(): Promise<void> {
    // disconnect() disposes the instance for good; elect() on a disposed
    // coordinator is a silent no-op that leaves the tab a connection-less
    // "follower" — fail loudly instead.
    if (this.disposed) {
      throw new Error('SharedWebSocket.connect: this instance was disconnected; create a new SharedWebSocket');
    }
    await this.coordinator.elect();
  }

  // ─── Lifecycle Hooks ─────────────────────────────────

  /** Called when WebSocket connection opens (broadcast to all tabs). */
  onConnect(fn: () => void): Unsubscribe {
    return this.subs.on(LIFECYCLE.CONNECT, fn);
  }

  /** Called when WebSocket connection closes (broadcast to all tabs). */
  onDisconnect(fn: () => void): Unsubscribe {
    return this.subs.on(LIFECYCLE.DISCONNECT, fn);
  }

  /** Called when WebSocket starts reconnecting (broadcast to all tabs). */
  onReconnecting(fn: () => void): Unsubscribe {
    return this.subs.on(LIFECYCLE.RECONNECTING, fn);
  }

  /**
   * Called when auto-reconnect gives up after exhausting `reconnectMaxRetries`.
   * Use this to show a "Reconnect" UI affordance (snackbar, banner, modal)
   * so the user can call `ws.reconnect()` to try again.
   *
   * @example
   * ws.onReconnectFailed(() => {
   *   showSnackbar('Connection lost', { action: { label: 'Reconnect', onClick: () => ws.reconnect() } });
   * });
   */
  onReconnectFailed(fn: () => void): Unsubscribe {
    return this.subs.on(LIFECYCLE.RECONNECT_FAILED, fn);
  }

  /**
   * Manually trigger a reconnect. Resets the retry counter and attempts a
   * fresh connection. Safe to call from any tab — the leader actually owns
   * the socket, followers route the request via BroadcastChannel.
   *
   * Use after `onReconnectFailed` fires to let the user retry.
   *
   * @example
   * snackbar.action('Reconnect', () => ws.reconnect());
   */
  reconnect(): void {
    if (this.coordinator.isLeader && this.socket) {
      this.socket.reconnect();
    } else {
      this.bus.publish(BUS.RECONNECT, undefined);
    }
  }

  /** Called when this tab becomes leader or loses leadership. */
  onLeaderChange(fn: (isLeader: boolean) => void): Unsubscribe {
    return this.subs.on(LIFECYCLE.LEADER, fn as EventHandler);
  }

  /** Called on WebSocket or network error (broadcast to all tabs). */
  onError(fn: (error: unknown) => void): Unsubscribe {
    return this.subs.on(LIFECYCLE.ERROR, fn as EventHandler);
  }

  /** Called when this tab becomes visible/focused. */
  onActive(fn: () => void): Unsubscribe {
    return this.subs.on(LIFECYCLE.ACTIVE, ((isActive: unknown) => {
      if (isActive === true) fn();
    }) as EventHandler);
  }

  /** Called when this tab goes to background/hidden. */
  onInactive(fn: () => void): Unsubscribe {
    return this.subs.on(LIFECYCLE.ACTIVE, ((isActive: unknown) => {
      if (isActive === false) fn();
    }) as EventHandler);
  }

  /** Called on any visibility change. */
  onVisibilityChange(fn: (isActive: boolean) => void): Unsubscribe {
    return this.subs.on(LIFECYCLE.ACTIVE, fn as EventHandler);
  }

  // ─── Authentication ──────────────────────────────────

  /**
   * Authenticate on an existing connection. Sends auth event to server,
   * syncs auth state across all tabs. Use for login after guest connection.
   *
   * @example
   * const token = await loginApi(email, password);
   * ws.authenticate(token);
   *
   * @example
   * // React — via useSocketAuth hook
   * const { authenticate } = useSocketAuth();
   * authenticate(token);
   */
  authenticate(token: string): void {
    this.auth.authenticate(token);
  }

  /**
   * Deauthenticate — notifies server, auto-leaves all auth-required channels
   * and topics, syncs state across tabs. Connection stays open for public events.
   *
   * @example
   * ws.deauthenticate(); // connection stays open, auth subscriptions cleaned up
   */
  deauthenticate(): void {
    this.auth.deauthenticate();
  }

  /**
   * Called when auth state changes (authenticate, deauthenticate, or server revocation).
   *
   * @example
   * ws.onAuthChange((authenticated) => {
   *   if (!authenticated) router.push('/login');
   * });
   */
  onAuthChange(fn: (authenticated: boolean) => void): Unsubscribe {
    return this.auth.onAuthChange(fn);
  }

  // ─── Middleware ───────────────────────────────────────

  /**
   * Add middleware to transform messages before send or after receive.
   * Return null from middleware to drop the message.
   *
   * @example
   * // Add timestamp to every outgoing message
   * ws.use('outgoing', (msg) => ({ ...msg, timestamp: Date.now() }));
   *
   * @example
   * // Decrypt incoming messages
   * ws.use('incoming', (msg) => ({ ...msg, data: decrypt(msg.data) }));
   *
   * @example
   * // Drop messages from blocked users
   * ws.use('incoming', (msg) => blockedUsers.has(msg.userId) ? null : msg);
   */
  use(direction: 'outgoing' | 'incoming', fn: Middleware): this {
    if (direction === 'outgoing') {
      this.framePipeline.use(fn);
    } else {
      this.incoming.use(fn);
    }
    return this;
  }

  // ─── Per-Event Serialization ─────────────────────────

  /**
   * Register a custom serializer for a specific event.
   * The data is transformed before outgoing middleware and global serialize.
   *
   * @example
   * // Binary for file uploads, JSON for everything else
   * ws.serializer('file.upload', (data) => new Blob([data as ArrayBuffer]));
   *
   * @example
   * // Protobuf for specific event
   * ws.serializer('trading.order', (data) => OrderProto.encode(data).finish());
   */
  serializer(event: string, fn: (data: unknown) => unknown): this {
    this.serializers.set(event, fn);
    return this;
  }

  /**
   * Register a custom deserializer for a specific event.
   * The data is transformed after global deserialize and before incoming middleware.
   *
   * @example
   * ws.deserializer('file.download', (data) => new Uint8Array(data as ArrayBuffer));
   *
   * @example
   * // Protobuf for specific event
   * ws.deserializer('trading.tick', (data) => TickProto.decode(data as Uint8Array));
   */
  deserializer(event: string, fn: (data: unknown) => unknown): this {
    this.incoming.deserializer(event, fn);
    return this;
  }

  // ─── Incoming Validation ─────────────────────────────

  /**
   * Validate the payload of an incoming event before it reaches any handler.
   * Runs on the leader after deserialize; when `fn` returns `false` (or
   * throws) the frame is dropped in every tab and `onInvalid` is notified.
   * Accepts a type guard, so it composes with schema libraries
   * (`(d): d is Tick => TickSchema.safeParse(d).success`).
   *
   * @example
   * ws.validate('trading.tick', (d): d is Tick => typeof (d as Tick)?.price === 'number');
   */
  validate<K extends keyof TEvents & string>(event: K, fn: (data: unknown) => data is TEvents[K]): this;
  validate<K extends string>(event: K, fn: LooseFor<TEvents, K, (data: unknown) => boolean>): this;
  validate(event: string, fn: (data: unknown) => boolean): this {
    this.incoming.validator(event, fn);
    return this;
  }

  // ─── Event Subscription ──────────────────────────────

  /**
   * Subscribe to server events (works in ALL tabs). Type-safe with EventMap.
   *
   * The handler receives `(data, raw)`:
   * - `data` is extracted via `dataField` (default `'data'`)
   * - `raw` is the full deserialized envelope, useful for protocols with extra
   *   top-level fields like `id`, `kind`, `channel`, `type`, etc.
   *
   * @example
   * ws.on('msg', (data, raw) => {
   *   raw.id;    // top-level metadata
   *   raw.kind;  // discriminator
   * });
   */
  on<K extends string & keyof TEvents>(event: K, handler: EventHandler<TEvents[K]>, options?: OnOptions): Unsubscribe;
  on(event: string, handler: EventHandler<unknown>, options?: OnOptions): Unsubscribe;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  on(event: string, handler: (data: any, raw?: unknown) => void, options?: OnOptions): Unsubscribe {
    const unsub = this.subs.on(event, handler);
    if (options?.replay) {
      const last = this.lastValues.get(event);
      if (last) callAll(new Set([handler as (...a: unknown[]) => void]), last.data, last.raw);
    }
    return unsub;
  }

  /**
   * Subscribe to every event whose name matches a glob (`*` = any characters).
   * The handler gets `(data, event, raw)` so it knows which event fired.
   * Fires in every tab, after exact-name handlers.
   *
   * @example
   * ws.onPattern('order.*', (data, event) => log(event, data));   // order.created, order.paid…
   * ws.onPattern('*', (data, event) => debugLog(event, data));    // everything
   */
  onPattern<T = unknown>(pattern: string, handler: PatternHandler<T>): Unsubscribe {
    let entry = this.patternHandlers.get(pattern);
    if (!entry) {
      const source = pattern.split('*').map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*');
      entry = { regex: new RegExp(`^${source}$`), handlers: new Set() };
      this.patternHandlers.set(pattern, entry);
    }
    const handlers = entry.handlers;
    handlers.add(handler as PatternHandler);
    return () => {
      handlers.delete(handler as PatternHandler);
      if (handlers.size === 0 && this.patternHandlers.get(pattern)?.handlers === handlers) this.patternHandlers.delete(pattern);
    };
  }

  private emitPatterns(event: string, data: unknown, raw: unknown): void {
    for (const { regex, handlers } of this.patternHandlers.values()) {
      if (handlers.size > 0 && regex.test(event)) callAll(handlers, data, event, raw);
    }
  }

  /**
   * Last payload received for `event` (needs the `keepLast` option), or
   * `undefined` if none arrived yet.
   */
  latest<K extends string & keyof TEvents>(event: K): TEvents[K] | undefined;
  latest<T = unknown>(event: string): T | undefined;
  latest(event: string): unknown {
    return this.lastValues.get(event)?.data;
  }

  private rememberLatest(event: string, data: unknown, raw: unknown): void {
    const keep = this.options.keepLast;
    if (!keep || (Array.isArray(keep) && !keep.includes(event))) return;
    this.lastValues.delete(event); // re-insert so Map order tracks recency
    this.lastValues.set(event, { data, raw });
    if (this.lastValues.size > 200) this.lastValues.delete(this.lastValues.keys().next().value as string);
  }

  once<K extends string & keyof TEvents>(event: K, handler: EventHandler<TEvents[K]>): Unsubscribe;
  once(event: string, handler: EventHandler<unknown>): Unsubscribe;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  once(event: string, handler: (data: any, raw?: unknown) => void): Unsubscribe {
    return this.subs.once(event, handler);
  }

  /**
   * Resolve with the next matching event's payload. Works in every tab, never
   * leaks a listener (removed on resolve, timeout and abort), and a throwing
   * `filter` rejects the promise.
   *
   * @example
   * const ready = await ws.waitFor('session.ready', { timeout: 5000 });
   * const mine = await ws.waitFor('order.done', { filter: (o) => o.id === id, signal });
   */
  waitFor<K extends string & keyof TEvents>(event: K, options?: WaitForOptions<TEvents[K]>): Promise<TEvents[K]>;
  waitFor<T = unknown>(event: string, options?: WaitForOptions<T>): Promise<T>;
  waitFor(event: string, options: WaitForOptions<unknown> = {}): Promise<unknown> {
    const { timeout, signal, filter } = options;
    if (signal?.aborted) return Promise.reject(abortReason(signal));
    return new Promise((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const cleanup = () => {
        off();
        if (timer !== undefined) clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
      };
      const onAbort = () => {
        cleanup();
        reject(abortReason(signal!));
      };
      const off = this.subs.on(event, (data: unknown) => {
        try {
          if (filter && !filter(data)) return;
        } catch (e) {
          cleanup();
          reject(e);
          return;
        }
        cleanup();
        resolve(data);
      });
      if (timeout !== undefined) {
        timer = setTimeout(() => {
          cleanup();
          reject(new Error(`SharedWebSocket.waitFor: timeout for "${event}"`));
        }, timeout);
      }
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  off(event: string, handler?: EventHandler): void {
    this.subs.off(event, handler);
  }

  /** Async generator for consuming events. Type-safe with EventMap. */
  stream<K extends string & keyof TEvents>(event: K, signal?: AbortSignal, options?: StreamOptions): AsyncGenerator<TEvents[K]>;
  stream(event: string, signal?: AbortSignal, options?: StreamOptions): AsyncGenerator<unknown>;
  stream(event: string, signal?: AbortSignal, options?: StreamOptions): AsyncGenerator<unknown> {
    return this.subs.stream(event, signal, options);
  }

  /**
   * Send message to server (auto-routed through leader). Type-safe with EventMap.
   *
   * The optional third argument `extras` adds top-level fields to the wire envelope.
   * Use it for protocols that need extra envelope keys like `type`, `channel`, etc.
   *
   * @example
   * // Default shape: { event, data }
   * ws.send('chat.message', { text: 'Hello' });
   * // → { event: 'chat.message', data: { text: 'Hello' } }
   *
   * @example
   * // Pusher/Reverb-style envelope
   * ws.send('group.member_ready',
   *   { member_id: 'abc', ready: true },
   *   { type: 'event', channel: 'public.group.xxx' },
   * );
   * // → {
   * //     type: 'event',
   * //     channel: 'public.group.xxx',
   * //     event: 'group.member_ready',
   * //     data: { member_id: 'abc', ready: true },
   * //   }
   */
  send<K extends string & keyof TEvents>(event: K, data: TEvents[K], extras?: Record<string, unknown>): void;
  send<K extends string>(event: K, data: LooseFor<TEvents, K, unknown>, extras?: Record<string, unknown>): void;
  send(event: string, data: unknown, extras?: Record<string, unknown>): void {
    this.assertExtrasReserved(extras);
    this.sendLimiter?.check(event, data);

    // Per-event serializer transforms data before the frame is built
    const eventSerializer = this.serializers.get(event);
    const serializedData = eventSerializer ? eventSerializer(data) : data;

    this.dispatch('event', { event, data: serializedData, extras: this.withIdempotencyKey(extras) });
  }

  private withIdempotencyKey(extras: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
    const field = this.options.idempotencyField;
    if (!field || (extras && field in extras)) return extras;
    return { ...extras, [field]: generateId() };
  }

  private assertExtrasReserved(extras: Record<string, unknown> | undefined): void {
    if (!extras) return;
    if (this.proto.eventField in extras) {
      throw new Error(
        `SharedWebSocket.send: extras cannot contain reserved key "${this.proto.eventField}" (eventField). ` +
          `Pass the event name as the first argument instead.`,
      );
    }
    if (this.proto.dataField in extras) {
      throw new Error(
        `SharedWebSocket.send: extras cannot contain reserved key "${this.proto.dataField}" (dataField). ` +
          `Pass the payload as the second argument instead.`,
      );
    }
  }

  /** Request/response through server via leader. */
  request<K extends keyof TRequests & string>(
    event: K,
    data: TRequests[K]['data'],
    options?: number | RequestOptions,
  ): Promise<TRequests[K]['response']>;
  request<T = unknown, K extends string = string>(
    event: K,
    data: LooseFor<TRequests, K, unknown>,
    options?: number | RequestOptions,
  ): Promise<T>;
  async request(event: string, data: unknown, options?: number | RequestOptions): Promise<unknown> {
    const opts: RequestOptions = typeof options === 'number' ? { timeout: options } : (options ?? {});
    const timeout = opts.timeout ?? WS_DEFAULTS.REQUEST_TIMEOUT;
    const signal = opts.signal;
    if (signal?.aborted) throw abortReason(signal);
    // If THIS tab owns the socket, answer locally. Routing through the bus
    // would dead-end: `bus.respond` ignores requests from its own tabId, so a
    // leader calling request() would never get a response and always time out.
    if (this.coordinator.isLeader && this.socket) {
      return this.performRequest(event, data, timeout, signal);
    }
    return this.bus.request(BUS.REQUEST, { event, data, timeout }, timeout, signal);
  }

  /**
   * Leader-side request/response over the live socket. Sends the event with a
   * unique top-level `requestId`, then resolves with the matching response
   * frame, or rejects on timeout. Used by both the local `request()` fast-path
   * and the `ws:request` responder for followers.
   *
   * Matching rules (a frame must never resolve someone else's request):
   *  1. `frame.requestId === ours`          → ours.
   *  2. `frame.requestId` set but different → belongs to another request; ignore.
   *  3. no `requestId`, same event name     → legacy echo servers; resolves only
   *     the OLDEST pending request for that event, so concurrent same-event
   *     requests each consume one response instead of all taking the same one.
   */
  private performRequest(event: string, data: unknown, timeout: number, signal?: AbortSignal): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const socket = this.socket;
      if (!socket) {
        reject(new Error('SharedWebSocket.request: no socket on leader'));
        return;
      }
      const requestId = generateId();
      const queue = this.pendingRequestsByEvent.get(event) ?? [];
      queue.push(requestId);
      this.pendingRequestsByEvent.set(event, queue);

      let settled = false;
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        unsub();
        const q = this.pendingRequestsByEvent.get(event);
        if (q) {
          const i = q.indexOf(requestId);
          if (i !== -1) q.splice(i, 1);
          if (q.length === 0) this.pendingRequestsByEvent.delete(event);
        }
        fn();
      };
      const unsub = socket.onMessage((response: unknown) => {
        const res = response as Record<string, unknown> | null | undefined;
        if (!res || typeof res !== 'object') return;
        const echoed = res.requestId;
        let isMine = echoed === requestId;
        if (
          !isMine &&
          echoed === undefined &&
          res[this.proto.eventField] === event &&
          !this.claimedLegacyFrames.has(res) &&
          this.pendingRequestsByEvent.get(event)?.[0] === requestId
        ) {
          // Every pending request sees the same frame object; mark it so the
          // next-oldest request (which becomes head once we settle) can't
          // consume the same response.
          this.claimedLegacyFrames.add(res);
          isMine = true;
        }
        if (isMine) finish(() => resolve(res[this.proto.dataField] ?? response));
      });
      const onAbort = () => finish(() => reject(abortReason(signal!)));
      signal?.addEventListener('abort', onAbort, { once: true });
      const timer = setTimeout(
        () => finish(() => reject(new Error(`SharedWebSocket.request: timeout for "${event}"`))),
        timeout,
      );
      this.framePipeline.transmit('event', { event, data, extras: { requestId } });
    });
  }

  /** Sync state across tabs (no server roundtrip). */
  sync<T>(key: string, value: T): void {
    this.syncStore.set(key, value);
    this.bus.broadcast(BUS.SYNC, { key, value });
  }

  /**
   * Remove a synced key in every tab (and from persisted storage). `onSync`
   * listeners are called with `undefined`. Late-opened tabs won't see the key.
   */
  unsync(key: string): void {
    this.syncStore.delete(key);
    this.bus.broadcast(BUS.SYNC, { key, deleted: true });
  }

  getSync<T>(key: string): T | undefined {
    return this.syncStore.get(key) as T | undefined;
  }

  onSync<T>(key: string, fn: (value: T) => void): Unsubscribe {
    return this.subs.on(syncEventKey(key), fn as EventHandler);
  }

  /**
   * Subscribe to a private/scoped channel. Returns a channel handle with
   * scoped on/send/stream methods. Sends join on subscribe, leave on unsubscribe.
   *
   * @example
   * const chat = ws.channel('chat:room_123');
   * chat.on('message', (msg) => render(msg));
   * chat.send('message', { text: 'Hello' });
   * chat.leave(); // sends leave + unsubscribes
   *
   * @example
   * // Private notifications for tenant
   * const notifications = ws.channel(`tenant:${tenantId}:notifications`);
   * notifications.on('alert', (alert) => showToast(alert));
   */
  channel<TChannelEvents extends EventMap = EventMap>(name: string, options?: { auth?: boolean }): Channel<TChannelEvents> {
    // Set up the ack matcher BEFORE dispatching so we don't miss a fast
    // server response. With no matcher configured, ready resolves
    // synchronously on the next microtask after dispatch.
    const matcher = this.proto.channelAckMatcher;
    const ackTimeout = this.proto.channelAckTimeout ?? WS_DEFAULTS.CHANNEL_ACK_TIMEOUT;
    let cancelReady: ((reason: Error) => void) | undefined;

    const ready = matcher
      ? new Promise<void>((resolve, reject) => {
          let settled = false;
          const settle = (fn: () => void) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            unsubAck();
            fn();
          };
          const unsubAck = this.onRawFrame((frame) => {
            let result: ChannelAckResult;
            try {
              result = matcher(frame, name);
            } catch {
              // matcher exceptions are treated as a hard reject
              result = 'reject';
            }
            if (result === 'ok') settle(() => resolve());
            else if (result === 'reject') settle(() => reject(new Error(`SharedWebSocket: subscribe rejected for channel "${name}"`)));
          });
          const timer = setTimeout(
            () => settle(() => reject(new Error(`SharedWebSocket: subscribe ack timeout for channel "${name}"`))),
            ackTimeout,
          );
          cancelReady = (err: Error) => settle(() => reject(err));
        })
      : Promise.resolve();

    // Avoid noisy unhandled-rejection warnings if the user never awaits ready.
    if (matcher) ready.catch(() => {});

    // Notify server about channel subscription
    this.dispatch('subscribe', { channel: name });

    // Track this channel for incoming-event prefix routing
    this.subscriptions.addChannel(name);

    const self = this;
    const unsubs: Unsubscribe[] = [];
    const isAuth = options?.auth ?? false;
    let left = false;
    const key = (event: string) => `${name}${CHANNEL_KEY_SEP}${event}`;

    const ch: Channel = {
      name,
      ready,
      on(event: string, handler: EventHandler): Unsubscribe {
        const unsub = self.subs.on(key(event), handler);
        unsubs.push(unsub);
        return unsub;
      },
      once(event: string, handler: EventHandler): Unsubscribe {
        const unsub = self.subs.once(key(event), handler);
        unsubs.push(unsub);
        return unsub;
      },
      send(event: string, data: unknown): void {
        // Channel name is passed structurally so a custom frameBuilder can
        // emit it as a top-level wire field (Pusher/Reverb-style). The
        // default builder joins as `${channel}:${event}` for back-compat.
        // Per-event serializers are keyed on the joined name (legacy).
        const joined = `${name}:${event}`;
        self.sendLimiter?.check(joined, data);
        const eventSerializer = self.serializers.get(joined) ?? self.serializers.get(event);
        const serializedData = eventSerializer ? eventSerializer(data) : data;
        self.dispatch('event', { event, data: serializedData, channel: name, extras: self.withIdempotencyKey(undefined) });
      },
      stream(event: string, signal?: AbortSignal, options?: StreamOptions): AsyncGenerator<unknown> {
        return self.subs.stream(key(event), signal, options);
      },
      leave(): void {
        if (left) return;
        left = true;
        cancelReady?.(new Error(`SharedWebSocket: channel "${name}" left before ack`));
        for (const unsub of unsubs) unsub();
        unsubs.length = 0;
        if (isAuth) self.auth.unregisterAuthChannel(name);
        // The socket is shared: only tell the server to leave once no handle in
        // this tab and no other tab still uses the channel.
        void self.subscriptions.releaseChannel(name).then((last) => {
          if (last) self.dispatch('unsubscribe', { channel: name });
        });
      },
    };

    if (isAuth) {
      this.auth.registerAuthChannel(name, ch);
    }

    return ch as unknown as Channel<TChannelEvents>;
  }

  // ─── Topics ──────────────────────────────────────────

  /**
   * Subscribe to a server-side topic. Server will start sending events for this topic.
   * Sends topicSubscribe event (default: "$topic:subscribe").
   *
   * @example
   * ws.subscribe('notifications:orders');
   * ws.subscribe('notifications:payments');
   * ws.subscribe(`user:${userId}:mentions`);
   */
  subscribe(topic: string, options?: { auth?: boolean }): void {
    this.dispatch('topic-subscribe', { topic });
    this.subscriptions.addTopic(topic);
    if (options?.auth) {
      this.auth.registerAuthTopic(topic);
    }
    this.log.debug('[SharedWS] subscribe topic', topic);
  }

  /**
   * Unsubscribe from a server-side topic.
   * Sends topicUnsubscribe event (default: "$topic:unsubscribe").
   */
  unsubscribe(topic: string): void {
    this.auth.unregisterAuthTopic(topic);
    void this.subscriptions.releaseTopic(topic).then((last) => {
      if (last) this.dispatch('topic-unsubscribe', { topic });
    });
    this.log.debug('[SharedWS] unsubscribe topic', topic);
  }

  // ─── Push Notifications ─────────────────────────────

  /**
   * Subscribe to an event and show notifications.
   *
   * **target** controls which tab(s) display the notification:
   * - `'active'` — only the currently visible tab (default for render)
   * - `'leader'` — only the leader tab (default for browser Notification)
   * - `'all'` — every tab (for critical alerts)
   *
   * @example
   * // Custom render — sonner toast on active tab only
   * ws.push('notification', {
   *   render: (n) => toast(n.title),
   *   target: 'active',  // default for render
   * });
   *
   * @example
   * // Critical alert — show in ALL tabs
   * ws.push('payment.failed', {
   *   render: (n) => toast.error('Payment failed!'),
   *   target: 'all',
   * });
   *
   * @example
   * // Browser Notification — only from leader
   * ws.push('order.created', {
   *   title: (order) => `New Order #${order.id}`,
   *   target: 'leader',  // default for browser Notification
   * });
   *
   * @example
   * // Both render + native with different targets
   * ws.push('order.created', {
   *   render: (order) => toast(`Order #${order.id}`),  // active tab
   *   title: (order) => `New Order #${order.id}`,      // leader → native
   * });
   */
  push<T = unknown>(event: string, config: PushConfig<T>): Unsubscribe {
    return this.pushManager.push(event, config);
  }

  /**
   * Ask the user for permission to show native notifications (`ws.push` with a
   * `title`). `push()` no longer prompts by itself — call this from a user
   * gesture such as a button click, or the browser will ignore it.
   *
   * @example
   * enableAlertsButton.onclick = async () => {
   *   if ((await ws.requestNotificationPermission()) === 'granted') showToast('Alerts on');
   * };
   */
  requestNotificationPermission(): Promise<NotificationPermission | 'unsupported'> {
    return this.pushManager.requestPermission();
  }

  disconnect(): void {
    this[Symbol.dispose]();
  }

  // ─── Frame Pipeline ─────────────────────────────────
  //
  // dispatch(kind, payload) is the single entry point for all outgoing
  // frames (events, channel join/leave, topic sub/unsub, auth login/logout).
  // - On the leader, it calls transmit() which builds the frame, runs
  //   outgoing middleware, and writes to the socket.
  // - On followers, it forwards { kind, payload } over BroadcastChannel;
  //   the leader's bus subscriber re-enters transmit() so middleware
  //   runs in exactly one place regardless of which tab originated.
  //
  // The actual wire shape is decided by frameBuilder (custom) or
  // defaultFrameBuilder (legacy two-key { event, data } envelope).

  /**
   * Subscribe to every raw incoming frame (post-deserialize). Used by
   * `Channel.ready`'s ack matcher. Internal — not part of the public API.
   */
  private onRawFrame(fn: (raw: unknown) => void): Unsubscribe {
    this.rawFrameListeners.add(fn);
    return () => { this.rawFrameListeners.delete(fn); };
  }

  /**
   * Route a structured frame: the leader transmits directly via the frame
   * pipeline; followers hand it to the outbox, which buffers (event kinds) and
   * forwards over the bus for the leader to write.
   */
  private dispatch(kind: FrameKind, payload: FramePayload): void {
    if (this.coordinator.isLeader && this.socket) {
      this.framePipeline.transmit(kind, payload);
      return;
    }
    this.outbox.route(kind, payload);
  }

  /** authTransport wiring shared by both socket kinds. */
  private authTransportOptions() {
    return {
      authTransport: this.options.authTransport,
      authSubprotocolPrefix: this.options.authSubprotocolPrefix,
      // first-message: build the auth frame through frameBuilder + outgoing
      // middleware so it matches the app's wire format (null = dropped).
      buildAuthFrame: (token: string) => this.framePipeline.buildOutgoing('auth-login', { data: token }),
      // Never include the token: the error is either the user's own auth() error
      // or one of our transport errors, which are token-free by construction.
      onAuthError: (err: unknown) => this.log.warn('[SharedWS] connect-time auth failed:', err instanceof Error ? err.message : '(non-Error thrown)'),
    };
  }

  private createSocket(): SocketAdapter {
    const socketOptions = {
      protocols: this.options.protocols,
      reconnect: this.options.reconnect,
      reconnectMaxDelay: this.options.reconnectMaxDelay,
      reconnectMaxRetries: this.options.reconnectMaxRetries,
      authFailureCloseCodes: this.options.authFailureCloseCodes,
      heartbeatInterval: this.options.heartbeatInterval,
      heartbeatTimeout: this.options.heartbeatTimeout,
      connectTimeout: this.options.connectTimeout,
      sendBuffer: this.options.sendBuffer,
      messageTtl: this.options.messageTtl,
      onExpire: (frame: unknown) => this.noteExpired(frame),
      pingPayload: this.proto.ping,
    };

    if (this.options.useWorker) {
      // WebSocket runs in a Web Worker — main thread stays free
      return new WorkerSocket(this.url, {
        ...socketOptions,
        workerUrl: this.options.workerUrl,
        auth: this.options.auth,
        authToken: this.staticTokenCleared ? undefined : this.options.authToken,
        guest: this.guest,
        authParam: this.options.authParam,
        ...this.authTransportOptions(),
      });
    }

    // WebSocket runs in main thread (default)
    return new SharedSocket(this.url, {
      ...socketOptions,
      auth: this.options.auth,
      authToken: this.staticTokenCleared ? undefined : this.options.authToken,
      guest: this.guest,
      authParam: this.options.authParam,
      ...this.authTransportOptions(),
      serialize: this.options.serialize,
      deserialize: this.options.deserialize,
    });
  }

  private handleBecomeLeader(): void {
    this.log.info('[SharedWS] 👑 became leader');
    this.socket = this.createSocket();
    this.framePipeline.setSocket(this.socket);
    this.auth.startRefresh();

    this.socket.onMessage((raw: unknown) => {
      this.lastMessageAt = Date.now();
      const envelope = this.incoming.process(raw);
      if (envelope) this.bus.broadcast(BUS.MESSAGE, envelope);
    });

    this.socket.onStateChange((state: string) => {
      this.log.info('[SharedWS]', state === 'connected' ? '✓ connected' : state === 'reconnecting' ? '🔄 reconnecting' : state === 'failed' ? '✗ reconnect failed' : `state: ${state}`);
      switch (state) {
        case 'connecting':
          this.bus.broadcast(BUS.LIFECYCLE, { type: 'connecting' });
          break;
        case 'connected':
          this.bus.broadcast(BUS.LIFECYCLE, { type: 'connect' });
          void this.onConnected();
          break;
        case 'closed':
          this.bus.broadcast(BUS.LIFECYCLE, { type: 'disconnect' });
          break;
        case 'reconnecting':
          this.reconnectCount++;
          this.bus.broadcast(BUS.LIFECYCLE, { type: 'reconnecting' });
          break;
        case 'failed':
          this.bus.broadcast(BUS.LIFECYCLE, { type: 'reconnectFailed' });
          this.bus.broadcast(BUS.LIFECYCLE, { type: 'disconnect' });
          break;
      }
    });

    // Replace any stale responder from a previous promotion, then register a
    // fresh one bound to the new socket. Stored outside `cleanups` so it's torn
    // down on leadership loss (see handleLoseLeadership).
    this.requestResponderCleanup?.();
    this.requestResponderCleanup = this.bus.respond<{ event: string; data: unknown; timeout?: number }, unknown>(
      BUS.REQUEST,
      // Swallow a rejection (timeout / no socket) to undefined: the follower
      // that asked has its own bus.request timeout and will have given up, so
      // the late response is dropped anyway. Avoids an unhandled rejection.
      (req) => this.performRequest(req.event, req.data, req.timeout ?? WS_DEFAULTS.REQUEST_TIMEOUT).catch(() => undefined),
    );

    void this.socket.connect();
  }

  /**
   * Re-establish all server-side state on the freshly connected leader socket:
   *   1. auth-login (so server accepts subsequent joins on auth channels)
   *   2. channel-join for the union of channels held by ALL surviving tabs
   *   3. topic-subscribe for the union of topics held by ALL surviving tabs
   *
   * The union covers leader handover: when a follower with handlers is
   * promoted, no tab's subscriptions get silently dropped. Frames are sent
   * in FIFO order over the single WebSocket, so auth precedes the joins
   * that depend on it.
   */
  /**
   * Orchestrate post-connect recovery: replay subscriptions first (so the
   * server is ready to route events for any channels we still care about),
   * then drain follower-pending dispatches that didn't reach the previous
   * leader's socket.
   */
  private async onConnected(): Promise<void> {
    if (!this.socket) return;
    const socket = this.socket;
    // The same socket object survives reconnect(), so identity alone can't tell
    // two consecutive 'connected' events apart. A per-connect token lets a
    // superseded run bail out instead of replaying alongside the newer one
    // (which double-sent follower frames on a fast reconnect).
    const connection = ++this.connectionSeq;
    const stillValid = () => this.socket === socket && this.connectionSeq === connection;

    // Ids seen before this connection opened: ones arriving during the join
    // replay window belong to THIS connection and need no catch-up.
    const resumeFrom = this._lastEventId;
    // 1. Re-authenticate first so subsequent auth-channel joins succeed.
    // With the 'first-message' transport the connect itself already carried the
    // token (auth()/authToken) as the first frame, so a second login would be a duplicate.
    const loggedInOnConnect =
      this.options.authTransport === 'first-message' &&
      !this.guest &&
      Boolean(this.options.auth || (this.options.authToken && !this.staticTokenCleared));
    if (!loggedInOnConnect) this.auth.reauthenticate();
    // 2. Replay the union of channels/topics across all surviving tabs.
    await this.subscriptions.replay(stillValid);
    // 2b. Ask the server to replay what this app missed while disconnected.
    if (stillValid()) this.sendResume(resumeFrom); // a superseded run must not send a duplicate
    // 3. Drain follower-pending dispatches that didn't reach the old leader.
    await this.outbox.replay(stillValid);
  }

  /** Last event id seen by this tab (needs the `resume` option), or `null`. */
  get lastEventId(): string | null {
    return this._lastEventId;
  }

  /** A queued send was dropped for exceeding `messageTtl`. */
  private noteExpired(frame: unknown): void {
    this.expiredCount++;
    this.log.debug('[SharedWS] ✗ queued send expired (messageTtl)', frame);
    const cb = this.options.onExpire;
    if (!cb) return;
    try {
      cb(frame);
    } catch (e) {
      reportHandlerError(e);
    }
  }

  private trackEventId(raw: unknown): void {
    const resume = this.options.resume;
    if (!resume) return;
    const field = resume === true ? 'id' : (resume.idField ?? 'id');
    const id = (raw as Record<string, unknown> | null | undefined)?.[field];
    if (typeof id === 'string' || typeof id === 'number') this._lastEventId = String(id);
  }

  private sendResume(lastEventId: string | null): void {
    const resume = this.options.resume;
    if (!resume || lastEventId === null) return;
    const event = resume === true ? 'resume' : (resume.event ?? 'resume');
    this.framePipeline.transmit('event', { event, data: { lastEventId } });
  }

  private handleLoseLeadership(): void {
    this.auth.stopRefresh();
    this.requestResponderCleanup?.();
    this.requestResponderCleanup = null;
    if (this.socket) {
      this.socket[Symbol.dispose]();
      this.socket = null;
    }
    this.framePipeline.setSocket(null);
  }

  [Symbol.dispose](): void {
    if (this.disposed) return;
    this.disposed = true;
    this.domListeners.abort(); // removes document/window listeners
    this.requestResponderCleanup?.();
    this.requestResponderCleanup = null;

    this.coordinator[Symbol.dispose]();
    this.tabState[Symbol.dispose]();
    this.auth[Symbol.dispose]();
    this.outbox[Symbol.dispose]();
    this.subscriptions[Symbol.dispose]();
    this.framePipeline.setSocket(null);

    if (this.socket) {
      this.socket[Symbol.dispose]();
      this.socket = null;
    }

    for (const unsub of this.cleanups) unsub();
    this.cleanups = [];
    this.subs[Symbol.dispose]();
    this.bus[Symbol.dispose]();
    this.syncStore.clear();
    this.lastValues.clear();
    this.patternHandlers.clear();
    this.rawFrameListeners.clear();
  }
}
