import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { SharedWebSocket } from '../src/SharedWebSocket';
import { MockWebSocket } from './mocks/websocket';

type Tick = { price: number };
type Events = { tick: Tick; other: unknown };

async function makeLeader(onInvalid?: (e: string, d: unknown) => void) {
  const ws = new SharedWebSocket<Events>('wss://x', { electionTimeout: 50, onInvalid });
  const cp = ws.connect();
  await vi.advanceTimersByTimeAsync(80);
  await cp;
  const sock = MockWebSocket.last();
  sock.open();
  return { ws, sock };
}

const isTick = (d: unknown): d is Tick => typeof (d as Tick)?.price === 'number';

describe('validate() incoming events', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('delivers valid payloads and drops invalid ones, notifying onInvalid', async () => {
    const invalid: Array<[string, unknown]> = [];
    const { ws, sock } = await makeLeader((e, d) => invalid.push([e, d]));
    ws.validate('tick', isTick);
    const seen: Tick[] = [];
    ws.on('tick', (t) => seen.push(t));

    sock.emit(JSON.stringify({ event: 'tick', data: { price: 1 } }));
    sock.emit(JSON.stringify({ event: 'tick', data: { price: 'x' } }));
    await vi.advanceTimersByTimeAsync(5);

    expect(seen).toEqual([{ price: 1 }]);
    expect(invalid).toEqual([['tick', { price: 'x' }]]);
    ws.disconnect();
  });

  it('treats a throwing validator as invalid and survives a throwing onInvalid', async () => {
    const { ws, sock } = await makeLeader(() => {
      throw new Error('boom');
    });
    ws.validate('other', () => {
      throw new Error('bad');
    });
    const seen: unknown[] = [];
    ws.on('other', (d) => seen.push(d));
    sock.emit(JSON.stringify({ event: 'other', data: 1 }));
    await vi.advanceTimersByTimeAsync(5);
    expect(seen).toEqual([]);
    ws.disconnect();
  });

  it('does not affect events without a validator', async () => {
    const { ws, sock } = await makeLeader();
    ws.validate('tick', isTick);
    const seen: unknown[] = [];
    ws.on('other', (d) => seen.push(d));
    sock.emit(JSON.stringify({ event: 'other', data: 'ok' }));
    await vi.advanceTimersByTimeAsync(5);
    expect(seen).toEqual(['ok']);
    ws.disconnect();
  });
});
