import { callAll, reportHandlerError } from './utils/safe';
import './utils/disposable';
import { backoff } from './utils/backoff';
import { SOCKET_DEFAULTS } from './constants';
import { applyAuthTransport, DEFAULT_SUBPROTOCOL_PREFIX, type AuthTransport, type ConnectParams } from './utils/authTransport';
import type { SocketState, Unsubscribe, EventHandler } from './types';

interface SharedSocketOptions {
  protocols?: string[];
  reconnect?: boolean;
  reconnectMaxDelay?: number;
  /** Max reconnect attempts before giving up (default: Infinity). */
  reconnectMaxRetries?: number;
  /** Close codes that mean "auth failed — stop reconnect." Default: [1008]. */
  authFailureCloseCodes?: number[];
  heartbeatInterval?: number;
  /**
   * Liveness watchdog. When `> 0`, the socket force-reconnects if NO inbound
   * message (server data or a pong) arrives within this many ms. Detects
   * silently-dropped connections that never fire `onclose` (sleep, network
   * switch, captive portal). Requires the server to send periodic data or
   * answer the heartbeat ping. Default: disabled (legacy fire-and-forget).
   */
  heartbeatTimeout?: number;
  /** Abandon a connection attempt that is not open after this many ms and retry. 0 = browser default. */
  connectTimeout?: number;
  sendBuffer?: number;
  /** Drop frames buffered while offline for longer than this many ms instead of sending them late. 0 = keep. */
  messageTtl?: number;
  /** Called with each frame dropped for exceeding `messageTtl`. */
  onExpire?: (frame: unknown) => void;
  auth?: () => string | Promise<string>;
  authToken?: string;
  authParam?: string;
  /** Start in guest mode: connect without any token (see setGuest). */
  guest?: boolean;
  /** How the token reaches the server (default 'query'). See SharedWebSocketOptions.authTransport. */
  authTransport?: AuthTransport;
  /** Subprotocol value prefix for authTransport 'subprotocol' (default 'bearer.'). */
  authSubprotocolPrefix?: string;
  /** Builds the wire auth frame for authTransport 'first-message'; `null` = dropped. */
  buildAuthFrame?: (token: string) => unknown;
  /** Receives connect-time auth failures (never contains the token). */
  onAuthError?: (err: unknown) => void;
  /** Heartbeat payload (default: { type: "ping" }). */
  pingPayload?: unknown;
  /** Custom serializer (default: JSON.stringify). */
  serialize?: (data: unknown) => string | ArrayBuffer | Blob;
  /** Custom deserializer (default: JSON.parse). */
  deserialize?: (raw: string | ArrayBuffer) => unknown;
}

export class SharedSocket implements Disposable {
  private ws: WebSocket | null = null;
  private _state: SocketState = 'closed';
  private buffer: Array<{ data: unknown; at: number }> = [];
  private disposed = false;
  /** Bumped on every connect()/reconnect()/disconnect() so an in-flight connect can detect it was superseded. */
  private connectGen = 0;
  /** Guest mode: connects carry no token and `auth()` is not called. */
  private guest: boolean;
  /** A static `authToken` that was logged out / revoked never comes back (only `auth()` resumes). */
  private staticDropped = false;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  /** Timestamp of the last inbound message — drives the liveness watchdog. */
  private lastInboundAt = 0;
  private connectTimer: ReturnType<typeof setTimeout> | null = null;

  private onMessageFns = new Set<EventHandler>();
  private onStateChangeFns = new Set<(state: SocketState) => void>();

  private reconnectAttempts = 0;
  /** Persisted across attempts so the delay actually grows; reset on open/manual reconnect. */
  private backoffGen: Generator<number> | null = null;

  private readonly opts: Required<Omit<SharedSocketOptions, 'auth' | 'authToken' | 'authParam' | 'guest' | 'authTransport' | 'authSubprotocolPrefix' | 'buildAuthFrame' | 'onAuthError' | 'pingPayload' | 'serialize' | 'deserialize' | 'authFailureCloseCodes' | 'heartbeatTimeout' | 'connectTimeout' | 'messageTtl' | 'onExpire'>> & {
    onExpire?: (frame: unknown) => void;
    messageTtl: number;
    authFailureCloseCodes: ReadonlySet<number>;
    heartbeatTimeout: number;
    connectTimeout: number;
    auth?: () => string | Promise<string>;
    authToken?: string;
    authParam: string;
    authTransport: AuthTransport;
    authSubprotocolPrefix: string;
    buildAuthFrame?: (token: string) => unknown;
    onAuthError?: (err: unknown) => void;
    pingPayload: unknown;
    serialize: (data: unknown) => string | ArrayBuffer | Blob;
    deserialize: (raw: string | ArrayBuffer) => unknown;
  };

