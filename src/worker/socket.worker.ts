/**
 * WebSocket Worker — runs WebSocket connection off the main thread.
 *
 * Communication with main thread via postMessage:
 *
 * Main → Worker:
 *   { type: 'connect', url: string, protocols?: string[] }
 *   { type: 'send', data: unknown }
 *   { type: 'disconnect' }
 *
 * Worker → Main:
 *   { type: 'open' }
 *   { type: 'message', data: unknown }
 *   { type: 'close', code: number, reason: string }
 *   { type: 'error', message: string }
 *   { type: 'state', state: SocketState }
 */

type SocketState = 'connecting' | 'connected' | 'reconnecting' | 'closed' | 'failed';

interface WorkerCommand {
  type: 'connect' | 'send' | 'disconnect' | 'reconnect' | 'url' | 'url-failed' | 'params';
  url?: string;
  protocols?: string[];
  data?: unknown;
  reconnect?: boolean;
  reconnectMaxDelay?: number;
  reconnectMaxRetries?: number;
  authFailureCloseCodes?: number[];
  heartbeatInterval?: number;
  heartbeatTimeout?: number;
  connectTimeout?: number;
  bufferSize?: number;
  messageTtl?: number;
  /** connect: ask the main thread for a fresh URL (token) before each automatic reconnect. */
  refreshUrl?: boolean;
  pingPayload?: unknown;
  /** connect/reconnect/url: frame to send first on open (authTransport 'first-message'). */
  firstMessage?: unknown;
}

let ws: WebSocket | null = null;
let state: SocketState = 'closed';
let buffer: Array<{ data: unknown; at: number }> = [];
let messageTtl = 0;
let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let disposed = false;

let currentUrl = '';
let currentProtocols: string[] = [];
let shouldReconnect = true;
let maxDelay = 30_000;
let maxRetries = Infinity;
let authFailureCloseCodes: Set<number> = new Set([1008]);
let heartbeatInterval = 30_000;
let heartbeatTimeout = 0;
let connectTimeout = 0;
let connectTimer: ReturnType<typeof setTimeout> | null = null;
let lastInboundAt = 0;
let maxBuffer = 100;
let pingPayload: unknown = { type: 'ping' };
// Fresh-URL handshake: tokens in the URL expire, so before a reconnect we ask
// the main thread (which owns auth()) for a new one instead of reusing currentUrl.
let refreshUrl = false;
let awaitingUrl = false;
// authTransport 'first-message': sent before anything else on every (re)connect.
let firstMessage: unknown = undefined;

/** Apply connection params from connect / reconnect / url (all carry the same fields). */
function applyParams(cmd: WorkerCommand) {
  if (!cmd.url) return; // legacy/param-less command: keep what we have
  currentUrl = cmd.url;
  if (cmd.protocols) currentProtocols = cmd.protocols;
  firstMessage = cmd.firstMessage; // undefined clears a stale auth frame
}

// Backoff state
let backoffDelay = 1000;
let reconnectAttempts = 0;

function setState(s: SocketState) {
  state = s;
  self.postMessage({ type: 'state', state: s });
}

function connect(url: string, protocols: string[]) {
  if (disposed) return;

  currentUrl = url;
  currentProtocols = protocols;
  backoffDelay = 1000;
  reconnectAttempts = 0;

  doConnect();
}

function doConnect() {
  if (disposed) return;
  setState('connecting');

  try {
    ws = new WebSocket(currentUrl, currentProtocols);
  } catch (e) {
    self.postMessage({ type: 'error', message: String(e) });
    if (shouldReconnect) scheduleReconnect();
    return;
  }

  const attempt = ws;
  if (connectTimeout > 0) {
    connectTimer = setTimeout(() => {
      connectTimer = null;
      // Still not open: abandon this attempt (4000 → the normal reconnect path).
      if (ws === attempt && attempt.readyState === 0) attempt.close(4000, 'connect timeout');
    }, connectTimeout);
  }

  ws.onopen = () => {
    clearConnectTimer();
    // Auth frame first — the socket is FIFO, so nothing can overtake it.
    if (firstMessage !== undefined && ws) ws.send(JSON.stringify(firstMessage));
    setState('connected');
    backoffDelay = 1000;
    reconnectAttempts = 0;
    lastInboundAt = Date.now();
    self.postMessage({ type: 'open' });
    flushBuffer();
    startHeartbeat();
  };

  ws.onmessage = (ev: MessageEvent) => {
    lastInboundAt = Date.now();
    let data: unknown;
    try {
      data = JSON.parse(ev.data as string);
    } catch {
      data = ev.data;
    }
    self.postMessage({ type: 'message', data });
  };

  ws.onclose = (ev) => {
    clearConnectTimer();
    stopHeartbeat();
    self.postMessage({ type: 'close', code: ev.code, reason: ev.reason });

    if (authFailureCloseCodes.has(ev.code)) {
      setState('failed');
      return;
    }
    if (!disposed && shouldReconnect && ev.code !== 1000) {
      scheduleReconnect();
    } else {
      setState('closed');
    }
  };

  ws.onerror = () => {
    self.postMessage({ type: 'error', message: 'WebSocket error' });
  };
}

