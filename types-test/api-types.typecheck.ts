// Compile-time checks only (run by `npm run typecheck`, never executed or published).
// A line marked @ts-expect-error FAILS the build if it ever stops being an error.
import { SharedWebSocket } from '../src/SharedWebSocket';

type Events = { tick: { price: number }; note: string };
type Requests = { 'user.get': { data: { id: number }; response: { name: string } } };
type ChatEvents = { message: { text: string }; typing: { userId: string } };

declare const ws: SharedWebSocket<Events, Requests>;

// ── request(): typed request/response pairs ────────────────────────────
async function requests() {
  const user = await ws.request('user.get', { id: 1 });
  const name: string = user.name;
  void name;
  // @ts-expect-error payload must match the declared request data
  void ws.request('user.get', { id: 'x' });
  // untyped fallback for names outside the map
  const other = await ws.request<number>('something.else', {});
  const n: number = other;
  void n;
}

// ── send()/on(): typed events ──────────────────────────────────────────
function events() {
  ws.send('tick', { price: 1 });
  // @ts-expect-error wrong payload for a declared event
  ws.send('tick', { price: 'x' });
  ws.on('tick', (t) => {
    const p: number = t.price;
    void p;
  });
  const latest = ws.latest('tick');
  const price: number | undefined = latest?.price;
  void price;
}

// ── validate(): the guard must match the event type ────────────────────
function validators() {
  ws.validate('tick', (d): d is { price: number } => typeof (d as { price?: unknown })?.price === 'number');
  // @ts-expect-error guard narrows to the wrong type
  ws.validate('tick', (d): d is string => typeof d === 'string');
}

// ── channel(): typed per-channel events ────────────────────────────────
function channels() {
  const chat = ws.channel<ChatEvents>('chat:1');
  chat.send('message', { text: 'hi' });
  // @ts-expect-error wrong payload for 'message'
  chat.send('message', { text: 1 });
  chat.on('typing', (t) => {
    const id: string = t.userId;
    void id;
  });
  // untyped channel still accepts any name (back-compat)
  const loose = ws.channel('anything');
  loose.send('whatever', { a: 1 });
  loose.on('whatever', () => {});
}

// ── back-compat: an untyped instance and undeclared names stay permissive ──
declare const open: SharedWebSocket;
async function loose() {
  open.send('anything', { a: 1 });
  open.validate('anything', (d) => d !== null);
  const r = await open.request<{ ok: boolean }>('anything', { q: 1 }, { timeout: 1000 });
  const ok: boolean = r.ok;
  void ok;
  ws.send('undeclared.event', { whatever: true }); // typed map, name not in it
  ws.validate('undeclared.event', () => true);
  open.channel('c').send('e', 1);
}

void [requests, events, validators, channels, loose];
