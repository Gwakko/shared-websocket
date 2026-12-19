export type SocketState = 'connecting' | 'connected' | 'reconnecting' | 'closed' | 'failed';
export type TabRole = 'leader' | 'follower';
export type Unsubscribe = () => void;
/**
 * Event handler. Receives the extracted `data` (per `dataField`) plus the
 * full raw envelope as a second argument. Use `raw` to access top-level
 * fields outside `dataField` (e.g. `id`, `kind`, `channel`, `type`).
 */
export type EventHandler<T = unknown> = (data: T, raw?: unknown) => void;

/** Type-safe event map. Keys are event names, values are payload types. */
export type EventMap = Record<string, unknown>;

/**
 * Payload type for the permissive "untyped name" overloads: `V` when the map is
 * open (the default) or the event name is not declared, `never` for a DECLARED
 * name, so a wrong payload for a known event is an error instead of silently
 * matching the loose overload.
 */
export type LooseFor<TMap, K extends string, V> = string extends keyof TMap ? V : K extends keyof TMap ? never : V;

/** Maps a request event name to its payload and response types. */
export type RequestMap = Record<string, { data: unknown; response: unknown }>;

/** Options for resuming the event stream after a reconnect. */
export interface ResumeOptions {
  /** Top-level field of incoming frames that carries a monotonic event id (default `'id'`). */
  idField?: string;
  /** Event name of the resume request frame (default `'resume'`). */
  event?: string;
}

/** Options for persisting `sync()` values across reloads / full browser restarts. */
export interface SyncPersistOptions {
  /** Storage key for the single JSON blob (default `'shared-ws:sync'`). */
  storageKey?: string;
  /** Only persist these sync keys (default: all). Do NOT persist secrets. */
  keys?: string[];
  /** Storage backend (default `localStorage`). */
  storage?: Pick<Storage, 'getItem' | 'setItem'>;
}

/** Client-side guard rails for `send()` (per tab). */
export interface SendLimits {
  /** Max payload size in bytes (UTF-8 of text/JSON, byteLength of binary, Blob.size). */
  maxMessageSize?: number;
  /** Sliding window: at most `count` sends per `per` ms. */
  maxRate?: { count: number; per: number };
}

/** Handler for `onPattern()`: payload, the matched event name, and the raw frame. */
export type PatternHandler<T = unknown> = (data: T, event: string, raw?: unknown) => void;

/** Options for `on()`. */
export interface OnOptions {
  /** Also call the handler right away with the last payload of this event (needs `keepLast`). */
  replay?: boolean;
}

/** Options for `whenConnected()`. */
export interface WhenConnectedOptions {
  /** Reject with a timeout error after this many ms (default: wait forever). */
  timeout?: number;
  /** Reject with `signal.reason` (AbortError by default) when aborted. */
  signal?: AbortSignal;
}

/** Options for `waitFor()`. */
export interface WaitForOptions<T = unknown> {
  /** Reject with a timeout error after this many ms (default: wait forever). */
  timeout?: number;
  /** Reject with `signal.reason` (AbortError by default) when aborted. */
  signal?: AbortSignal;
  /** Resolve only for the first event this returns `true` for. */
  filter?: (data: T) => boolean;
}

/** Options for `request()`. A bare number is still accepted as the timeout. */
export interface RequestOptions {
  /** Timeout in ms (default 10s). */
  timeout?: number;
  /** Abort the request: the promise rejects with `signal.reason` (AbortError by default). */
  signal?: AbortSignal;
}

export interface BusMessage {
  id: string;
  source: string;
  topic: string;
  type: 'publish' | 'request' | 'response' | 'broadcast';
  data: unknown;
  timestamp: number;
}

/**
 * Logger interface — inject your own logger (console, pino, winston, Sentry).
 *
 * @example
 * // Default: console
 * { logger: console }
 *
 * @example
 * // Sentry breadcrumbs
 * {
 *   logger: {
 *     debug: (msg, ...args) => Sentry.addBreadcrumb({ message: msg, data: args, level: 'debug' }),
 *     info:  (msg, ...args) => Sentry.addBreadcrumb({ message: msg, data: args, level: 'info' }),
 *     warn:  (msg, ...args) => Sentry.addBreadcrumb({ message: msg, data: args, level: 'warning' }),
 *     error: (msg, ...args) => Sentry.captureException(args[0] ?? new Error(msg)),
 *   }
 * }
 *
 * @example
 * // Pino
 * import pino from 'pino';
 * { logger: pino({ name: 'shared-ws' }) }
 */
