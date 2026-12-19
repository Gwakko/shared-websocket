# Changelog

All notable changes to `@gwakko/shared-websocket` are documented here.
The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.22.1] - 2026-12-19

### Fixed

- **`useSocketSync` (React) with `syncPersist`:** the restored value is shown even when the socket
  appears after the first render (it used to stay on `initialValue`).
- **`channel().send()`** now enforces `sendLimits` and stamps `idempotencyField` like `send()`.
- **Worker + `auth()`:** a `heartbeatTimeout` reconnect asks the main thread for fresh connect
  params (it reused the old URL / auth frame, so a logged-out user could silently return
  authenticated). The inline and built-in workers are fixed; the template already reconnected via
  the normal path.
- **Svelte:** `socketSync` falls back to its initial value after `unsync()` (it emitted
  `undefined`); `socketStatus` has a 1s safety-net refresh so `connecting` is reflected.
- **`validate()`** accepts any truthy result (not only `true`); a Promise-returning validator is
  rejected since it cannot be awaited.
- **`authTransport: 'first-message'`:** the login frame is no longer sent twice per connect.

## [0.22.0] - 2026-12-19

### Added

- **Server guide: contract for newer client features** (`request` echo of `requestId`, `resume`,
  `idempotencyField`, `heartbeatTimeout`, guard rails vs. server-side enforcement).
- **`onExpire` and `stats.expired`** — observe sends dropped by `messageTtl`. The worker protocol
  gains an `expired` message (re-copy `socket.worker.template.txt` if you use your own worker).
- **Typed channels.** `ws.channel<ChatEvents>(name)` / `useChannel<ChatEvents>(name)` type the
  channel's `on` / `once` / `send` / `stream` per event. Untyped use is unchanged.
- **Type-level tests** (`types-test/`, run by `npm run typecheck` and CI).
- **React and Vue hooks for the newer APIs.** `useSocketPattern` (glob subscriptions) and
  `useSocketStats` (`ws.stats`) in both adapters; `useSocketStatus` now also returns `state`, and
  updates from socket events immediately instead of waiting for its 1s poll. The adapters now have
  tests (happy-dom for React, SSR render for Vue; new devDependencies `react-dom`, `happy-dom`).
- **`messageTtl`** — sends queued while offline are dropped, not delivered late, once older than N ms
  (leader buffer on the main thread and in workers, plus the follower outbox). Re-copy
  `socket.worker.template.txt` if you use your own worker.
- **`onPattern(glob, handler)`** — subscribe to every event matching a glob such as `order.*`;
  the handler receives `(data, event, raw)`.

### Fixed

- **`useSocketSync` (React and Vue) after `unsync()`.** A removed key delivered `undefined` into the
  hook's state, and in Vue the watcher then synced `undefined` back, resurrecting the key. Both now
  fall back to the initial value, and Vue no longer re-broadcasts it. React's hook also returns a
  third element, `clear()`, which removes the key in every tab.
- **Typed event maps now reject a wrong payload for a declared event.** `send()`, `validate()` and
  `request()` used to fall through to the permissive any-name overload, so
  `ws.send('tick', { price: 'x' })` compiled even with `tick: { price: number }`. Undeclared names
  and untyped instances still accept anything. This can surface existing mistakes as compile errors.
- **`connect()` after `disconnect()` no longer silently does nothing.** `disconnect()` disposes the
  instance; a later `connect()` used to resolve while leaving a connection-less "follower". It now
  rejects with a clear error asking for a new instance.

## [0.21.0] - 2026-12-19

### Added

- **`connectTimeout`** — abandon a connection attempt that has not opened after N ms and retry
  via the normal backoff (main thread, built-in/inline worker and the worker template; re-copy the
  template if you use it).
- **`whenConnected({ timeout, signal })`** — promise that resolves once the connection is up.
- **Reconnect on `online`** (`reconnectOnOnline`, default on) — the leader retries immediately
  when the network returns while `reconnecting` or `failed`, instead of waiting out the backoff.
- **`keepLast`, `latest(event)` and `on(event, fn, { replay: true })`** — remember the last
  payload of incoming events so late consumers can read it or get it replayed.
- **`waitFor(event, { timeout, signal, filter })`** — promise for the next matching event,
  with timeout/abort support and no leaked listeners.
- **`resume`** — tabs track the last server event id (`ws.lastEventId`); after a reconnect or
  leader handover the leader sends a `resume` frame with it (after auth and re-joins) so the
  server can replay missed events.
- **Observable adapter** (`@gwakko/shared-websocket/observable`): `eventStream`, `statusStream`,
  `syncStream` — dependency-free observables for Angular (`async` pipe / `toSignal`), RxJS
  and Solid (`from`).
- **`unsync(key)` and `syncPersist`.** `unsync` deletes a synced key in every tab (and
  for late-joiners); the opt-in `syncPersist` stores `sync()` values in `localStorage`
  (or a custom storage, with a `keys` allow-list) so they survive reloads.
- **Multi-tab e2e tests** (Playwright, real Chromium): one shared socket across tabs,
  event fan-out, and `leaderLock` failover after an abrupt leader exit. Run with
  `npm run test:e2e`; also a CI job.
- **`leaderLock`** (opt-in) — Web Locks accelerator for leader failover: a closed or
  crashed leader releases its lock instantly and a follower elects immediately instead
  of waiting for `leaderTimeout`. The existing election still arbitrates.
