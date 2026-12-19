import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { SharedWebSocket } from '../src/SharedWebSocket';
import { eventStream, statusStream, syncStream, toObservable } from '../src/adapters/observable';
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

describe('observable adapter', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('eventStream supports function and observer subscribers and unsubscribe()', async () => {
    const { ws, sock } = await makeLeader();
    const obs = eventStream<number>(ws, 'tick');
    const fnSeen: unknown[] = [];
    const obsSeen: unknown[] = [];
    const s1 = obs.subscribe((v) => fnSeen.push(v));
    const s2 = obs.subscribe({ next: (v) => obsSeen.push(v) });

    sock.emit(JSON.stringify({ event: 'tick', data: 1 }));
    await vi.advanceTimersByTimeAsync(5);
    s1.unsubscribe();
    expect(s1.closed).toBe(true);
    sock.emit(JSON.stringify({ event: 'tick', data: 2 }));
    await vi.advanceTimersByTimeAsync(5);

    expect(fnSeen).toEqual([undefined, 1]);
    expect(obsSeen).toEqual([undefined, 1, 2]);
    s2.unsubscribe();
    s2.unsubscribe(); // idempotent
    ws.disconnect();
  });

  it('exposes the interop symbol returning itself (RxJS from())', () => {
    const obs = toObservable({ subscribe: (run: (v: number) => void) => (run(1), () => {}) });
    const key = ((Symbol as unknown as { observable?: symbol }).observable ?? '@@observable') as string;
    const fn = (obs as unknown as Record<string, () => unknown>)[key];
    expect(typeof fn).toBe('function');
    expect(fn.call(obs)).toBe(obs);
  });

  it('statusStream emits the current status on subscribe', async () => {
    const { ws } = await makeLeader();
    let status: { connected: boolean; tabRole: string } | undefined;
    const sub = statusStream(ws).subscribe((s) => (status = s));
    expect(status).toMatchObject({ connected: true, tabRole: 'leader' });
    sub.unsubscribe();
    ws.disconnect();
  });

  it('syncStream publishes with next()/set() and reflects the synced value', async () => {
    const { ws } = await makeLeader();
    const subj = syncStream<string>(ws, 'theme', 'light');
    const seen: string[] = [];
    const sub = subj.subscribe((v) => seen.push(v));
    subj.next('dark');
    subj.set('blue');
    expect(seen).toEqual(['light', 'dark', 'blue']);
    expect(ws.getSync('theme')).toBe('blue');
    sub.unsubscribe();
    ws.disconnect();
  });
});