export interface Logger {
  debug(message: string, ...args: unknown[]): void;
  info(message: string, ...args: unknown[]): void;
  warn(message: string, ...args: unknown[]): void;
  error(message: string, ...args: unknown[]): void;
}

/** Middleware function — transform or inspect messages. Return null to drop. */
export type Middleware<T = unknown> = (message: T) => T | null;

/**
 * Kinds of frames the library emits. Lets `EventProtocol.frameBuilder`
 * take full control over the wire shape per kind — e.g. produce flat
 * `{ type, channel, event, data }` envelopes for Pusher/Reverb/custom
 * servers instead of the default `{ event, data }` two-key wrapper.
 */
export type FrameKind =
  | 'event'              // user payload via ws.send / Channel.send
  | 'subscribe'          // channel join
  | 'unsubscribe'        // channel leave
  | 'topic-subscribe'    // topic subscribe
  | 'topic-unsubscribe'  // topic unsubscribe
  | 'auth-login'         // authenticate(token)
  | 'auth-logout';       // deauthenticate()

/**
 * Structured payload passed to `frameBuilder`. Fields are populated
 * based on `kind`:
 *
 *   - `event`              → `{ event, data, channel?, extras? }`
 *                            `channel` is set when sent via `Channel.send`.
 *   - `subscribe`/`unsubscribe`        → `{ channel, extras? }`
 *   - `topic-subscribe`/`topic-unsubscribe` → `{ topic, extras? }`
 *   - `auth-login`         → `{ data: token, extras? }` (`data` is the raw token)
 *   - `auth-logout`        → `{ extras? }`
 */
export interface FramePayload {
  /** Channel name. Set for subscribe/unsubscribe and channel-scoped events. */
  channel?: string;
  /** Topic name. Set for topic-subscribe/topic-unsubscribe. */
  topic?: string;
  /** Bare event name (without channel prefix). Set for `kind: 'event'`. */
  event?: string;
  /** Payload — user data, auth token, etc. */
  data?: unknown;
  /** Extra top-level fields to merge into the wire envelope. */
  extras?: Record<string, unknown>;
}