- **CI and provenance publishing.** GitHub Actions run typecheck, tests and build on
  Node 20/22; publishing a GitHub release runs `npm publish --provenance` (needs an
  `NPM_TOKEN` automation secret).
- **Svelte adapter** (`@gwakko/shared-websocket/svelte`): `socketEvent`, `socketStatus`
  and `socketSync` stores implementing Svelte's store contract with no `svelte`
  dependency; listeners attach on the first subscriber and detach on the last.
- **`idempotencyField`** — stamps every `send()` with a unique envelope id that stays
  constant across outbox retries and leader handovers, so servers can de-duplicate
  at-least-once deliveries. A value in `extras` overrides it.
- **`ws.stats`** — read-only counters (frames sent/received/dropped, reconnects,
  pending outbox, last message time, role/state) for debug panels and health checks.
- **`sendLimits` guard for `send()`.** `maxMessageSize` (bytes) and `maxRate`
  (`{ count, per }` sliding window) make an offending call throw `SendLimitError`
  (`reason: 'size' | 'rate'`) in the calling tab, sending nothing.
- **`validate(event, guard)` for incoming events.** Payloads failing the guard (or
  throwing) are dropped on the leader before reaching any tab; the new `onInvalid`
  option is notified. The type-guard overload ties the guard to `Events[K]`.
- **`request()` accepts an `AbortSignal` and typed pairs.** The third argument may be
  `{ timeout?, signal? }` (a plain number still works). Abort rejects with
  `signal.reason`, cleans up timers/listeners on leader and follower, and sends
  nothing if already aborted. New second generic `SharedWebSocket<Events, Requests>`
  types `request()` payload/response per event; exports `RequestMap`, `RequestOptions`.

### Fixed

- **A tab opened after the others now catches up on shared state.** `sync()`
  values and the auth state only travelled as live broadcasts, so a tab opened
  later started empty: `getSync()` blank, `isAuthenticated === false`, and — after
  a leader handover — no token to re-login with (the server silently stayed
  unauthenticated) and no token refresh. On creation a tab now asks the open tabs
  for a snapshot (first reply wins; anything received live in the meantime beats
  it) and applies it, notifying `onSync` / `onAuthChange` listeners. Nothing is
  persisted: a tab that opens alone starts empty. The auth token is part of the
  snapshot (same-origin `BroadcastChannel`, one-shot reply topic) so the new tab
  can log in again if it becomes leader.

- **`connected` is now truthful in follower tabs, and late tabs learn the
  connection state.** `ws.connected` returned `true` in every follower regardless
  of the leader's socket (even while it was reconnecting or had failed). Every tab
  now tracks the leader's lifecycle events: `connected` reflects reality and the new
  `connectionState` (`'connecting' | 'connected' | 'reconnecting' | 'closed' |
  'failed'`) gives the detail. A tab opened later adopts the state in its snapshot
  and fires `onConnect` / `onReconnecting` / `onReconnectFailed` accordingly. If a
  leader tab dies without notice, followers stay stale until the next leader
  starts connecting (≤ `leaderTimeout`). **Behaviour change:** code that relied on
  `ws.connected === true` in followers regardless of the connection will now see
  `false` while disconnected (which is what `useSocketStatus().connected` should
  have shown).

- **Native-notification permission is no longer requested from `push()`.**
  `Notification.requestPermission()` was called whenever `push()` registered a
  handler with a `title` — never inside a user gesture, so Safari/Firefox ignore
  it and Chrome's quiet UI suppresses it. New `ws.requestNotificationPermission()`
  (resolves `'granted' | 'denied' | 'default' | 'unsupported'`, never rejects) is
  meant to be called from a click handler. **Behaviour change:** apps that relied
  on the automatic prompt must call it; until permission is `granted` native
  notifications are skipped (custom `render` is unaffected).
- **`off(event, handler)` now removes handlers registered with `once()`.** The
  internal once-wrapper hid the original handler from `off`, so it could not be
  removed before firing.
- **The inline worker's object URL is revoked** once the worker has loaded (or on
  disconnect) instead of living in memory for the page's lifetime.

### Security

- **Logout and revocation now switch the connection to guest mode.**
  `deauthenticate()` (from any tab) and server `$auth:revoked` make later
  reconnects — main thread and Worker — carry no connect-time token and skip the
  `auth()` callback, so a dropped connection comes back as a guest instead of
  silently re-authenticating through a stale credential or ending up `failed`
  because `auth()` has nothing to return. A static `authToken` is retired for good;
  `auth()` is consulted again after the next `authenticate()`. Logging out while the
  socket had given up (auth-failure close) reconnects it as a guest right away, and
  a tab promoted to leader after a logout starts as a guest. The live connection
  stays open. **Behaviour change:** if your `auth()` previously kept returning a
  token after `deauthenticate()` and relied on it for reconnects, it is no longer
  called until the next login. New worker command `params` (built-in worker,
  inline worker and template) updates the next reconnect's URL without touching
  the live socket.

## [0.20.0] - 2026-12-19

### Added

