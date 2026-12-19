import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { SharedWebSocket } from '../src/SharedWebSocket';
import { SendLimitError } from '../src/utils/sendLimits';
import { socketSync, socketStatus } from '../src/adapters/svelte';
import { MockWebSocket } from './mocks/websocket';

const frames = (s: MockWebSocket) => s.sent.map((x) => JSON.parse(x as string));

async function makeLeader(opts: Record<string, unknown> = {}) {
  const ws = new SharedWebSocket('wss://x', { electionTimeout: 50, ...opts });
  const cp = ws.connect();
  await vi.advanceTimersByTimeAsync(80);
  await cp;
  const sock = MockWebSocket.last();
  sock.open();
  await vi.advanceTimersByTimeAsync(10);
  return { ws, sock };
}

describe('review fixes', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('channel().send() honours sendLimits and idempotencyField', async () => {
    const { ws, sock } = await makeLeader({ sendLimits: { maxMessageSize: 10 }, idempotencyField: 'messageId' });
    const chat = ws.channel('chat');
    expect(() => chat.send('msg', 'a'.repeat(50))).toThrow(SendLimitError);
    chat.send('msg', 'ok');
    const f = frames(sock).find((x) => String(x.event).includes('msg'));
    expect(f.messageId).toBeTruthy();
    ws.disconnect();
  });

  it('validator returning a truthy non-boolean accepts the frame; thenable rejects', async () => {
    const { ws, sock } = await makeLeader();
    const got: unknown[] = [];
    ws.on('tick', (d) => got.push(d));
    (ws as any).validate('tick', (d: any) => d && d.price);
    sock.emit({ event: 'tick', data: { price: 101.5 } });
    await vi.advanceTimersByTimeAsync(10);
    expect(got).toHaveLength(1);
    (ws as any).validate('tock', () => Promise.resolve(true));
    ws.on('tock', (d) => got.push(d));
    sock.emit({ event: 'tock', data: 1 });
    await vi.advanceTimersByTimeAsync(10);
    expect(got).toHaveLength(1);
    ws.disconnect();
  });

  it("first-message transport: login frame is sent once per connect", async () => {
    const { ws, sock } = await makeLeader({
      authTransport: 'first-message',
      auth: () => 'tok',
    });
    await ws.authenticate('tok');
    sock.serverClose(1006);
    await vi.advanceTimersByTimeAsync(3000);
    const s2 = MockWebSocket.last();
    s2.open();
    await vi.advanceTimersByTimeAsync(50);
    const logins = frames(s2).filter((f) => JSON.stringify(f).includes('tok'));
    expect(logins).toHaveLength(1);
    ws.disconnect();
  });

  it('svelte socketSync falls back to the initial value after unsync()', async () => {
    const { ws } = await makeLeader();
    const store = socketSync<number>(ws, 'count', 0);
    const seen: number[] = [];
    const un = store.subscribe((v) => seen.push(v));
    store.set(5);
    ws.unsync('count');
    expect(seen.at(-1)).toBe(0);
    expect(seen).not.toContain(undefined);
    un();
    ws.disconnect();
  });

  it('svelte socketStatus refreshes on a timer (no event for connecting)', async () => {
    const { ws } = await makeLeader();
    const spy = vi.spyOn(ws, 'connectionState', 'get');
    spy.mockReturnValue('connected');
    const store = socketStatus(ws);
    const seen: string[] = [];
    const un = store.subscribe((v) => seen.push(v.state));
    spy.mockReturnValue('connecting'); // changes without any lifecycle event
    await vi.advanceTimersByTimeAsync(1100);
    expect(seen.at(-1)).toBe('connecting');
    un();
    ws.disconnect();
  });
});