export interface SharedWebSocketOptions<TEvents extends EventMap = EventMap> {
  protocols?: string[];
  reconnect?: boolean;
  reconnectMaxDelay?: number;
  /** Max reconnect attempts before giving up (default: Infinity — retry forever). */
  reconnectMaxRetries?: number;
  /**
   * WebSocket close codes that indicate "auth failed — don't retry."
   * On these codes the library sets state to 'failed' and stops auto-reconnect
   * instead of looping with the same expired credentials. Default: `[1008]`
   * (PolicyViolation). Add 4xxx app-specific codes if your server uses them.
   *
   * To recover, call `ws.authenticate(newToken)` (auto-reconnects when
   * the local tab is the leader) or `ws.reconnect()` directly.
   */
  authFailureCloseCodes?: number[];
  heartbeatInterval?: number;
  /**
   * Liveness watchdog (ms). When `> 0`, the leader force-reconnects if no
   * inbound message (server data or a pong) arrives within this window —
   * catching silently-dropped connections that never fire `onclose` (sleep,
   * network switch, captive portal). Requires the server to send periodic
   * data or answer the heartbeat ping; set it comfortably above
   * `heartbeatInterval` (e.g. 2–3×). Default: disabled.
   */
  heartbeatTimeout?: number;
  /**
   * Give up on a connection attempt that has not opened after this many ms and
   * retry through the normal backoff. Browsers can wait minutes on a black-holed
   * network before failing. Default: 0 (browser default).
   */
  connectTimeout?: number;
  electionTimeout?: number;
  leaderHeartbeat?: number;
  leaderTimeout?: number;
  /**
   * When a tab becomes visible again after being idle, ping the current
   * leader and re-elect this tab if no healthy leader answers within this
   * window (ms). Guards against the case where a backgrounded leader's
   * timers were throttled and its socket silently died, so followers never
   * saw the heartbeat lapse and the connection stayed stuck. Default: 1500.
   */
  leaderPingTimeout?: number;
  /**
   * Use the Web Locks API to detect a dead leader instantly. The leader holds
   * an exclusive lock; when its tab closes or crashes the browser releases it
   * and a follower starts an election immediately instead of waiting out
   * `leaderTimeout` (5s). Purely an accelerator: the normal election still
   * picks the winner. Ignored where `navigator.locks` is unavailable. Default: false.
   */
  leaderLock?: boolean;
  /**
   * Verify the leader (and take over if it's unresponsive) whenever this tab
   * becomes active again. Set to `false` to disable the active-tab recovery
   * and rely solely on heartbeat timeout. Default: `true`.
   */
  recoverOnActivate?: boolean;
  sendBuffer?: number;
  /**
   * Time-to-live (ms) for sends queued while the connection is down. After a
   * reconnect, anything that waited longer than this is dropped instead of being
   * delivered late (stale "typing" pings, cursor positions…). Applies to the
   * leader's send buffer (main thread and worker) and to the follower outbox.
   * Default: 0 (keep until delivered or evicted by `sendBuffer` / `outboundBufferSize`).
   */
  messageTtl?: number;
  /**
   * Called with each queued send dropped for exceeding `messageTtl` (the wire
   * frame for the leader's buffer, the frame payload for the follower outbox).
   * Also counted in `ws.stats.expired`. Runs in the tab that owned the queue.
   */
  onExpire?: (frame: unknown) => void;
  /** Auth token provider — called before each connect/reconnect. */
  auth?: () => string | Promise<string>;
  /** Static auth token (alternative to auth callback). */
  authToken?: string;
  /** Query parameter name for the token (default: "token"). Used by `authTransport: 'query'`. */
  authParam?: string;
  /**
   * How the `auth` / `authToken` token reaches the server at connect time
   * (default `'query'`, unchanged from earlier versions):
   *
   * - `'query'` — `?token=…` in the URL. Simple, but URLs are commonly written to
   *   proxy / load-balancer / server access logs.
   * - `'subprotocol'` — sent as an extra `Sec-WebSocket-Protocol` value
   *   (`authSubprotocolPrefix` + token). Keeps it out of the URL; the server must
   *   read it from the header and echo ONE offered subprotocol in its response,
   *   otherwise the browser aborts the handshake. The token must consist of RFC 7230
   *   token characters (a JWT / base64url string is fine).
   * - `'first-message'` — the URL carries no token; the first frame on the open
   *   socket is the `auth-login` frame (built through `frameBuilder` and outgoing
   *   middleware, so it matches your wire format). Safest for logs; your server
   *   must keep the socket unauthenticated until that frame arrives.
   */
  authTransport?: 'query' | 'subprotocol' | 'first-message';
  /** Prefix for the subprotocol value with `authTransport: 'subprotocol'` (default: `"bearer."`). */
  authSubprotocolPrefix?: string;
  /**
   * Optional. Periodic token refresh — runs on the leader tab only on a
   * self-scheduling timer. When it fires and the connection is currently
   * authenticated, the returned token is passed to `authenticate()` so the
   * server sees the new credentials before the old one expires. Falls back to
   * `auth` if unset.
   *
   * Browsers throttle (or freeze) timers in backgrounded tabs, so the timer
   * alone can lapse on a long-idle leader. To compensate, a refresh that is
   * overdue by at least one interval is also triggered when the tab becomes
   * visible again.
   *
   * Use this for long-running tabs where the server would otherwise
   * close with an auth-failure code mid-session. Pair with a sensible
   * interval — typically ~80% of your token TTL (e.g. 48 minutes for a
   * 60-minute token).
   *
   * If the callback throws, the failure is logged at `warn` and the
   * timer keeps running for the next interval; the server will still
   * close on its own when the token expires, at which point
   * `authFailureCloseCodes` and `ws.authenticate(...)` handle recovery.
   */
  refresh?: () => string | Promise<string>;
  /**
   * Refresh interval in milliseconds. Disabled when unset or `<= 0`.
   * No default — opt-in.
   */
  refreshTokenInterval?: number;
  /**
   * Max number of follower-routed dispatches each tab buffers locally for
   * replay across leader handover. When the leader dies between receiving
   * a follower's dispatch and writing it to the socket, the new leader
   * gathers pending entries from all tabs and replays them. Cap protects
   * memory; oldest entries are dropped on overflow. Set to `0` to disable
   * the buffer entirely. Default: 100.
   *
   * Note: the replay is at-least-once — a leader that dies AFTER socket
   * write but BEFORE broadcasting "flushed" will cause a duplicate. Make
   * server-side handlers idempotent if duplicates would matter.
   */
  outboundBufferSize?: number;
  /** Run WebSocket inside a Web Worker (offloads JSON parsing, heartbeat from main thread). */
  useWorker?: boolean;
  /** Custom worker URL (if useWorker is true and you want to provide your own worker file). */
  workerUrl?: string | URL;
  /** Override event/field names for server protocol compatibility. */
  events?: Partial<EventProtocol>;
  /** Enable debug logging (default: false). */
  debug?: boolean;
  /** Custom logger (default: console). Supports any logger with debug/info/warn/error. */
  logger?: Logger;
  /**
   * Reject oversized or too-frequent `send()` calls in the calling tab with a
   * `SendLimitError` (nothing is sent). Does not apply to request()/stream().
   */
  sendLimits?: SendLimits;
  /**
   * Name of an envelope field to stamp every `send()` with a unique id
   * (e.g. `'messageId'`). The id is fixed when `send()` is called and travels
   * with the frame through outbox retries and leader handovers, so the server
   * can de-duplicate the at-least-once re-deliveries. A value passed in
   * `extras` under the same name wins.
   */
  idempotencyField?: string;
  /**
   * Reconnect immediately when the browser fires `online` while the leader
   * socket is `reconnecting` or `failed`, instead of waiting for the next
   * backoff attempt (retries burned while offline can leave it `failed`).
   * Default: true. Set `false` to opt out.
   */
  reconnectOnOnline?: boolean;
  /**
   * Remember the last payload of incoming events so late consumers can read it
   * with `latest(event)` or `on(event, fn, { replay: true })`. `true` keeps every
   * event name (at most 200, oldest evicted); an array keeps only those names.
   * Held per tab, in memory. Default: off.
   */
  keepLast?: boolean | string[];
  /**
   * Resume the stream after a reconnect or leader handover. Every tab tracks
   * the last event id it saw (`resume.idField` on incoming frames); when the
   * socket reconnects, after auth and channel/topic re-joins, the leader sends
   * `{ event: 'resume', data: { lastEventId } }` so the server can replay what
   * was missed. The server must support it. Nothing is sent before the first
   * id has been seen. Default: off.
   */
  resume?: boolean | ResumeOptions;
  /**
   * Persist `sync()` values (JSON) so they survive a reload and a time when no
   * tab is open. Restored values are seeded before listeners attach; live tabs'
   * values still win via the late-joiner snapshot. Default: off.
   */
  syncPersist?: boolean | SyncPersistOptions;
  /** Called when an incoming frame is dropped by a `validate()` rule. */
  onInvalid?: (event: string, data: unknown) => void;
  /**
   * Custom serializer for outgoing messages (default: JSON.stringify).
   * Use for MessagePack, Protobuf, or any binary format.
   */
  serialize?: (data: unknown) => string | ArrayBuffer | Blob;
  /**
   * Custom deserializer for incoming messages (default: JSON.parse).
   * Receives raw WebSocket data (string or ArrayBuffer).
   */
  deserialize?: (raw: string | ArrayBuffer) => unknown;
}

