import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { SharedWebSocket } from '../src/SharedWebSocket';
import { socketEvent, socketStatus, socketSync } from '../src/adapters/svelte';
import { MockWebSocket } from './mocks/websocket';

async function makeLeader() {
  const ws = new SharedWebSocket('wss://x', { electionTimeout: 50 });
  const cp = ws.connect();
  await vi.advanceTimersByTimeAsync(80);
  await cp;
  const sock = MockWebSocket.last();
  sock.open();
  await vi.advanceTimersByTimeAsync(5);
  return { ws, sock };
}

describe('svelte adapter stores', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('socketEvent emits the initial value, then each event, and detaches on last unsubscribe', async () => {
    const { ws, sock } = await makeLeader();
    const off = vi.spyOn(ws, 'on');
    const store = socketEvent<number>(ws, 'tick', 0);
    const seen: unknown[] = [];
    const unsub = store.subscribe((v) => seen.push(v));
    expect(off).toHaveBeenCalledTimes(1);
    sock.emit(JSON.stringify({ event: 'tick', data: 5 }));
    await vi.advanceTimersByTimeAsync(5);
    expect(seen).toEqual([0, 5]);
    unsub();
    sock.emit(JSON.stringify({ event: 'tick', data: 6 }));
    await vi.advanceTimersByTimeAsync(5);
    expect(seen).toEqual([0, 5]);
    ws.disconnect();
  });

  it('socketStatus tracks connection and role without polling', async () => {
    const { ws, sock } = await makeLeader();
    const store = socketStatus(ws);
    const seen: boolean[] = [];
    const unsub = store.subscribe((s) => seen.push(s.connected));
    expect(seen.at(-1)).toBe(true);
    sock.serverClose(1006);
    await vi.advanceTimersByTimeAsync(5);
    expect(seen.at(-1)).toBe(false);
    unsub();
    ws.disconnect();
  });

  it('socketSync is writable and seeds from the synced value', async () => {
    const { ws } = await makeLeader();
    const store = socketSync<string>(ws, 'theme', 'light');
    const seen: string[] = [];
    const unsub = store.subscribe((v) => seen.push(v));
    store.set('dark');
    store.update((v) => v + '!');
    expect(seen).toEqual(['light', 'dark', 'dark!']);
    // a late subscriber starts from the current synced value
    let late = '';
    socketSync<string>(ws, 'theme', 'light').subscribe((v) => (late = v))();
    expect(late).toBe('dark!');
    unsub();
    ws.disconnect();
  });
});