  constructor(
    private url: string,
    options: SharedSocketOptions = {},
  ) {
    this.guest = options.guest ?? false;
    this.opts = {
      protocols: options.protocols ?? [],
      reconnect: options.reconnect ?? true,
      reconnectMaxDelay: options.reconnectMaxDelay ?? SOCKET_DEFAULTS.RECONNECT_MAX_DELAY,
      reconnectMaxRetries: options.reconnectMaxRetries ?? Infinity,
      authFailureCloseCodes: new Set(options.authFailureCloseCodes ?? [SOCKET_DEFAULTS.AUTH_FAILURE_CLOSE_CODE]),
      heartbeatInterval: options.heartbeatInterval ?? SOCKET_DEFAULTS.HEARTBEAT_INTERVAL,
      heartbeatTimeout: options.heartbeatTimeout ?? 0,
      connectTimeout: options.connectTimeout ?? 0,
      messageTtl: options.messageTtl ?? 0,
      onExpire: options.onExpire,
      sendBuffer: options.sendBuffer ?? SOCKET_DEFAULTS.SEND_BUFFER,
      auth: options.auth,
      authToken: options.authToken,
      authParam: options.authParam ?? 'token',
      authTransport: options.authTransport ?? 'query',
      authSubprotocolPrefix: options.authSubprotocolPrefix ?? DEFAULT_SUBPROTOCOL_PREFIX,
      buildAuthFrame: options.buildAuthFrame,
      onAuthError: options.onAuthError,
      pingPayload: options.pingPayload ?? { type: 'ping' },
      serialize: options.serialize ?? ((data: unknown) => JSON.stringify(data)),
      deserialize: options.deserialize ?? ((raw: string | ArrayBuffer) => {
        if (typeof raw === 'string') return JSON.parse(raw);
        // ArrayBuffer → decode as UTF-8 then parse
        return JSON.parse(new TextDecoder().decode(raw));
      }),
    };
  }

  get state(): SocketState {
    return this._state;
  }

  async connect(): Promise<void> {
    if (this.disposed) return;

    const gen = ++this.connectGen;
    this.setState('connecting');

    let params: ConnectParams;
    try {
      params = await this.resolveConnectParams();
    } catch (err) {
      // auth() threw / returned no token, or the token can't be carried by the
      // chosen transport — pause reconnect until the user provides fresh creds
      // via ws.authenticate(token) or ws.reconnect().
      if (this.disposed || gen !== this.connectGen) return;
      this.opts.onAuthError?.(err);
      this.setState('failed');
      return;
    }
    // auth() is async: we may have been disposed or superseded by a newer
    // connect()/reconnect() meanwhile. Opening a socket now would leak it.
    if (this.disposed || gen !== this.connectGen) return;
    const firstMessage = params.firstMessage;
    const attempt = new WebSocket(params.url, params.protocols);
    this.ws = attempt;
    this.clearConnectTimer();
    if (this.opts.connectTimeout > 0) {
      this.connectTimer = setTimeout(() => {
        this.connectTimer = null;
        // Still not open: abandon this attempt (4000 → the normal reconnect path).
        if (this.ws === attempt && attempt.readyState === WebSocket.CONNECTING) attempt.close(4000, 'connect timeout');
      }, this.opts.connectTimeout);
    }

    this.ws.onopen = () => {
      this.clearConnectTimer();
      // first-message auth goes out before ANYTHING else (state listeners and
      // the buffer flush below can enqueue frames); the socket is FIFO.
      if (firstMessage !== undefined) this.ws?.send(this.opts.serialize(firstMessage));
      this.reconnectAttempts = 0;
      this.backoffGen = null;
      this.lastInboundAt = Date.now();
      this.setState('connected');
      this.flushBuffer();
      this.startHeartbeat();
    };

    this.ws.onmessage = (ev: MessageEvent) => {
      this.lastInboundAt = Date.now();
      let data: unknown;
      try {
        data = this.opts.deserialize(ev.data as string | ArrayBuffer);
      } catch {
        data = ev.data;
      }
      callAll(this.onMessageFns, data);
    };

    this.ws.onclose = (ev) => {
      this.clearConnectTimer();
      this.stopHeartbeat();
      if (this.opts.authFailureCloseCodes.has(ev.code)) {
        // Auth-failure close code — don't burn retries with stale creds.
        // User must call ws.authenticate(freshToken) or ws.reconnect() to resume.
        this.setState('failed');
        return;
      }
      if (!this.disposed && this.opts.reconnect) {
        this.scheduleReconnect();
      } else {
        this.setState('closed');
      }
    };

    this.ws.onerror = () => {
      // onclose will fire after onerror
    };
  }

  private clearConnectTimer(): void {
    if (this.connectTimer) {
      clearTimeout(this.connectTimer);
      this.connectTimer = null;
    }
  }

  disconnect(): void {
    this.disposed = true;
    this.connectGen++;
    this.clearConnectTimer();
    this.stopHeartbeat();
    this.clearReconnect();

    if (this.ws) {
      this.ws.onclose = null;
      this.ws.onmessage = null;
      this.ws.onerror = null;
      if (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING) {
        this.ws.close(1000, 'client disconnect');
      }
      this.ws = null;
    }

    this.setState('closed');
  }