- **`authTransport`: keep the connect token out of the URL.** New option
  `authTransport: 'query' | 'subprotocol' | 'first-message'` (default `'query'`,
  unchanged behaviour). `'subprotocol'` sends `bearer.<token>` (prefix via
  `authSubprotocolPrefix`) in `Sec-WebSocket-Protocol`; `'first-message'` opens a
  token-free URL and sends the `auth-login` frame — built through your
  `frameBuilder` and outgoing middleware — as the very first message, before any
  buffered frame. Works on the main thread and in Worker mode (the worker
  protocol's `connect` / `url` / `reconnect` messages now also carry `protocols`
  and `firstMessage`; the built-in worker, the inline worker and the template
  are updated — re-copy the template if you use it). `auth()` is re-resolved on
  every reconnect in all transports. A token that can't be carried by the chosen
  transport (or an auth frame dropped by middleware) fails closed with the
  `failed` state and a token-free `debug` log. See *Auth transport* in
  `docs/api-reference.md` for the server-side requirements.

### Security

- **A static `authToken` is no longer reused after logout or revocation.**
  `deauthenticate()` (from any tab) and server `$auth:revoked` now drop it, so
  later reconnects — main thread and Worker — don't silently re-authenticate via
  the URL / subprotocol. The live connection stays open. New worker command
  `params` (built-in worker, inline worker and template) updates the next
  reconnect's URL without touching the live socket. An `auth()` callback is still
  the app's to control.
- **The runtime auth token no longer lives in the app-visible sync store.**
  It was stored under the internal `$auth:token` sync key, readable via
  `getSync()` / `onSync()` and overwritable via `sync()`. It is now a private field
  of the auth manager, fanned out on a dedicated bus topic (`ws:auth-token`) only
  so a newly promoted leader can re-login.
- **Followers no longer push the token through the dispatch pipeline.**
  `authenticate()` in a follower used to send an `auth-login` dispatch carrying the
  token over `ws:dispatch`; it now just hints the leader (no token in the hint),
  which logs in with the token it already holds.

## [0.19.1] - 2026-12-19

### Fixed

- **`socket.worker.template.txt` now implements the current worker protocol.**
  The copy-paste template lacked `reconnect`, the `failed` state,
  `authFailureCloseCodes`, `reconnectMaxRetries` and the fresh-URL handshake
  (`url-request` / `url` / `url-failed`), so a worker copied from it kept
  reconnecting with the original, eventually stale, token and ignored manual
  `reconnect()`. If you copied the template earlier, re-copy it (keep your own
  `serialize` / `deserialize`). A new test runs the built-in worker and the
  template through the same protocol suite so they can't drift apart again.

## [0.19.0] - 2026-12-19

### Added

- **`stream(event, signal?, options?)` back-pressure.** New `options.maxQueue`
  (positive integer, default unbounded) caps the buffer of a slow consumer, and
  `options.overflow` (`'drop-oldest'` default | `'drop-newest'`) picks which event
  is discarded when it is full, and `options.onOverflow(dropped)` is called for
  every discarded event (errors it throws are reported, not propagated). Also on
  `Channel.stream()`. Invalid options throw
  `RangeError` at call time. New exported type `StreamOptions`.

## [0.18.0] - 2026-12-19

### Upgrade notes

Behaviour changes worth checking before upgrading from 0.17.x:

1. **`request()` now sends a top-level `requestId`.** Every request frame carries
   a generated `requestId`, and a response that echoes a *different* `requestId`
   is ignored. Servers that echo it back get exact matching. Servers that just
   echo the event name keep working (one response resolves one request, oldest
   first). If your server **rejects unknown top-level fields**, either accept
   `requestId` or strip it in an outgoing middleware / `frameBuilder`.
2. **Internal handler keys moved to a reserved namespace.** Lifecycle and sync
   keys now start with U+001E, and incoming events whose name contains that
   character are dropped. Application event names are unaffected. Only code that
   subscribed to the old internal strings (`$lifecycle:*`, `sync:<key>`) through
   `on()` directly is affected; use `onConnect`, `onSync`, `onAuthChange`, etc.
3. **Server-side leave is delayed by ~150 ms.** `channel.leave()` /
   `unsubscribe()` now wait for a cross-tab check and send the leave frame only
   when no handle in any tab still uses the channel/topic. Re-joining within that
   window cancels the leave.
4. **Listener errors are reported, not thrown.** An exception in a handler no
   longer reaches the sender or other handlers; it is surfaced via
   `reportError` (visible to `window.onerror` / Sentry). Code that relied on a
   throwing handler aborting a dispatch will behave differently.
5. **Custom `workerUrl` workers:** the built-in worker now asks the main thread
   for a fresh URL before reconnecting (`url-request` / `url` / `url-failed`
   messages) when `auth()` is configured. Custom workers that ignore these keep
   the old behaviour (reconnect with the original token URL). The copy-paste
   `socket.worker.template.txt` does not implement them yet.
6. **Server-side note:** `$auth:revoked` is still a server-driven event that logs
   out every tab. Make sure your server never relays user-supplied event names.

### Fixed

- **Logout during an in-flight token refresh is no longer undone.** The refresh
  result is discarded if the user was deauthenticated/revoked meanwhile.
- **Auth-scoped channels/topics are dropped in every tab on logout/revocation**
  (previously only the leader left them; followers kept handlers and re-joined
  them on the next reconnect or handover).
- **`channel.leave()` / `unsubscribe()` no longer cut off other handles/tabs.**
  The server-side leave is sent only once no handle in this tab and no other tab
  uses the channel/topic (~150 ms cross-tab check).
- **`SharedSocket` reconnect backoff now actually grows** (was stuck at ~1 s).
- **No connection is opened after dispose/supersede while `auth()` is pending**
  (`SharedSocket`, `WorkerSocket`) — previously this leaked a live socket.
