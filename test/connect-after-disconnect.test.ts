import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { SharedWebSocket } from '../src/SharedWebSocket';
import { MockWebSocket } from './mocks/websocket';

describe('connect() after disconnect()', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('rejects with a clear error instead of silently doing nothing', async () => {
    const ws = new SharedWebSocket('wss://x', { electionTimeout: 50 });
    const p = ws.connect();
    await vi.advanceTimersByTimeAsync(80);
    await p;
    MockWebSocket.last().open();
    ws.disconnect();
    await expect(ws.connect()).rejects.toThrow(/create a new SharedWebSocket/);
  });

  it('a fresh instance connects normally afterwards', async () => {
    const a = new SharedWebSocket('wss://x', { electionTimeout: 50 });
    const pa = a.connect();
    await vi.advanceTimersByTimeAsync(80);
    await pa;
    a.disconnect();

    const b = new SharedWebSocket('wss://x', { electionTimeout: 50 });
    const pb = b.connect();
    await vi.advanceTimersByTimeAsync(80);
    await pb;
    expect(b.tabRole).toBe('leader');
    b.disconnect();
  });

  it('the first connect() on a new instance still works', async () => {
    const ws = new SharedWebSocket('wss://x', { electionTimeout: 50 });
    const p = ws.connect();
    await vi.advanceTimersByTimeAsync(80);
    await expect(p).resolves.toBeUndefined();
    ws.disconnect();
  });
});