  /** Returns `false` if the frame was neither written nor buffered (failed/closed/buffer full). */
  send(data: unknown): boolean {
    if (this._state === 'connected' && this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(this.opts.serialize(data));
      return true;
    }
    if (this._state === 'reconnecting' || this._state === 'connecting') {
      if (this.buffer.length < this.opts.sendBuffer) {
        this.buffer.push({ data, at: Date.now() });
        return true;
      }
    }
    return false;
  }

  onMessage(fn: EventHandler): Unsubscribe {
    this.onMessageFns.add(fn);
    return () => this.onMessageFns.delete(fn);
  }

  onStateChange(fn: (state: SocketState) => void): Unsubscribe {
    this.onStateChangeFns.add(fn);
    return () => this.onStateChangeFns.delete(fn);
  }

  /**
   * Guest mode — on at logout/revocation, off again at the next login. While on,
   * (re)connects carry no token and the `auth()` callback isn't called, so a
   * dropped connection comes back as a guest rather than silently
   * re-authenticating through a stale token (or failing because `auth()` has
   * nothing to return). The live connection is left open.
   *
   * Turning it on also retires a static `authToken` for good — it was an explicit
   * credential that has now been logged out or revoked. After the next login only
   * the `auth()` callback (the app's to keep fresh) is consulted again.
   */
  setGuest(guest: boolean): void {
    this.guest = guest;
    if (guest) this.staticDropped = true;
  }

  /**
   * Manually trigger a reconnect. Resets the retry counter and clears any
   * scheduled backoff so the next attempt happens immediately. Use after
   * `state === 'failed'` to let the user retry, or any time to force a
   * fresh connection.
   */
  reconnect(): void {
    if (this.disposed) return;
    this.clearReconnect();
    this.reconnectAttempts = 0;
    this.backoffGen = null;

    if (this.ws) {
      this.ws.onclose = null;
      this.ws.onmessage = null;
      this.ws.onerror = null;
      if (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING) {
        this.ws.close(1000, 'manual reconnect');
      }
      this.ws = null;
    }

    void this.connect();
  }

  private scheduleReconnect(): void {
    this.reconnectAttempts++;

    if (this.reconnectAttempts > this.opts.reconnectMaxRetries) {
      this.setState('failed');
      return;
    }

    this.setState('reconnecting');
    this.backoffGen ??= backoff(SOCKET_DEFAULTS.BACKOFF_BASE, this.opts.reconnectMaxDelay);
    if (this.disposed) return;
    const delay = this.backoffGen.next().value;
    this.reconnectTimer = setTimeout(() => {
      if (!this.disposed) void this.connect();
    }, delay);
  }

  private flushBuffer(): void {
    const pending = this.buffer.splice(0);
    const now = Date.now();
    for (const item of pending) {
      if (this.opts.messageTtl > 0 && now - item.at > this.opts.messageTtl) {
        // stale: don't send late
        try {
          this.opts.onExpire?.(item.data);
        } catch (e) {
          reportHandlerError(e);
        }
        continue;
      }
      this.send(item.data);
    }
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    this.heartbeatTimer = setInterval(() => {
      // Liveness watchdog: if enabled and we've heard nothing back within the
      // window, the connection is silently dead (no close frame ever came).
      // Force a reconnect rather than sending into the void forever.
      if (
        this.opts.heartbeatTimeout > 0 &&
        this._state === 'connected' &&
        Date.now() - this.lastInboundAt > this.opts.heartbeatTimeout
      ) {
        this.reconnect();
        return;
      }
      if (this.ws?.readyState === WebSocket.OPEN) {
        this.ws.send(this.opts.serialize(this.opts.pingPayload));
      }
    }, this.opts.heartbeatInterval);
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private clearReconnect(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private async resolveConnectParams(): Promise<ConnectParams> {
    // Resolve token: callback > static > none
    let token: string | undefined;
    if (this.guest) {
      token = undefined; // logged out: connect as a guest, don't consult auth()/authToken
    } else if (this.opts.auth) {
      // If the auth callback throws, let it propagate — connect() catches and
      // pauses reconnect until the user supplies fresh creds.
      token = await this.opts.auth();
      if (!token) {
        // Configured auth callback returned no token. Treat as a fatal auth
        // condition (don't silently connect without credentials).
        throw new Error('SharedSocket: auth() returned no token');
      }
    } else if (this.opts.authToken && !this.staticDropped) {
      token = this.opts.authToken;
    }

    return applyAuthTransport({
      url: this.url,
      protocols: this.opts.protocols,
      token,
      transport: this.opts.authTransport,
      authParam: this.opts.authParam,
      subprotocolPrefix: this.opts.authSubprotocolPrefix,
      buildAuthFrame: this.opts.buildAuthFrame,
    });
  }

  private setState(state: SocketState): void {
    this._state = state;
    callAll(this.onStateChangeFns, state);
  }

  [Symbol.dispose](): void {
    this.disconnect();
    this.onMessageFns.clear();
    this.onStateChangeFns.clear();
    this.buffer = [];
  }
}