- **Worker mode re-resolves `auth()` on every reconnect** (new
  `url-request`/`url`/`url-failed` worker messages; custom `workerUrl` workers
  that don't implement them keep the old behaviour). `reconnect()` also works
  when the first `auth()` failed, and the worker honours `pingPayload`.
- **`request()` no longer cross-wires responses.** Requests now carry a
  top-level `requestId`; a response echoing a different `requestId` is ignored,
  and legacy servers that just echo the event name resolve one request per
  response (oldest first). Servers that reject unknown top-level fields should
  be told about `requestId`, or drop it in an outgoing middleware/`frameBuilder`.

- **Server frames can no longer fire internal handlers by event name.** An
  event such as `sync:<key>` or `$lifecycle:auth` used to trigger `onSync` /
  `onAuthChange` etc. with attacker-chosen data. Internal keys now live in a
  reserved namespace (prefix U+001E) and incoming events containing that
  character are dropped. `$auth:revoked` remains a server-driven event by design
  — make sure your server never relays user-supplied event names.

- **Follower `send()` is no longer lost when the leader socket can't take it.**
  The leader used to acknowledge (flush) a dispatch even if the socket was
  `failed`/`closed` and silently discarded the frame. `transmit()` now reports
  `sent` / `dropped` / `undeliverable`; undeliverable frames stay in the
  originator's outbox and are replayed on the next connect. Intentional drops
  (middleware / `frameBuilder` returning `null`) are still flushed.
- **Fast reconnects no longer replay pending frames twice.** Overlapping
  post-connect replays are now invalidated per connection.

- **A throwing handler no longer breaks the others.** An exception in one
  `on()` / `onConnect()` / `TabSync.on()` / bus / socket listener used to abort
  the whole fan-out (skipping sibling handlers, channel routing and the
  `Channel.ready` ack matchers) and could propagate into the sender. Each
  listener now runs isolated and its error is surfaced via `reportError`
  (`window.onerror` / Sentry see it). A malformed bus `response` without a
  payload is ignored instead of throwing.

- **A tab demoted by a forced step-down keeps watching the new leader.** It
  previously stopped monitoring heartbeats, so if the replacement leader later
  died the connection stayed down until a visibility change.

- **`stream()` with an already-aborted `AbortSignal` no longer hangs forever**,
  and `SubscriptionManager`'s last-message cache is bounded (1000 entries,
  oldest evicted) instead of retaining a payload for every event name ever seen.

## [0.17.3]

### Changed

- **The React provider now owns one `SharedWebSocket` per provider via
  `useSyncExternalStore`.** A per-provider store creates the instance on the
  first subscriber (commit-time, never during a render) and disposes it when the
  last subscriber leaves — so there is exactly one instance per provider, and a
  render React throws away never constructs anything.

- **BREAKING (React types): `useSharedWebSocket()` now returns
  `SharedWebSocket | null`.** The instance is `null` until the provider's socket
  is created (the first render, and SSR). The feature hooks (`useSocketEvent`,
  `useSocketSync`, `useChannel`, …) handle the null internally and attach as soon
  as the socket is ready, so typical app code is unaffected — but direct callers
  of `useSharedWebSocket()` must now handle `null`.

- **BREAKING (React types): `useChannel()` now returns `Channel | null`** (null
  until the channel is joined, once the socket exists).

### Added

- **`useSharedWebSocketOrThrow()`** — non-null accessor for imperative call sites
  (event handlers, effects) that need the instance and run after the provider has
  mounted. Throws if used before the socket is ready (e.g. during the first
  render).

### Internal

- **React and Vue adapters reorganized into per-framework folders**
  (`src/adapters/react/`, `src/adapters/vue/`). The monolithic `react.ts` /
  `vue.ts` were split into per-concern modules (`context`/`plugin`, `auth`,
  `events`, `state`, `status`, `subscriptions`) plus `sync.ts`, each re-exported
  from a barrel `index.ts`. Public entry points are unchanged
  (`@gwakko/shared-websocket/react`, `/vue`, `/sync/react`, `/sync/vue`), and the
  Vue adapter's behavior/exports are unchanged.

## [0.16.0]

### Internal

- **Refactor: extracted `FramePipeline`, `IncomingPipeline`, `Outbox`,
  `SubscriptionRegistry`, `AuthManager`, and `PushManager` from
  `SharedWebSocket`.** The outgoing path (build frame → middleware → socket
  write) is now `FramePipeline`; the receive path (incoming middleware → extract
  event/data → per-event deserialize) is now `IncomingPipeline`; the
  at-least-once follower-dispatch buffer + cross-tab gather/replay is now
  `Outbox`; channel/topic bookkeeping (refcounts) plus the cross-tab
  subscription gather/replay-on-handover is now `SubscriptionRegistry`; runtime
  auth (login/logout, token refresh, re-auth on reconnect, server revocation,
  and the auth-scoped channel/topic auto-leave) is now `AuthManager`; and
  notification routing (render-vs-native, `target` tab selection) is now
  `PushManager`. `SharedWebSocket` delegates to all six, shrinking the god
  object and making those paths independently testable. No behavior or API
  change — the full suite passes unchanged. (The `push()` config type is now
  exported as `PushConfig`.)

- **DOM listeners now use an `AbortController`.** The `document`
  (`visibilitychange`) and `window` (`pagehide`/`pageshow`) listeners are
  registered with a shared `{ signal }` and removed in one `abort()` on
  dispose, instead of a manual `removeEventListener` per listener.

