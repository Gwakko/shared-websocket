import { callAll, reportHandlerError } from './utils/safe';
import './utils/disposable';
import { applyAuthTransport, DEFAULT_SUBPROTOCOL_PREFIX, type AuthTransport, type ConnectParams } from './utils/authTransport';
import type { SocketState, Unsubscribe, EventHandler } from './types';

/**
 * WorkerSocket — WebSocket running inside a Web Worker.
 *
 * Same interface as SharedSocket, but WebSocket lives off main thread.
 * Benefits: heartbeat timers and JSON parsing don't block UI rendering.
 *
 * Use when:
 * - High message rate (50+ msgs/sec)
 * - Heavy JSON payloads
 * - UI does complex rendering that could block main thread
 *
 * Don't use when:
 * - Low message rate (simple chat, notifications)
 * - Bundle size matters (adds worker file)
 * - Debugging (Worker DevTools is less convenient)
 */
export class WorkerSocket implements Disposable {
  private worker: Worker | null = null;
  private _state: SocketState = 'closed';
  private disposed = false;
  /** Object URL of the inline worker, revoked once the worker has loaded (or on disconnect). */
  private blobUrl: string | null = null;
  /** Guest mode: connects carry no token and `auth()` is not called. */
  private guest: boolean;
  /** A static `authToken` that was logged out / revoked never comes back (only `auth()` resumes). */
  private staticDropped = false;
  /** Bumped per connect()/disconnect() so an in-flight connect can detect it was superseded. */
  private connectGen = 0;

  private onMessageFns = new Set<EventHandler>();
  private onStateChangeFns = new Set<(state: SocketState) => void>();

  constructor(
    private url: string,
    private options: {
      protocols?: string[];
      reconnect?: boolean;
      reconnectMaxDelay?: number;
      reconnectMaxRetries?: number;
      authFailureCloseCodes?: number[];
      heartbeatInterval?: number;
      heartbeatTimeout?: number;
      connectTimeout?: number;
      sendBuffer?: number;
      messageTtl?: number;
      onExpire?: (frame: unknown) => void;
      workerUrl?: string | URL;
      auth?: () => string | Promise<string>;
      authToken?: string;
      authParam?: string;
      /** Start in guest mode: connect without any token (see setGuest). */
      guest?: boolean;
      authTransport?: AuthTransport;
      authSubprotocolPrefix?: string;
      /** Builds the wire auth frame for authTransport 'first-message' (runs on the main thread). */
      buildAuthFrame?: (token: string) => unknown;
      /** Receives connect-time auth failures (never contains the token). */
      onAuthError?: (err: unknown) => void;
      pingPayload?: unknown;
    } = {},
  ) {
    this.guest = this.options.guest ?? false;
  }

  get state(): SocketState {
    return this._state;
  }

  private setState(s: SocketState): void {
    this._state = s;
    callAll(this.onStateChangeFns, s);
  }