/** Serializer/Deserializer pair. */
export interface Codec {
  serialize: (data: unknown) => string | ArrayBuffer | Blob;
  deserialize: (raw: string | ArrayBuffer) => unknown;
}

/** Configurable event names and field mappings for server protocol. */
export interface EventProtocol {
  /** Field name for event type in messages (default: "event"). */
  eventField: string;
  /** Field name for payload in messages (default: "data"). */
  dataField: string;
  /** Event name sent when joining a channel (default: "$channel:join"). */
  channelJoin: string;
  /** Event name sent when leaving a channel (default: "$channel:leave"). */
  channelLeave: string;
  /** Heartbeat payload sent to keep connection alive (default: { type: "ping" }). */
  ping: unknown;
  /** Fallback event name when message has no event field (default: "message"). */
  defaultEvent: string;
  /** Event name for topic subscribe (default: "$topic:subscribe"). */
  topicSubscribe: string;
  /** Event name for topic unsubscribe (default: "$topic:unsubscribe"). */
  topicUnsubscribe: string;
  /** Event name sent when authenticating at runtime (default: "$auth:login"). */
  authLogin: string;
  /** Event name sent when deauthenticating (default: "$auth:logout"). */
  authLogout: string;
  /** Event name server sends to revoke auth (default: "$auth:revoked"). */
  authRevoked: string;
  /**
   * Optional. Takes full control of outgoing frame shape per `FrameKind`.
   * If unset, the default builder reproduces the legacy two-key envelope:
   *   `{ ...extras, [eventField]: <event-name>, [dataField]: <data> }`
   * using `channelJoin` / `channelLeave` / `topicSubscribe` / etc. for
   * control-frame event names.
   *
   * Return-value contract:
   *   - any concrete value → use as the wire frame
   *   - `null`              → drop the frame (intentional filter / no-op)
   *   - `undefined`         → fall back to the library default for this kind
   *
   * @example Flat envelope (Pusher / Reverb / custom Go server)
   * frameBuilder: (kind, p) => {
   *   switch (kind) {
   *     case 'subscribe':    return { type: 'subscribe',   channel: p.channel };
   *     case 'unsubscribe':  return { type: 'unsubscribe', channel: p.channel };
   *     case 'auth-login':   return { type: 'auth',        token: p.data };
   *     case 'auth-logout':  return { type: 'logout' };
   *     case 'event':
   *       return p.channel
   *         ? { type: 'event', channel: p.channel, event: p.event, data: p.data, ...p.extras }
   *         : { type: 'event', event: p.event, data: p.data, ...p.extras };
   *     default: return undefined; // unknown kind → library default
   *   }
   * }
   */
  frameBuilder?: (kind: FrameKind, payload: FramePayload) => unknown;
  /**
   * Optional. If provided, `channel(name).ready` waits for an incoming
   * frame this matcher classifies as `'ok'` before resolving. Returns:
   *   - `'ok'`       → resolve.
   *   - `'reject'`   → reject with a "subscribe rejected" error.
   *   - `'pending'`  → keep watching subsequent frames.
   *
   * Without a matcher, `Channel.ready` resolves immediately after the
   * subscribe frame is dispatched — appropriate for fire-and-forget
   * servers that don't send subscribe acks.
   *
   * @example Phoenix `phx_reply`
   * channelAckMatcher: (frame, channel) => {
   *   const f = frame as { topic: string; event: string; payload: { status: 'ok' | 'error' } };
   *   if (f.topic !== channel) return 'pending';
   *   if (f.event !== 'phx_reply') return 'pending';
   *   return f.payload.status === 'ok' ? 'ok' : 'reject';
   * }
   */
  channelAckMatcher?: (frame: unknown, channel: string) => ChannelAckResult;
  /** Timeout in ms for `Channel.ready` when `channelAckMatcher` is set. Default: 5000. */
  channelAckTimeout?: number;
}