- **Centralized magic values in `src/constants.ts`.** All internal
  `BroadcastChannel` topic names (`coord:*`, `ws:*`), `SubscriptionManager`
  lifecycle keys (`$lifecycle:*`), the auth-token sync key, the bus channel
  name, and the tuning defaults (election/heartbeat/leader timeouts, reconnect
  backoff/delay, buffer sizes, gather windows, request/ack timeouts) now live
  as named constants instead of scattered literals. Internal only — the string
  values are unchanged, so cross-tab behavior is identical.

- **Test harness.** Added a vitest suite (`test/`) with in-memory
  `BroadcastChannel` and `WebSocket` mocks. Covers leader election, the
  split-brain tie-break, health-verified takeover, the `heartbeatTimeout`
  liveness watchdog, the leader-local `request()` path, and the
  outbox/handover machinery (follower→leader routing, subscription replay on
  promotion, pending-event replay, and no-duplicate-after-flush),
  visibility-driven takeover (and the `recoverOnActivate` opt-out), the
  `ws:request` responder teardown on demotion, `SubscriptionRegistry`
  refcounting + union replay, the auth surface (login/logout, cross-tab sync,
  reconnect re-auth, server revocation, token refresh), `PushManager`
  notification routing, `IncomingPipeline` frame transform, `sync()` cross-tab
  state, and `channel().ready` ack matching (ok / reject / pending / timeout /
  leave-before-ack / no-matcher). Run with `npm test`.

### Added

- **`heartbeatTimeout` — silently-dead socket detection.** The connection
  heartbeat was send-only: it pushed a ping every `heartbeatInterval` but never
  checked for a reply, so a connection dropped without a close frame (sleep,
  Wi-Fi→cellular, captive portal, NAT timeout) stayed `connected` until the OS
  TCP timeout fired `onclose` — minutes, sometimes never. This also meant the
  new leader health check could see a zombie as "connected." Set
  `heartbeatTimeout` (ms) to force-reconnect when no inbound message (server
  data or pong) arrives within the window. Opt-in (default `0`), works in both
  main-thread and worker modes. Requires the server to send periodic data or
  answer the ping.

### Fixed

- **A leader that's bfcached or closed without `beforeunload` now relinquishes
  the connection.** Cleanup hung off `beforeunload`, which doesn't fire on
  mobile Safari, on tab discard, or when a page enters the back/forward cache —
  so a leader could vanish while still "holding" the socket, leaving followers
  to wait out the heartbeat timeout. Switched to `pagehide`: a real unload
  (`persisted: false`) tears down as before, while entering bfcache
  (`persisted: true`) abdicates leadership (without tearing down) so a live tab
  takes over immediately, and `pageshow` restore re-enters the election.

- **Token refresh no longer lapses on a backgrounded leader.** The refresh ran
  on a `setInterval`, which browsers throttle (and eventually freeze) in hidden
  tabs — so a long-idle leader's token could expire before the next tick,
  closing the socket with an auth-failure code. The refresh now uses a
  self-rescheduling timer plus an elapsed-time **catch-up on re-activation**:
  when the tab becomes visible and a refresh is overdue by ≥ one interval, it
  refreshes immediately. An overlap guard prevents a double refresh when a
  throttled tick and the catch-up fire close together.

- **`ws.request()` from the leader tab no longer times out.** `request()`
  routed through `bus.request('ws:request')`, but the responder is registered
  only on the leader and `MessageBus` ignores requests from its own tab — so a
  leader calling `request()` got no answer and always hit the 5s timeout.
  The owning tab now resolves requests locally against its socket.

- **`ws:request` responder leak across leader handover.** The responder was
  registered on promotion but never removed on demotion. A demoted tab kept
  answering with a null socket (throwing), and each re-promotion stacked
  another responder — sending the request to the server multiple times. It's
  now torn down on every leadership loss and re-registered cleanly.

- **Election split-brain on simultaneous candidates.** Two tabs running
  `elect()` at the same instant both saw no rejection and both became leader
  (two sockets). Elections now carry the candidate's tabId and a lower-tabId
  candidate deterministically pre-empts a higher one, so concurrent elections
  converge on a single leader. This also hardens the new active-tab takeover,
  where several tabs can detect a dead leader at once.

## [0.15.0]

### Added

- **Stuck-leader recovery on idle tabs (health-verified takeover).** Browsers
  throttle (and eventually freeze) timers in backgrounded tabs. When the
  *leader* tab was the one backgrounded, its heartbeat slowed/stopped and its
  WebSocket could be silently killed — yet the dead leader still "held"
  leadership, so a normal election kept deferring to it and the connection
  stayed stuck after you switched tabs.

  `TabCoordinator` now verifies *real* leader health via a `BroadcastChannel`
  ping/pong: a leader only answers a ping while its socket is genuinely
  `connected` (wired up by `SharedWebSocket` via `setHealthCheck`). A zombie
  leader stays silent and is forced to step down so an active tab can take
  over. The check fires from two independent triggers:
  - on `visibilitychange` when a tab becomes visible (`verifyLeader()`), and
  - from the follower's heartbeat-staleness timer, which keeps running on any
    tab that *stays* active — covering the case where the current tab was
    never hidden but a different, backgrounded tab held the dead leader. This
    path previously re-elected blindly (and got rejected by the zombie).

  A leader that finds its *own* socket dead on re-activation reconnects in
  place instead of handing off.

### Options

- `leaderPingTimeout` (default `1500` ms) — how long an active tab waits for
  the leader's pong before taking over.
