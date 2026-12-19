# API Reference

Complete reference for all methods, options, hooks, and composables.

[← Back to README](../README.md)

## Table of Contents

- [SharedWebSocket](#sharedwebsocket)
- [withSocket()](#withsocket)
- [Options](#options)
- [Properties](#properties)
- [Authentication](#authentication)
- [React Hooks](#react-hooks-react-19-useeffectevent-for-stable-refs)
- [Vue Composables](#vue-composables)

## SharedWebSocket

| Method | Description |
|--------|-------------|
| `connect()` | Start leader election and connect |
| `on(event, handler)` | Subscribe to server events (all tabs) |
| `once(event, handler)` | Subscribe once |
| `off(event, handler?)` | Unsubscribe |
| `requestNotificationPermission()` | Ask for native-notification permission — call from a click handler; `push()` no longer prompts by itself |
| `stream(event, signal?, options?)` | AsyncGenerator for consuming events. `options.maxQueue` / `options.overflow` bound the buffer for slow consumers |
| `send(event, data)` | Send to server (routed through leader) |
| `request(event, data, options?)` | Request/response via server. `options` is a timeout in ms or `{ timeout?, signal? }` (`AbortSignal`) |
| `sync(key, value)` | Sync state across tabs (no server) |
| `getSync(key)` | Get synced value |
| `onSync(key, fn)` | Listen for sync changes |
| `authenticate(token)` | Runtime auth on existing connection |
| `deauthenticate()` | Logout, auto-leave auth channels/topics |
| `onAuthChange(fn)` | Listen for auth state changes |
| `disconnect()` | Close connection and dispose the instance for good (create a new `SharedWebSocket` to connect again; `connect()` on it rejects) |
| `[Symbol.dispose]()` | Cleanup (also called by `disconnect`) |

## withSocket()

| Signature | Description |
|-----------|-------------|
| `withSocket(url, callback)` | Scoped lifecycle, auto-dispose |
| `withSocket(url, options, callback)` | With auth, signal, etc. |

Callback receives `{ ws, signal }` — destructure what you need. Signal aborts when scope exits.

## Options

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `protocols` | `string[]` | `[]` | WebSocket subprotocols |
| `reconnect` | `boolean` | `true` | Auto-reconnect on disconnect |
| `reconnectMaxDelay` | `number` | `30000` | Max reconnect backoff (ms) |
| `reconnectMaxRetries` | `number` | `Infinity` | Max attempts before giving up |
| `heartbeatInterval` | `number` | `30000` | Ping interval (ms) |
| `heartbeatTimeout` | `number` | `0` (off) | Reconnect if no inbound message arrives within this window (ms); detects silently-dead sockets |
| `sendBuffer` | `number` | `100` | Max buffered messages during reconnect |
| `auth` | `() => string` | — | Token provider callback (called on each connect) |
| `authToken` | `string` | — | Static token (alternative to `auth` callback) |
| `authParam` | `string` | `"token"` | Query parameter name for token (`authTransport: 'query'`) |
| `authTransport` | `'query' \| 'subprotocol' \| 'first-message'` | `'query'` | How the token reaches the server — see [Auth transport](#auth-transport) |
| `authSubprotocolPrefix` | `string` | `"bearer."` | Prefix of the `Sec-WebSocket-Protocol` value (`authTransport: 'subprotocol'`) |
| **`useWorker`** | **`boolean`** | **`false`** | **Run WebSocket in Web Worker** |
| `workerUrl` | `string \| URL` | — | Custom worker URL (if useWorker) |
| `electionTimeout` | `number` | `200` | Leader election timeout (ms) |
| `leaderHeartbeat` | `number` | `2000` | Leader heartbeat interval (ms) |
| `leaderTimeout` | `number` | `5000` | Leader absence timeout (ms) |
| `leaderPingTimeout` | `number` | `1500` | On re-activation, how long to wait for the leader's pong before taking over (ms) |
| `recoverOnActivate` | `boolean` | `true` | Verify the leader (and take over if it's stuck) when the tab becomes active |
| `serialize` | `(data) => string \| ArrayBuffer` | `JSON.stringify` | Custom outgoing serializer |
| `deserialize` | `(raw) => unknown` | `JSON.parse` | Custom incoming deserializer |

## Properties

| Property | Type | Description |
|----------|------|-------------|
| `connected` | `boolean` | `true` while the shared WebSocket is connected — accurate in **every** tab (followers mirror the leader) |
| `connectionState` | `'connecting' \| 'connected' \| 'reconnecting' \| 'closed' \| 'failed'` | Finer-grained connection state as seen from this tab. A leader that crashes without notice leaves followers stale until the next leader starts connecting (≤ `leaderTimeout`) |
| `tabRole` | `'leader' \| 'follower'` | Current tab's role |
| `isActive` | `boolean` | Whether this tab is visible/focused |
| `isAuthenticated` | `boolean` | Whether user is authenticated via runtime auth |

## Authentication

### Connect-time auth (URL parameter)

Three ways to pass a token. Token is appended as a query parameter (default `?token=xxx`):

```typescript
// 1. Callback — fresh token on every connect/reconnect
{ auth: () => localStorage.getItem('token')! }
// → wss://api.example.com/ws?token=eyJhb...

// 2. Static token — simple, no callback
{ authToken: 'eyJhbGciOiJIUzI1NiIs...' }
// → wss://api.example.com/ws?token=eyJhb...

// 3. Custom parameter name
{ auth: () => getToken(), authParam: 'access_token' }
// → wss://api.example.com/ws?access_token=eyJhb...

// 4. No auth
{}  // connects without token
```

Priority: `auth` callback > `authToken` static > no token.
Default parameter name: `"token"`. Override with `authParam`.

### Auth transport

By default the token is a query parameter, and URLs are routinely written to
proxy, load-balancer and server access logs. `authTransport` moves it elsewhere:

| `authTransport` | Token travels in | Server must |
|-----------------|------------------|-------------|
| `'query'` (default) | `?token=…` in the URL | read the query parameter |
| `'subprotocol'` | an extra `Sec-WebSocket-Protocol` value: `bearer.<token>` (change with `authSubprotocolPrefix`) | read the offered protocols **and echo exactly one back** — otherwise the browser aborts the handshake |
| `'first-message'` | the first frame on the open socket (the same `auth-login` frame `authenticate()` sends, built via `frameBuilder` + outgoing middleware) | accept the connection unauthenticated and require that frame within a short deadline |

```typescript
// Token never appears in the URL
new SharedWebSocket(url, { auth: () => getToken(), authTransport: 'first-message' });

// Subprotocol — a JWT / base64url token is valid as-is
new SharedWebSocket(url, { auth: () => getToken(), authTransport: 'subprotocol', protocols: ['chat'] });
// → new WebSocket(url, ['chat', 'bearer.<token>'])
```

```typescript
// Server side (Node `ws`) for 'subprotocol': pick the real protocol, never the bearer one
const wss = new WebSocketServer({
  handleProtocols: (protocols) => [...protocols].find((p) => !p.startsWith('bearer.')) ?? false,
});
wss.on('connection', (socket, req) => {
  const bearer = req.headers['sec-websocket-protocol']?.split(/,\s*/).find((p) => p.startsWith('bearer.'));
  const token = bearer?.slice('bearer.'.length);
  // verify token …
});
```

Notes:
- The token is re-resolved (`auth()` is called again) on **every** reconnect, in all three transports, in both main-thread and Worker mode.
- `'subprotocol'` only accepts RFC 7230 token characters (letters, digits and ``!#$%&'*+-.^_`|~``). A token that contains anything else (spaces, commas, `=` padding …) fails the connection as an auth failure (`failed` state, `debug` log) instead of silently sending a broken handshake — base64url-encode it or use `'first-message'`.
- With `'first-message'`, if your `frameBuilder` / middleware drops the `auth-login` frame the connection fails closed rather than connecting unauthenticated.
- The token is still visible to your own JavaScript and to the `Sec-WebSocket-Protocol` header (subprotocol), so treat that header as sensitive in logs too. `'first-message'` keeps it out of the handshake entirely.

### Token lifetime and exposure

- **Logout / revocation → guest mode.** `deauthenticate()`, a logout in *any* tab, and a
  server `$auth:revoked` switch the connection to **guest mode**: later reconnects (main
  thread and Worker) carry **no** connect-time token and `auth()` is not even called, so a
  dropped connection comes back as a guest — it can neither silently log the user back in
  through a stale credential nor end up `failed` because `auth()` has nothing to return.
  A static `authToken` is retired for good. The live connection is left open for public
  events. If the socket had already given up (e.g. an expired token closed it with an
  auth-failure code), logging out reconnects it as a guest right away. Guest mode ends at
  the next `authenticate(token)`: from then on `auth()` is consulted again, so keep the
  value it returns up to date. A tab promoted to leader after a logout starts as a guest too.
- **Cross-tab handling.** The runtime token passed to `authenticate(token)` is kept in a
  private field, **not** in the `sync` store: `getSync` / `onSync` / `sync` can neither
  read nor overwrite it. It is sent to the other tabs on its own `BroadcastChannel`
  topic (`ws:auth-token`) only so a tab promoted to leader can log in again, and it is
  never part of the follower → leader `ws:dispatch` frames (a follower just hints the
  leader). `BroadcastChannel` is same-origin only, so this doesn't widen who can read it,
  but any script running on your origin can still observe that topic — keep third-party
  scripts off the page. A tab opened later receives the token the same way (a one-shot
  `ws:state:<id>` reply to its snapshot request) so it can log in again if it is promoted
  to leader.

URL with existing query parameters is safe — token is appended without breaking anything (uses `URL` + `searchParams.set()`):
```typescript
// URL already has params — works fine
new SharedWebSocket('wss://api.example.com/ws?room=general&lang=en', {
  auth: () => getToken(),
})
// → wss://api.example.com/ws?room=general&lang=en&token=eyJhb...
```

### Runtime auth (on existing connection)

Authenticate/deauthenticate without reconnecting. Auth state syncs across all tabs.

| Method | Description |
|--------|-------------|
| `authenticate(token)` | Send `$auth:login` to server, set `isAuthenticated = true` |
| `deauthenticate()` | Auto-leave auth channels/topics, send `$auth:logout` |
| `onAuthChange(fn)` | Called on authenticate, deauthenticate, or server revocation |
| `channel(name, { auth: true })` | Channel that auto-leaves on deauth |
| `subscribe(topic, { auth: true })` | Topic that auto-unsubscribes on deauth |

See [Runtime Authentication](./features.md#runtime-authentication) for full examples.

## React Hooks (React 19, `useEffectEvent` for stable refs)

All hooks use context internally — no need to pass `ws`. Every hook accepts an **optional callback** for custom handling.

The provider owns **one `SharedWebSocket` per provider** (via `useSyncExternalStore`), created on mount and disposed on unmount. The instance is `null` until it is created (first render and SSR), so `useSharedWebSocket()` is nullable and the feature hooks below handle the null internally — they attach as soon as the socket is ready. For imperative call sites that need the instance, use `useSharedWebSocketOrThrow()`.

| Hook | Without callback | With callback |
|------|-----------------|---------------|
| `useSharedWebSocket()` | `SharedWebSocket \| null` (null until ready) | — |
| `useSharedWebSocketOrThrow()` | `SharedWebSocket` (throws if not ready — imperative sites only) | — |
| `useSocketEvent<T>(event, cb?)` | Returns `T \| undefined` | `cb(data)` on each event |
| `useSocketStream<T>(event, cb?)` | Returns `T[]` (accumulated) | `cb(data)` — manage your own state |
| `useSocketSync<T>(key, init, cb?)` | Returns `[T, setter]` | `cb(value)` — side effects on sync |
| `useSocketCallback<T>(event, cb)` | — | Fire-and-forget (no state) |
| `useSocketAuth()` | `{ isAuthenticated, authenticate, deauthenticate }` | — |
| `useSocketStatus()` | `{ connected, tabRole, isAuthenticated }` | — |
| `useSocketLifecycle(handlers)` | — | onConnect, onDisconnect, onReconnecting, onReconnectFailed, onLeaderChange, onError, onAuthChange |
| `useSocketReconnect()` | `{ hasFailed, reconnect }` | Drive a "Reconnect" snackbar after retries are exhausted |
| `useChannel(name, opts?)` | `Channel \| null` (null until joined) | Auto-join/leave, `{ auth: true }` for auth-aware |

```tsx
// Without callback — reactive state
const order = useSocketEvent<Order>('order.created');

// With callback — custom logic, stable ref
useSocketEvent<Order>('order.created', (order) => {
  playSound('new-order');
  analytics.track('order_received', order);
});

// Stream with limit
const [msgs, setMsgs] = useState<Message[]>([]);
useSocketStream<Message>('chat.message', (msg) => {
  setMsgs(prev => [msg, ...prev].slice(0, 50));
});

// Sync with side effect
const [cart, setCart] = useSocketSync('cart', { items: [] }, (cart) => {
  document.title = `Cart (${cart.items.length})`;
});

// Fire-and-forget
useSocketCallback<Notification>('notification', (n) => {
  if (ws.tabRole === 'leader') new Notification(n.title);
});
```

## Vue Composables

All composables accept an **optional callback** — same pattern as React hooks.

| Composable | Without callback | With callback |
|-----------|-----------------|---------------|
| `useSharedWebSocket()` | `SharedWebSocket` | — |
| `useSocketEvent<T>(event, cb?)` | `Ref<T>` | `cb(data)` on each event |
| `useSocketStream<T>(event, cb?)` | `Ref<T[]>` | `cb(data)` — manage your own ref |
| `useSocketSync<T>(key, init, cb?)` | `Ref<T>` (two-way) | `cb(value)` — side effects on sync |
| `useSocketCallback<T>(event, cb)` | — | Fire-and-forget |
| `useSocketAuth()` | `{ isAuthenticated, authenticate, deauthenticate }` | — |
| `useSocketStatus()` | `{ connected, tabRole, isAuthenticated }` | — |

## request(): cancellation and typed pairs

```ts
const ac = new AbortController();
const user = await ws.request('user.get', { id: 1 }, { timeout: 3000, signal: ac.signal });
ac.abort(); // pending request rejects with signal.reason (AbortError by default)
```

An already-aborted signal rejects immediately and sends nothing. Aborting only
stops *waiting*: no cancel frame is sent, and a late server response is ignored.

Declare request/response pairs as the second generic to type `request()`:

```ts
type Requests = { 'user.get': { data: { id: number }; response: { name: string } } };
const ws = new SharedWebSocket<Events, Requests>(url);
const { name } = await ws.request('user.get', { id: 1 }); // typed
```

Event names not in the map still work via `request<T>(event, data)`.

## validate(): reject malformed incoming events

```ts
ws.validate('trading.tick', (d): d is Tick => TickSchema.safeParse(d).success);
const ws = new SharedWebSocket<Events>(url, { onInvalid: (event, data) => report(event, data) });
```

Runs on the leader after deserialize and before fan-out: a payload for which
the validator returns `false` (or throws) is dropped in every tab and passed to
`onInvalid`. Events without a validator are untouched. The type-guard overload
requires the guard to match `Events[K]`.

## sendLimits: size and rate guard for send()

```ts
const ws = new SharedWebSocket(url, {
  sendLimits: { maxMessageSize: 64 * 1024, maxRate: { count: 20, per: 1000 } },
});
try { ws.send('chat', text); } catch (e) { if (e instanceof SendLimitError) e.reason; /* 'size' | 'rate' */ }
```

Checked synchronously in the calling tab (so one noisy tab cannot flood the
shared socket); a rejected call sends nothing and does not use rate budget.
Size is the UTF-8 length of text/JSON, `byteLength` of binary, `Blob.size`. It
applies to `send()` only, not `request()` or `stream()`, and is a guard rail,
not a substitute for server-side limits.

## stats: diagnostic counters

```ts
ws.stats; // { role, state, framesSent, framesReceived, outgoingDropped,
          //   incomingDropped, reconnects, pendingOutbox, lastMessageAt }
```

A cheap read-only snapshot for debug panels and health checks. Frame counters
and `reconnects` describe the socket **this tab owns as leader** (they stay at
their values when the tab is demoted and a follower reports zeros); `pendingOutbox`
is this tab's follower sends still awaiting delivery.

## idempotencyField: de-duplicating retried sends

```ts
const ws = new SharedWebSocket(url, { idempotencyField: 'messageId' });
ws.send('order.create', order); // → { event, data, messageId: '<unique>' }
```

Delivery from follower tabs is at-least-once (the outbox replays frames after a
reconnect or leader handover). With `idempotencyField` set, `send()` stamps each
call with a unique id **once**, before buffering, so every re-delivery of that
message carries the same id and the server can discard repeats. Pass your own
value in `extras` (same field name) to use a business key instead. The server
must actually perform the de-duplication.

## Svelte adapter (`@gwakko/shared-websocket/svelte`)

Store-contract helpers that work with `$store` syntax in Svelte 3/4/5. They do
not import `svelte`, and they attach socket listeners only while subscribed.

```svelte
<script>
  import { socketEvent, socketStatus, socketSync } from '@gwakko/shared-websocket/svelte';
  import { ws } from './ws';

  const tick = socketEvent(ws, 'trading.tick');      // latest event value
  const status = socketStatus(ws);                   // { connected, state, tabRole, isAuthenticated }
  const theme = socketSync(ws, 'theme', 'light');    // writable, synced across tabs
</script>

<p>{$status.connected ? 'online' : 'offline'} · {$tick?.price}</p>
<button on:click={() => ($theme = 'dark')}>Dark</button>
```

## Observable adapter (`@gwakko/shared-websocket/observable`)

Dependency-free observables for **Angular** (`async` pipe, `toSignal`), **RxJS**
(`from(obs)`), **Solid** (`from(obs)`) or anything that speaks
`subscribe(next | observer) → { unsubscribe }`. Listeners attach on the first
subscriber and detach on the last.

```ts
import { eventStream, statusStream, syncStream } from '@gwakko/shared-websocket/observable';

const tick$ = eventStream<Tick>(ws, 'trading.tick');   // latest event
const status$ = statusStream(ws);                      // { connected, state, tabRole, isAuthenticated }
const theme$ = syncStream(ws, 'theme', 'light');       // theme$.next('dark') syncs to all tabs
```

```html
<!-- Angular -->
@if ((status$ | async)?.connected) { online }
```

```ts
const price = toSignal(eventStream<Tick>(ws, 'tick'));   // Angular signal
```

## waitFor(): await the next event

```ts
const ready = await ws.waitFor('session.ready', { timeout: 5000 });
const done = await ws.waitFor('order.done', { filter: (o) => o.id === id, signal });
```

Resolves with the first matching event's payload (in any tab). Rejects on
`timeout`, on `signal` abort (`signal.reason`, `AbortError` by default) and when
`filter` throws. The listener is always removed, so nothing leaks.

## keepLast: latest value and replay for late handlers

```ts
const ws = new SharedWebSocket<Events>(url, { keepLast: ['trading.tick'] }); // or true
ws.latest('trading.tick');                                  // last payload or undefined
ws.on('trading.tick', render, { replay: true });            // render(last) now, then live
```

Handy when a component mounts after the event already arrived (a
`BehaviorSubject`-like read). The cache lives in each tab's memory (all tabs
receive every event, so each fills its own); `true` keeps at most 200 distinct
event names. It starts empty in a tab opened later.

## whenConnected(): await the connection

```ts
await ws.whenConnected({ timeout: 5000, signal });
ws.send('hello', {});
```

Resolves as soon as this tab sees the connection as `connected` (immediately if
it already is); rejects on `timeout` or `signal` abort. Unlike `send()`, which
buffers while offline, this lets you gate an action on a live socket.

## onPattern(): glob subscriptions

```ts
ws.onPattern('order.*', (data, event, raw) => log(event, data)); // order.created, order.paid …
ws.onPattern('*', (data, event) => debugLog(event, data));       // every wire event
```

`*` matches any characters (including dots); everything else is literal.
Handlers get the concrete event name as the second argument, fire in every tab
after exact-name handlers, and are isolated from each other's exceptions.
Matching runs against the wire event name, so a channel event arrives as
`channel:event`.

## React / Vue: status, pattern and stats hooks

```tsx
const { connected, state, tabRole } = useSocketStatus();   // updates instantly from socket events
useSocketPattern<Order>('order.*', (order, event) => log(event, order));
const stats = useSocketStats(2000);                        // React: SocketStats | null · Vue: Ref<SocketStats>
```

`useSocketStatus` now reacts to connect / disconnect / reconnect / leader / auth
events immediately (the 1s poll stays as a safety net) and also returns
`state` (`'connecting' | 'connected' | 'reconnecting' | 'closed' | 'failed'`).
`useSocketPattern` wraps `ws.onPattern`; `useSocketStats` polls `ws.stats`.
Available from both `@gwakko/shared-websocket/react` and `/vue`.

## Typed channels and stricter typed maps

```ts
type ChatEvents = { message: { text: string }; typing: { userId: string } };
const chat = ws.channel<ChatEvents>('chat:1');
chat.send('message', { text: 'hi' });         // payload checked
chat.on('typing', (t) => t.userId);           // handler typed
```

`Channel<TEvents>` is generic (default: untyped, as before); `useChannel<T>()`
in the React and Vue adapters takes the same parameter.

When an event name is **declared** in `SharedWebSocket<Events, Requests>`, a wrong
payload is now a compile error for `send()`, `validate()` and `request()`.
Previously the permissive "any name" overload silently accepted it. Names you did
not declare, and untyped instances, still accept anything. Type-level regression
checks live in `types-test/` and run with `npm run typecheck`.
