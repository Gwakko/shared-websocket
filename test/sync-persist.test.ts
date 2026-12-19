import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { SharedWebSocket } from '../src/SharedWebSocket';

function memStorage(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
  };
}

async function tab(opts: Record<string, unknown> = {}) {
  const ws = new SharedWebSocket('wss://x', { electionTimeout: 50, ...opts });
  const cp = ws.connect();
  await vi.advanceTimersByTimeAsync(80);
  await cp;
  return ws;
}

describe('unsync()', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('removes a key in every tab and notifies listeners with undefined', async () => {
    const a = await tab();
    const b = await tab();
    a.sync('theme', 'dark');
    await vi.advanceTimersByTimeAsync(10);
    expect(b.getSync('theme')).toBe('dark');

    const seenB: unknown[] = [];
    b.onSync('theme', (v) => seenB.push(v));
    a.unsync('theme');
    await vi.advanceTimersByTimeAsync(10);
    expect(a.getSync('theme')).toBeUndefined();
    expect(b.getSync('theme')).toBeUndefined();
    expect(seenB).toEqual([undefined]);

    const late = await tab();
    await vi.advanceTimersByTimeAsync(400);
    expect(late.getSync('theme')).toBeUndefined();
    [a, b, late].forEach((w) => w.disconnect());
  });
});

describe('syncPersist', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('restores values after every tab was closed', async () => {
    const storage = memStorage();
    const first = await tab({ syncPersist: { storage } });
    first.sync('cart', { items: 2 });
    await vi.advanceTimersByTimeAsync(10);
    first.disconnect();

    const second = await tab({ syncPersist: { storage } });
    expect(second.getSync('cart')).toEqual({ items: 2 });
    second.disconnect();
  });

  it('unsync() removes the persisted value too', async () => {
    const storage = memStorage();
    const first = await tab({ syncPersist: { storage } });
    first.sync('a', 1);
    first.sync('b', 2);
    await vi.advanceTimersByTimeAsync(10);
    first.unsync('a');
    await vi.advanceTimersByTimeAsync(10);
    first.disconnect();

    const second = await tab({ syncPersist: { storage } });
    expect(second.getSync('a')).toBeUndefined();
    expect(second.getSync('b')).toBe(2);
    second.disconnect();
  });

  it('only persists allow-listed keys', async () => {
    const storage = memStorage();
    const ws = await tab({ syncPersist: { storage, keys: ['theme'] } });
    ws.sync('theme', 'dark');
    ws.sync('secret', 'x');
    await vi.advanceTimersByTimeAsync(10);
    expect(JSON.parse(storage.data.get('shared-ws:sync')!)).toEqual({ theme: 'dark' });
    ws.disconnect();
  });

  it('survives corrupt or throwing storage', async () => {
    const corrupt = memStorage({ 'shared-ws:sync': '{not json' });
    const ws = await tab({ syncPersist: { storage: corrupt } });
    expect(() => ws.sync('a', 1)).not.toThrow();
    ws.disconnect();

    const broken = { getItem: () => { throw new Error('blocked'); }, setItem: () => { throw new Error('quota'); } };
    const ws2 = await tab({ syncPersist: { storage: broken } });
    expect(() => ws2.sync('a', 1)).not.toThrow();
    await vi.advanceTimersByTimeAsync(10);
    expect(ws2.getSync('a')).toBe(1);
    ws2.disconnect();
  });

  it('persists nothing when the option is off', async () => {
    const storage = memStorage();
    const ws = await tab();
    ws.sync('a', 1);
    await vi.advanceTimersByTimeAsync(10);
    expect(storage.data.size).toBe(0);
    ws.disconnect();
  });
});