- `recoverOnActivate` (default `true`) — master switch for the active-tab
  verification. Set `false` to rely solely on heartbeat timeout.

## [0.14.6]

### Fixed

- **Duplicate `subscribe` frame on the first connect.** `dispatch()`'s
  follower path buffered *every* frame kind into `pendingOutbound`, the
  local replay buffer drained by `replayPendingDispatches()` on connect.
  But channel/topic/auth frames are also tracked separately
  (`channelRefs`, `topicRefs`, the auth token) and re-sent by
  `resubscribeOnConnect()`. Since `onConnected()` runs both, a channel
  joined before the socket was connected — the common case, `channel()`
  is called at component mount and the socket opens a moment later —
  was sent to the server **twice**: once from `resubscribeOnConnect()`,
  once from `replayPendingDispatches()`.

  Harmless on an idempotent server, but a wasteful duplicate `subscribe`
  (and `topic-subscribe`) on the wire for every channel.

  The fix limits the `pendingOutbound` replay buffer to `event`
  dispatches — the only kind not otherwise re-established on connect.
  Channel / topic / auth frames now flow through `resubscribeOnConnect()`
  alone. Follower→leader routing (`bus.publish('ws:dispatch')`) and
  `event` replay across leader handover are unchanged.

## [0.14.5]

### Fixed

- **Critical: leader-tab handlers now fire for incoming events.**
  `MessageBus.subscribe`'s wrapper rejected any message whose `source`
  matched the local `tabId`, but `MessageBus.broadcast()` deliberately
  self-delivers via `handleMessage(msg)`. The two cancelled out: the
  leader tab broadcasted `ws:message` after receiving a server frame,
  the broadcast was self-delivered, and the wrapper silently dropped
  it. Net effect: **the leader tab's own `ws.on(...)`,
  `useSocketEvent`, `useSocketCallback`, `useSocketStream`,
  `useSocketLifecycle` handlers never fired** for server events,
  lifecycle changes, or `ws.sync` updates the leader originated.

  This was visible immediately in single-tab apps (the leader is the
  only tab; no events ever reached handlers) and partially in
  multi-tab setups (other tabs worked; the leader didn't).

  The fix narrows the self-skip to `type: 'publish'` (fire-and-forget
  to other tabs) so `type: 'broadcast'` (intentionally fan-out-to-all
  including self) reaches local handlers.

  Pre-existing since the first MessageBus commit — affects every
  prior 0.x release.

## [0.14.4]

### Changed

- **Debug logger output updated for the new pipeline.** Previously
  `→ send chat.message {data}` and `← recv chat.message {data}` —
  fine for the legacy two-key envelope but missing the new context:
  `extras`, the actual wire `frame` after `frameBuilder`, and the full
  `raw` envelope on receive.

  New format keeps a human-readable headline (event name / channel /
  topic) and adds a structured detail object:
  ```
  → send subscribe chat:room_42 { payload: {channel:'chat:room_42'}, frame: {...} }
  → send event chat.message      { payload: {...}, frame: {...} }
  ← recv chat.message            { data: {...}, raw: {...} }
  → send auth-login (token redacted)
  ✗ outgoing dropped by middleware event chat.message
  ```

### Fixed

- **Auth tokens no longer appear in debug logs.** `kind: 'auth-login'`
  send lines previously logged `payload.data` (the token) and the
  built wire frame. Both are now suppressed and replaced with
  `(token redacted)`. Worth flagging if you piped debug logs to a
  log aggregator while authentication was happening — historical
  records may contain tokens; rotate any keys captured before this
  release.

## [0.14.3]

### Added

- **`refresh` callback + `refreshTokenInterval`** — proposal #6 knob 3.
  Pre-emptive token refresh for long-running tabs. The library runs a
  leader-only `setInterval` that calls `refresh()` (or falls back to
  `auth()` if `refresh` is unset) and feeds the new token through
  `authenticate()`. Use ~80% of your token TTL as the interval.
  ```ts
  new SharedWebSocket(url, {
    auth: () => fetchInitialToken(),
    refresh: () => fetchNewToken(),
    refreshTokenInterval: 50 * 60_000, // 50 min for a 60-min token
  });
  ```
  If `refresh()` throws, the failure is logged at `warn` and the timer
  keeps running for the next interval — `authFailureCloseCodes` /
  `ws.authenticate(...)` still cover the "we missed the window" case.
- **README "Server Compatibility" section** — proposal #7.1. Quick
  reference table (Pusher / Reverb / Phoenix / ActionCable / custom
  flat-fields / proprietary) with links to fully-worked
  `frameBuilder` samples in `docs/configuration.md`.

### Changed

- **`frameBuilder` return-value contract** — `undefined` now means
  "fall back to the library default for this kind" instead of "drop
  the frame". `null` still drops. Lets users override only the kinds
  that differ from the default without writing exhaustive switches:
  ```ts
  frameBuilder: (kind, p) => {
    if (kind === 'subscribe') return { type: 'subscribe', channel: p.channel };
    return undefined; // everything else uses the default
  }
  ```
  Strictly additive — previously both `null` and `undefined` dropped,
  so any builder that explicitly returned `undefined` to drop a frame
  needs to switch to `null`. (Unlikely in practice — dropping by
  returning nothing is unusual.)

## [0.14.2]

### Added

- **Outbound dispatch buffer with leader-handover replay** — proposal
  #5a. When a follower's send was lost between BroadcastChannel
  receive and the leader's `socket.send` (e.g. the leader tab closed
  mid-handover), the frame previously vanished. Each tab now keeps its
  follower-routed dispatches in a local `pending` map keyed by id. The
  leader broadcasts `ws:dispatch-flushed` after processing; the
  originator drops the entry. On leader promotion, the new leader
  gathers pending entries from every surviving tab and replays them
  on the fresh socket after subscriptions are restored.