  async connect(): Promise<void> {
    if (this.disposed) return;
    const gen = ++this.connectGen;
    let params: ConnectParams;
    try {
      params = await this.resolveConnectParams();
    } catch (err) {
      // auth() threw / returned no token, or the token can't be carried by the
      // chosen transport — pause reconnect until the user provides fresh creds.
      if (this.disposed || gen !== this.connectGen) return;
      this.options.onAuthError?.(err);
      this.setState('failed');
      return;
    }
    if (this.disposed || gen !== this.connectGen) return;

    // Create worker from inline blob if no workerUrl provided
    const workerUrl = this.options.workerUrl ?? this.createWorkerBlob();
    const ownedBlobUrl = this.options.workerUrl ? null : String(workerUrl);
    this.revokeBlobUrl(); // a previous worker's URL, if any
    this.blobUrl = ownedBlobUrl;

    this.worker?.terminate(); // never leave a previous worker (and its socket) running
    const worker = new Worker(workerUrl, { type: 'module' });
    this.worker = worker;

    worker.onmessage = (ev: MessageEvent) => {
      const msg = ev.data;
      this.revokeBlobUrl(); // the first message proves the script has loaded

      switch (msg.type) {
        case 'state':
          this._state = msg.state;
          callAll(this.onStateChangeFns, msg.state);
          break;

        case 'message':
          callAll(this.onMessageFns, msg.data);
          break;

        case 'url-request':
          // The worker is about to reconnect and wants a fresh URL: tokens
          // expire, so re-run auth() instead of reusing the original one.
          this.resolveConnectParams().then(
            (p) => { if (this.worker === worker) worker.postMessage({ type: 'url', ...this.wireParams(p) }); },
            (err) => {
              if (this.worker !== worker) return;
              this.options.onAuthError?.(err);
              worker.postMessage({ type: 'url-failed' });
            },
          );
          break;

        case 'expired':
          try {
            this.options.onExpire?.(msg.data);
          } catch (e) {
            reportHandlerError(e);
          }
          break;
        case 'open':
          // State already set via 'state' message
          break;

        case 'close':
          break;

        case 'error':
          console.error('WorkerSocket error:', msg.message);
          break;
      }
    };

    worker.postMessage({
      type: 'connect',
      refreshUrl: !!this.options.auth,
      ...this.wireParams(params),
      reconnect: this.options.reconnect ?? true,
      reconnectMaxDelay: this.options.reconnectMaxDelay ?? 30_000,
      reconnectMaxRetries: this.options.reconnectMaxRetries ?? Infinity,
      authFailureCloseCodes: this.options.authFailureCloseCodes ?? [1008],
      heartbeatInterval: this.options.heartbeatInterval ?? 30_000,
      heartbeatTimeout: this.options.heartbeatTimeout ?? 0,
      connectTimeout: this.options.connectTimeout ?? 0,
      bufferSize: this.options.sendBuffer ?? 100,
      messageTtl: this.options.messageTtl ?? 0,
      pingPayload: this.options.pingPayload,
    });
  }

  /**
   * Resolve everything one connection needs, calling `auth()` fresh each time:
   * URL, subprotocols and (first-message transport) the auth frame. Throws on
   * auth failure.
   */
  private async resolveConnectParams(): Promise<ConnectParams> {
    let token: string | undefined;
    if (this.guest) {
      token = undefined; // logged out: connect as a guest, don't consult auth()/authToken
    } else if (this.options.auth) {
      token = await this.options.auth();
      if (!token) throw new Error('WorkerSocket: auth() returned no token');
    } else if (this.options.authToken && !this.staticDropped) {
      token = this.options.authToken;
    }
    return applyAuthTransport({
      url: this.url,
      protocols: this.options.protocols ?? [],
      token,
      transport: this.options.authTransport ?? 'query',
      authParam: this.options.authParam ?? 'token',
      subprotocolPrefix: this.options.authSubprotocolPrefix ?? DEFAULT_SUBPROTOCOL_PREFIX,
      buildAuthFrame: this.options.buildAuthFrame,
    });
  }

  /** Shape sent to the worker (connect / url / reconnect). */
  private wireParams(p: ConnectParams): { url: string; protocols: string[]; firstMessage?: unknown } {
    return { url: p.url, protocols: p.protocols, firstMessage: p.firstMessage };
  }

  /**
   * Guest mode (see SharedSocket.setGuest). The live connection stays open. The
   * worker keeps the URL it was last given for its own automatic reconnects, so
   * when it isn't already refreshing via `auth()` (static token only), push it
   * the token-free params right away. A retired static token never returns, so
   * leaving guest mode needs no push.
   */
  setGuest(guest: boolean): void {
    const hadStatic = !!this.options.authToken && !this.staticDropped;
    this.guest = guest;
    if (guest) this.staticDropped = true;
    const worker = this.worker;
    if (!guest || !hadStatic || !worker || this.options.auth) return;
    this.resolveConnectParams().then(
      (p) => { if (this.worker === worker) worker.postMessage({ type: 'params', ...this.wireParams(p) }); },
      () => { /* resolving token-free params can't fail */ },
    );
  }