function send(data: unknown) {
  if (state === 'connected' && ws?.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(data));
  } else if (state === 'connecting' || state === 'reconnecting') {
    if (buffer.length < maxBuffer) {
      buffer.push({ data, at: Date.now() });
    }
  }
}

function disconnect() {
  disposed = true;
  shouldReconnect = false;
  stopHeartbeat();
  clearReconnect();

  if (ws) {
    ws.onclose = null;
    ws.onmessage = null;
    ws.onerror = null;
    if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
      ws.close(1000, 'worker disconnect');
    }
    ws = null;
  }

  buffer = [];
  setState('closed');
}

function flushBuffer() {
  const pending = buffer.splice(0);
  const now = Date.now();
  for (const item of pending) {
    if (messageTtl > 0 && now - item.at > messageTtl) {
      // stale: don't send late
      self.postMessage({ type: 'expired', data: item.data });
      continue;
    }
    send(item.data);
  }
}

function startHeartbeat() {
  stopHeartbeat();
  heartbeatTimer = setInterval(() => {
    // Liveness watchdog — reconnect if nothing inbound within the window.
    if (heartbeatTimeout > 0 && state === 'connected' && Date.now() - lastInboundAt > heartbeatTimeout) {
      // Not a user-requested reconnect: the token may have changed (logout, refresh),
      // so ask the main thread for fresh params instead of reusing the old URL/frame.
      manualReconnect(true);
      return;
    }
    if (ws?.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(pingPayload));
    }
  }, heartbeatInterval);
}

function stopHeartbeat() {
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
}

function scheduleReconnect() {
  reconnectAttempts++;
  if (reconnectAttempts > maxRetries) {
    setState('failed');
    return;
  }

  setState('reconnecting');
  clearReconnect();

  const jitter = backoffDelay * 0.25 * (Math.random() * 2 - 1);
  const delay = Math.min(backoffDelay + jitter, maxDelay);

  reconnectTimer = setTimeout(() => {
    if (disposed) return;
    if (refreshUrl) {
      awaitingUrl = true;
      self.postMessage({ type: 'url-request' });
    } else {
      doConnect();
    }
  }, delay);

  backoffDelay = Math.min(backoffDelay * 2, maxDelay);
}

function manualReconnect(refresh = false) {
  if (disposed) return;
  clearReconnect();
  reconnectAttempts = 0;
  backoffDelay = 1000;

  if (ws) {
    ws.onclose = null;
    ws.onmessage = null;
    ws.onerror = null;
    if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
      ws.close(1000, 'manual reconnect');
    }
    ws = null;
  }

  if (refresh && refreshUrl) {
    setState('reconnecting');
    awaitingUrl = true;
    self.postMessage({ type: 'url-request' });
    return;
  }
  doConnect();
}

function clearConnectTimer() {
  if (connectTimer) {
    clearTimeout(connectTimer);
    connectTimer = null;
  }
}

function clearReconnect() {
  clearConnectTimer();
  awaitingUrl = false;
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
}

// Listen for commands from main thread
self.onmessage = (ev: MessageEvent<WorkerCommand>) => {
  const cmd = ev.data;

  switch (cmd.type) {
    case 'connect':
      if (cmd.reconnect !== undefined) shouldReconnect = cmd.reconnect;
      if (cmd.reconnectMaxDelay) maxDelay = cmd.reconnectMaxDelay;
      if (cmd.reconnectMaxRetries !== undefined) maxRetries = cmd.reconnectMaxRetries;
      if (cmd.authFailureCloseCodes) authFailureCloseCodes = new Set(cmd.authFailureCloseCodes);
      if (cmd.heartbeatInterval) heartbeatInterval = cmd.heartbeatInterval;
      if (cmd.heartbeatTimeout) heartbeatTimeout = cmd.heartbeatTimeout;
      if (cmd.connectTimeout !== undefined) connectTimeout = cmd.connectTimeout;
      if (cmd.bufferSize) maxBuffer = cmd.bufferSize;
      if (cmd.messageTtl !== undefined) messageTtl = cmd.messageTtl;
      if (cmd.pingPayload !== undefined) pingPayload = cmd.pingPayload;
      refreshUrl = cmd.refreshUrl === true;
      firstMessage = cmd.firstMessage;
      connect(cmd.url!, cmd.protocols ?? []);
      break;

    case 'send':
      send(cmd.data);
      break;

    case 'reconnect':
      applyParams(cmd);
      manualReconnect();
      break;

    case 'params':
      // Update URL/protocols/auth frame for the NEXT (re)connect; the live socket is untouched.
      applyParams(cmd);
      break;

    case 'url':
      // Reply to a url-request; ignore if superseded (manual reconnect/disconnect).
      if (awaitingUrl && !disposed && cmd.url) {
        awaitingUrl = false;
        applyParams(cmd);
        doConnect();
      }
      break;

    case 'url-failed':
      if (awaitingUrl && !disposed) {
        awaitingUrl = false;
        setState('failed');
      }
      break;

    case 'disconnect':
      disconnect();
      break;
  }
};