- **`outboundBufferSize` option** (default `100`, set to `0` to
  disable). Caps memory; oldest entries drop on overflow.

### Changed

- Replay is **at-least-once**: a leader that dies after `socket.send`
  but before broadcasting `flushed` will cause a duplicate when the
  next leader replays. Make server-side handlers idempotent (e.g.
  dedupe by message id) if duplicate effects would matter. Documented
  in `docs/configuration.md` "Outbound buffer & leader handover".

## [0.14.1]

### Added

- **`Channel.ready: Promise<void>`** — proposal #3. Lets callers await
  the server's subscribe ack before attaching handlers, so messages
  that race with subscribe registration aren't lost and authz failures
  surface as a real rejection instead of "no events ever arrived":
  ```ts
  const ch = ws.channel('rooms:lobby');
  try {
    await ch.ready;
    ch.on('new_msg', renderMsg);
  } catch (err) {
    toast.error(err.message);   // rejected, timed out, or .leave()d first
  }
  ```
- **`events.channelAckMatcher`** + **`events.channelAckTimeout`** —
  configure how `Channel.ready` decides ack/reject for protocols that
  send subscribe replies (Phoenix `phx_reply`, ActionCable
  `confirm_subscription`, etc.). Returns `'ok'` / `'reject'` /
  `'pending'` per incoming frame; matcher exceptions are treated as a
  hard reject. Default timeout 5000 ms.
- **`ChannelAckResult` type** exported from the package root.

### Changed

- **Default `Channel.ready` behavior is non-breaking.** Without
  `channelAckMatcher` configured the promise resolves immediately
  after the subscribe frame is dispatched — fire-and-forget servers
  don't change behavior. Only opting into a matcher makes `ready`
  block on a real ack.

## [0.14.0]

### Added

- **`events.frameBuilder` hook** — full control over the outgoing wire
  shape per `FrameKind`. The default two-key `{ [eventField]:
  <name>, [dataField]: <data> }` envelope only fits a subset of
  servers; Pusher-extended, Reverb, Phoenix, and any custom server with
  more than two top-level fields (`type` discriminator **plus**
  `channel` **plus** `event` **plus** `data`) couldn't be expressed
  before without reaching into `extras` / `serialize` / middleware as
  workarounds. Now they're a single `frameBuilder` function that maps
  semantic frame kinds to whatever shape the server expects:
  ```ts
  events: {
    frameBuilder: (kind, p) => {
      switch (kind) {
        case 'subscribe': return { type: 'subscribe', channel: p.channel };
        case 'event':     return { type: 'event', channel: p.channel, event: p.event, data: p.data };
        // ...
      }
    },
  }
  ```
- **`FrameKind` and `FramePayload` types** are exported from the
  package root for users writing custom builders.
- **Channel-aware events.** `Channel.send` now passes the channel name
  as a structural `FramePayload.channel` field instead of
  string-joining it onto the event name. The default builder still
  produces `${channel}:${event}` on the wire (back-compat); custom
  builders can put the channel in a top-level field.

### Changed

- **Outgoing middleware now runs on the leader for follower-routed
  sends.** Previously middleware was applied on the originating tab
  before publishing to `BroadcastChannel`, but the leader's bus
  subscriber rebuilt the frame from scratch — silently dropping any
  middleware modifications. Frames are now built and middleware runs
  exactly once, on the tab that owns the socket. If you depended on
  the old per-tab behavior (e.g. tab-local context like a per-tab id),
  thread that context through the bus payload.
- **Internal frame pipeline unified.** `send`, `subscribe`,
  `unsubscribe`, `channel().send` / `.leave()`, `authenticate`,
  `deauthenticate`, and the `request()` responder all route through a
  single `dispatch(kind, payload)` → `transmit(kind, payload)`
  pipeline. The follower→leader bus topic is renamed `ws:send` →
  `ws:dispatch` and now carries `{ kind, payload }` instead of
  `{ event, data, extras }`.
- **`request()` now respects `eventField`/`dataField`.** The
  leader-side responder previously sent literal `{ event, data }`
  regardless of the configured field names. It now goes through
  `transmit('event', ...)` like every other outgoing frame.

### Breaking changes

Runtime-compatible at the public-API level: `ws.send`, `Channel.send`,
`subscribe`, `authenticate`, etc. all keep the same signatures and
default wire output. Two edges to flag:

1. **Anything subscribed to the internal `ws:send` BroadcastChannel
   topic** (rare — internal plumbing) won't see traffic any more. Use
   `ws:dispatch` if you really need to observe outgoing frames.
2. **Outgoing middleware that relied on running per-originating-tab**
   now runs on the leader. See "Changed" above.

## [0.13.3]

### Fixed