/** Push notification options. */
export interface PushNotificationOptions {
  /** Only show from leader tab (default: true). Prevents duplicate notifications. */
  leaderOnly?: boolean;
  /** Only show when tab is hidden (default: true). */
  onlyWhenHidden?: boolean;
  /** Default icon for notifications. */
  icon?: string;
  /** Use event field as notification tag for deduplication. */
  tagField?: string;
}

/** Lifecycle event handlers for useSocketLifecycle / onConnect / etc. */
export interface SocketLifecycleHandlers {
  onConnect?: () => void;
  onDisconnect?: () => void;
  onReconnecting?: () => void;
  /** Called when auto-reconnect gives up after exhausting reconnectMaxRetries. */
  onReconnectFailed?: () => void;
  onLeaderChange?: (isLeader: boolean) => void;
  onError?: (error: unknown) => void;
  /** Called when this tab becomes visible/focused. */
  onActive?: () => void;
  /** Called when this tab goes to background/hidden. */
  onInactive?: () => void;
  /** Called on any visibility change. */
  onVisibilityChange?: (isActive: boolean) => void;
  /** Called when auth state changes (authenticate/deauthenticate/server revocation). */
  onAuthChange?: (authenticated: boolean) => void;
}

/**
 * Result returned by `EventProtocol.channelAckMatcher` for each
 * incoming frame while a `Channel` is awaiting its subscribe ack.
 *
 *   - `'ok'`      → resolve `Channel.ready`, stop watching.
 *   - `'reject'`  → reject `Channel.ready` with a "subscribe rejected"
 *                   error, stop watching.
 *   - `'pending'` → keep watching for subsequent frames.
 */