  /** Returns `false` when there is no worker or the socket gave up (`failed`). */
  send(data: unknown): boolean {
    if (!this.worker || this._state === 'failed') return false;
    this.worker.postMessage({ type: 'send', data });
    return true;
  }

  /** Manually trigger reconnect: resets retry counter, attempts a fresh connection. */
  reconnect(): void {
    if (this.disposed) return;
    // No worker yet (e.g. auth() failed on the first connect): start over.
    if (!this.worker) {
      void this.connect();
      return;
    }
    const worker = this.worker;
    // Re-resolve so a token refreshed since the last connect is used.
    this.resolveConnectParams().then(
      (p) => { if (this.worker === worker) worker.postMessage({ type: 'reconnect', ...this.wireParams(p) }); },
      (err) => {
        if (this.worker !== worker || this.disposed) return;
        this.options.onAuthError?.(err);
        this.setState('failed');
      },
    );
  }

  /** Release the inline worker's object URL (it holds the script in memory until revoked). */
  private revokeBlobUrl(): void {
    if (!this.blobUrl) return;
    URL.revokeObjectURL(this.blobUrl);
    this.blobUrl = null;
  }

  disconnect(): void {
    this.revokeBlobUrl();
    this.disposed = true;
    this.connectGen++;
    this.worker?.postMessage({ type: 'disconnect' });
    setTimeout(() => {
      this.worker?.terminate();
      this.worker = null;
    }, 100);
    this._state = 'closed';
  }

  onMessage(fn: EventHandler): Unsubscribe {
    this.onMessageFns.add(fn);
    return () => this.onMessageFns.delete(fn);
  }

  onStateChange(fn: (state: SocketState) => void): Unsubscribe {
    this.onStateChangeFns.add(fn);
    return () => this.onStateChangeFns.delete(fn);
  }