- **Subscriptions now survive leader change.** Previously, when the
  leader tab closed and a follower was promoted, the new leader opened
  a fresh WebSocket but the server had no record of any subscriptions
  — every tab kept its handlers but no events arrived. Same silent
  failure on plain reconnect: only auth-required channels/topics were
  replayed; non-auth ones were lost.

  The new leader now broadcasts a short-window request over
  `BroadcastChannel`; every surviving tab replies with its
  `channels` and `topics`. The leader unions the responses with its
  own state and re-issues `channelJoin` / `topicSubscribe` frames over
  the new connection. Auth-login is still sent first so auth-gated
  joins succeed in FIFO order.

  Behavior change worth flagging: on every reconnect (not just leader
  change) the library now spends ~150ms gathering before the first
  outgoing frame, then re-sends `subscribe` frames the server may have
  already known about. If your server treats duplicate subscribes as
  errors, configure it to dedupe — most don't.

## [0.13.2]

### Changed

- **`auth()` callback failures pause reconnect.** If the configured
  `auth: () => string | Promise<string>` throws or resolves to an empty
  value, the socket goes to `'failed'` instead of either crashing
  unhandled (throw) or silently connecting without a token (empty).
  Same recovery path as `authFailureCloseCodes`: call
  `ws.authenticate(freshToken)` (auto-resumes) or `ws.reconnect()`.

  Behavior change: previously an empty token from `auth()` produced a
  URL without the auth query param, which most servers rejected — and
  the lib then looped reconnecting with the same empty token. The new
  behavior fails fast.

### Docs

- README "Browser Support" — `BroadcastChannel` is required with no
  fallback; iOS Safari < 15.4, SSR, jsdom, and webview caveats.
- `docs/features.md` Stream — explicit `AbortController` recipe for
  `ws.stream()` outside `withSocket`, with leak-vs-clean React example.
- `docs/configuration.md` Logger — table of what level the library
  emits at, so consumers can wire Sentry/alerting safely. The library
  never calls `error` itself.

## [0.13.1]

### Added

- **`authFailureCloseCodes` option** (default `[1008]`) — close codes
  that mean "auth failed, don't retry." On a close with a matching
  code the state goes straight to `'failed'` instead of looping with
  expired credentials. Add `4xxx` codes here if your server uses them.
  ```ts
  new SharedWebSocket(url, { authFailureCloseCodes: [1008, 4001] });
  ```
- **Auto-resume on `ws.authenticate(token)`** — if the leader's socket
  is in `'failed'` (e.g. auth-failure close above), `authenticate()`
  now triggers a reconnect with the fresh creds. Followers publish a
  conditional resume hint so healthy tabs aren't disrupted.

### Fixed

- **Channel/event delimiter ambiguity.** Channel handler keys were
  built as `${name}:${event}`, which collided when channel or event
  names contained `:` (e.g. `channel('chat').on('room:42:msg')` and
  `channel('chat:room:42').on('msg')` resolved to the same key).
  Storage now uses ASCII RECORD SEPARATOR (U+001E) — wire format keeps
  `:` for server compatibility. Incoming events are routed back to
  channel handlers via a refcounted channel-name registry with prefix
  matching, so behavior is preserved without the collision.

## [0.13.0]

### Added

- **`onReconnectFailed` lifecycle hook** — fires once auto-reconnect
  exhausts `reconnectMaxRetries`. Use it to surface a "Reconnect" UI
  affordance after the library gives up.
- **`ws.reconnect()` API** — manually resets the retry counter and
  forces a fresh connection. Safe to call from any tab; followers route
  the request to the leader through `BroadcastChannel`.
- **React `useSocketReconnect()`** and **Vue `useSocketReconnect()`**
  composables, returning `{ hasFailed, reconnect }`. Drop-in for a
  snackbar/banner that lets the user retry.
- **`extras` argument on `ws.send(event, data, extras?)`** — adds
  top-level fields to the wire envelope without going through middleware
  or custom serializers. Throws if `extras` collides with the reserved
  `eventField`/`dataField` keys, so silent overwrites surface as errors.
  ```ts
  ws.send('group.member_ready',
    { member_id, ready },
    { type: 'event', channel: 'public.group.xxx' },
  );
  // → { type, channel, event, data }
  ```
- **`raw` envelope on event handlers** — handlers now receive
  `(data, raw)` where `raw` is the full deserialized message. Lets
  consumers access top-level fields (`id`, `kind`, `channel`, `type`)
  for protocols where routing happens on a discriminator outside
  `dataField`. The same change flows through `useSocketEvent`,
  `useSocketStream`, and `useSocketCallback` callbacks in both adapters.
  ```ts
  ws.on('msg', (data, raw) => {
    raw.id;    // 4711
    raw.kind;  // 'order.ready_for_pickup'
  });
  ```

### Changed

- **`SocketState` union extended** — adds `'failed'` to distinguish
  "auto-reconnect gave up" from a clean `'closed'`. The library now
  emits `'failed'` (then `'closed'`) instead of going straight to
  `'closed'` when retries are exhausted.

### Deprecated

_Nothing._

### Removed

_Nothing._

### Fixed

_Nothing._

### Security

_Nothing._

### Breaking changes

These changes are runtime-compatible — existing code keeps working — but
two type-level changes can surface during a TypeScript upgrade:

1. **`SocketState` adds a new variant `'failed'`.** Exhaustive
   `switch (state)` blocks without a `default` will require either a new
   `case 'failed':` arm or a default branch.
2. **`EventHandler<T>` signature is now `(data: T, raw?: unknown) => void`.**
   The second argument is optional, so existing `(data) => {...}` handlers
   still type-check and run unchanged. Custom `EventHandler` aliases that
   redeclared the type with only one parameter may need updating.

No public method or option has been removed or renamed.