export type ChannelAckResult = 'ok' | 'reject' | 'pending';

/** Scoped channel handle for private/topic-based subscriptions. */
/**
 * A channel handle. Pass an event map to type its events:
 * `ws.channel<{ message: Msg; typing: { userId: string } }>('chat:1')`.
 */
export interface Channel<TEvents extends EventMap = EventMap> {
  readonly name: string;
  /**
   * Resolves once the server has accepted the subscription. By default
   * (no `channelAckMatcher` configured) this resolves immediately after
   * the subscribe frame is dispatched — fire-and-forget servers don't
   * send acks. Configure `EventProtocol.channelAckMatcher` to wait for
   * a real ack frame; the promise then rejects on a matched
   * "rejected" frame, on `channelAckTimeout`, or if `.leave()` is
   * called before the ack arrives.
   */
  readonly ready: Promise<void>;
  on<K extends string & keyof TEvents>(event: K, handler: EventHandler<TEvents[K]>): Unsubscribe;
  on(event: string, handler: EventHandler): Unsubscribe;
  once<K extends string & keyof TEvents>(event: K, handler: EventHandler<TEvents[K]>): Unsubscribe;
  once(event: string, handler: EventHandler): Unsubscribe;
  send<K extends string & keyof TEvents>(event: K, data: TEvents[K]): void;
  send<K extends string>(event: K, data: LooseFor<TEvents, K, unknown>): void;
  stream<K extends string & keyof TEvents>(event: K, signal?: AbortSignal, options?: StreamOptions): AsyncGenerator<TEvents[K]>;
  stream(event: string, signal?: AbortSignal, options?: StreamOptions): AsyncGenerator<unknown>;
  leave(): void;
}

/** Options for `stream()` — back-pressure for slow consumers. */
export interface StreamOptions {
  /**
   * Maximum number of events buffered while the consumer is busy. Must be a
   * positive integer. Default: unbounded (no events are ever dropped).
   * When the buffer is full, `overflow` decides which event is discarded.
   */
  maxQueue?: number;
  /**
   * What to discard when the buffer is full (only with `maxQueue`):
   * - `'drop-oldest'` (default) — keep the freshest events (live data: prices, presence)
   * - `'drop-newest'` — keep the earliest events (ordered work where the head matters)
   */
  overflow?: 'drop-oldest' | 'drop-newest';
  /**
   * Called synchronously with each event discarded because the buffer was full
   * (the evicted old event for `'drop-oldest'`, the incoming one for
   * `'drop-newest'`). Use it to count/log drops. Errors it throws are reported
   * via `reportError` and never affect the stream. Ignored without `maxQueue`.
   */
  onOverflow?: (dropped: unknown) => void;
}

/** Snapshot returned by `ws.stats`. Frame counters cover the socket this tab owns as leader. */
export interface SocketStats {
  role: TabRole;
  state: SocketState;
  /** Frames written to the socket by this tab while it was leader. */
  framesSent: number;
  /** Frames received from the server and delivered to tabs. */
  framesReceived: number;
  /** Outgoing frames dropped by frameBuilder/middleware. */
  outgoingDropped: number;
  /** Incoming frames dropped by middleware, the reserved-name guard or `validate()`. */
  incomingDropped: number;
  /** Times the leader socket entered `reconnecting`. */
  reconnects: number;
  /** Queued sends dropped for exceeding `messageTtl`. */
  expired: number;
  /** Follower sends buffered in this tab, awaiting delivery by the leader. */
  pendingOutbox: number;
  /** Epoch ms of the last server frame seen by this tab as leader, or null. */
  lastMessageAt: number | null;
}