  private createWorkerBlob(): URL {
    // Inline the worker code as a blob URL
    // In production, use a bundler (Vite, webpack) to handle worker imports
    const code = `
      let ws = null, state = 'closed', buffer = [], disposed = false, messageTtl = 0;
      let heartbeatTimer = null, reconnectTimer = null, connectTimer = null, connectTimeout = 0;
      let url = '', protocols = [], shouldReconnect = true;
      let maxDelay = 30000, maxRetries = Infinity, hbInterval = 30000, hbTimeout = 0, lastInbound = 0, maxBuf = 100;
      let authFailCodes = new Set([1008]);
      let delay = 1000, attempts = 0, pingPayload = '{"type":"ping"}', refreshUrl = false, awaitingUrl = false, firstMessage;

      function applyParams(c) { if (!c.url) return; url = c.url; if (c.protocols) protocols = c.protocols; firstMessage = c.firstMessage; }
      function setState(s) { state = s; self.postMessage({ type: 'state', state: s }); }
      function connect() {
        if (disposed) return;
        setState('connecting');
        ws = new WebSocket(url, protocols);
        const attempt = ws;
        if (connectTimeout > 0) connectTimer = setTimeout(() => { connectTimer = null; if (ws === attempt && attempt.readyState === 0) attempt.close(4000, 'connect timeout'); }, connectTimeout);
        ws.onopen = () => { clearCT(); if (firstMessage !== undefined) ws.send(JSON.stringify(firstMessage)); attempts = 0; delay = 1000; lastInbound = Date.now(); setState('connected'); self.postMessage({ type: 'open' }); flush(); startHB(); };
        ws.onmessage = (e) => { lastInbound = Date.now(); let d; try { d = JSON.parse(e.data); } catch { d = e.data; } self.postMessage({ type: 'message', data: d }); };
        ws.onclose = (e) => {
          clearCT();
          stopHB();
          self.postMessage({ type: 'close', code: e.code, reason: e.reason });
          if (authFailCodes.has(e.code)) { setState('failed'); return; }
          if (!disposed && shouldReconnect && e.code !== 1000) reconnect(); else setState('closed');
        };
        ws.onerror = () => { self.postMessage({ type: 'error', message: 'error' }); };
      }
      function clearCT() { if (connectTimer) { clearTimeout(connectTimer); connectTimer = null; } }
      function send(d) { if (state === 'connected' && ws?.readyState === 1) ws.send(JSON.stringify(d)); else if (buffer.length < maxBuf) buffer.push({ d, at: Date.now() }); }
      function flush() { const p = buffer.splice(0); const now = Date.now(); p.forEach((i) => { if (messageTtl > 0 && now - i.at > messageTtl) { self.postMessage({ type: 'expired', data: i.d }); return; } send(i.d); }); }
      function startHB() { stopHB(); heartbeatTimer = setInterval(() => { if (hbTimeout > 0 && state === 'connected' && Date.now() - lastInbound > hbTimeout) { manualReconnect(true); return; } if (ws?.readyState === 1) ws.send(pingPayload); }, hbInterval); }
      function stopHB() { if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null; } }
      function reconnect() {
        attempts++;
        if (attempts > maxRetries) { setState('failed'); return; }
        setState('reconnecting');
        const j = delay * 0.25 * (Math.random() * 2 - 1);
        reconnectTimer = setTimeout(() => { if (disposed) return; if (refreshUrl) { awaitingUrl = true; self.postMessage({ type: 'url-request' }); } else connect(); }, Math.min(delay + j, maxDelay));
        delay = Math.min(delay * 2, maxDelay);
      }
      function manualReconnect(refresh) {
        if (disposed) return;
        if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
        awaitingUrl = false; attempts = 0; delay = 1000;
        if (ws) { ws.onclose = null; ws.onmessage = null; ws.onerror = null; if (ws.readyState < 2) ws.close(1000, 'manual reconnect'); ws = null; }
        if (refresh && refreshUrl) { setState('reconnecting'); awaitingUrl = true; self.postMessage({ type: 'url-request' }); return; }
        connect();
      }
      self.onmessage = (e) => {
        const c = e.data;
        if (c.type === 'connect') { url = c.url; protocols = c.protocols || []; shouldReconnect = c.reconnect ?? true; maxDelay = c.reconnectMaxDelay || 30000; maxRetries = c.reconnectMaxRetries ?? Infinity; if (c.authFailureCloseCodes) authFailCodes = new Set(c.authFailureCloseCodes); hbInterval = c.heartbeatInterval || 30000; hbTimeout = c.heartbeatTimeout || 0; connectTimeout = c.connectTimeout || 0; maxBuf = c.bufferSize || 100; messageTtl = c.messageTtl || 0; if (c.pingPayload) pingPayload = JSON.stringify(c.pingPayload); refreshUrl = c.refreshUrl === true; firstMessage = c.firstMessage; connect(); }
        if (c.type === 'send') send(c.data);
        if (c.type === 'reconnect') { applyParams(c); manualReconnect(); }
        if (c.type === 'params') applyParams(c);
        if (c.type === 'url' && awaitingUrl && !disposed && c.url) { awaitingUrl = false; applyParams(c); connect(); }
        if (c.type === 'url-failed' && awaitingUrl && !disposed) { awaitingUrl = false; setState('failed'); }
        if (c.type === 'disconnect') { disposed = true; awaitingUrl = false; stopHB(); if (reconnectTimer) clearTimeout(reconnectTimer); if (ws) { ws.onclose = null; if (ws.readyState < 2) ws.close(1000); ws = null; } buffer = []; setState('closed'); }
      };
    `;
    const blob = new Blob([code], { type: 'application/javascript' });
    return new URL(URL.createObjectURL(blob));
  }

  [Symbol.dispose](): void {
    this.disconnect();
    this.onMessageFns.clear();
    this.onStateChangeFns.clear();
  }
}
