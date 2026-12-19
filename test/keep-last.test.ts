import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { SharedWebSocket } from '../src/SharedWebSocket';
import { MockWebSocket } from './mocks/websocket';

type Ev = { price: number; other: string };

async function makeLeader(opts: Record<string, unknown>) {
  const ws = new SharedWebSocket<Ev>('wss://x', { electionTimeout: 50, ...opts });
  const cp = ws.connect();
  await vi.advanceTimersByTimeAsync(80);
  await cp;
  const sock = MockWebSocket.last();
  sock.open();
  await vi.advanceTimersByTimeAsync(5);
  return { ws, sock };
}
const emit = async (s: MockWebSocket, event: string, data: unknown) => {
  s.emit(JSON.stringify({ event, data }));
  await vi.advanceTimersByTimeAsync(5);
};

describe('keepLast / latest / on({ replay })', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('latest() returns the most recent payload', async () => {
    const { ws, sock } = await makeLeader({ keepLast: true });
    expect(ws.latest('price')).toBeUndefined();
    await emit(sock, 'price', 1);
    await emit(sock, 'price', 2);
    expect(ws.latest('price')).toBe(2);
    ws.disconnect();
  });

  it('a late handler with replay gets the cached value immediately, then live ones', async () => {
    const { ws, sock } = await makeLeader({ keepLast: ['price'] });
    await emit(sock, 'price', 5);
    const seen: number[] = [];
    ws.on('price', (p) => seen.push(p), { replay: true });
    expect(seen).toEqual([5]);
    await emit(sock, 'price', 6);
    expect(seen).toEqual([5, 6]);
    ws.disconnect();
  });

  it('without replay the handler is not called for the cached value', async () => {
    const { ws, sock } = await makeLeader({ keepLast: true });
    await emit(sock, 'price', 5);
    const seen: number[] = [];
    ws.on('price', (p) => seen.push(p));
    expect(seen).toEqual([]);
    ws.disconnect();
  });

  it('an allow-list keeps only the named events', async () => {
    const { ws, sock } = await makeLeader({ keepLast: ['price'] });
    await emit(sock, 'price', 1);
    await emit(sock, 'other', 'x');
    expect(ws.latest('price')).toBe(1);
    expect(ws.latest('other')).toBeUndefined();
    ws.disconnect();
  });

  it('keeps nothing when the option is off, and a throwing replay handler is isolated', async () => {
    const off = await makeLeader({});
    await emit(off.sock, 'price', 1);
    expect(off.ws.latest('price')).toBeUndefined();
    off.ws.disconnect();

    const { ws, sock } = await makeLeader({ keepLast: true });
    await emit(sock, 'price', 1);
    expect(() =>
      ws.on('price', () => {
        throw new Error('boom');
      }, { replay: true }),
    ).not.toThrow();
    ws.disconnect();
  });
});
