import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { SharedSocket } from '../src/SharedSocket';
import { MockWebSocket } from './mocks/websocket';

describe('SharedSocket connectTimeout', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    MockWebSocket.reset();
  });
  afterEach(() => vi.useRealTimers());

  it('closes an attempt that is still connecting after the timeout and reconnects', async () => {
    const s = new SharedSocket('wss://x', { connectTimeout: 500, reconnectMaxDelay: 1000 });
    await s.connect();
    const first = MockWebSocket.last();
    await vi.advanceTimersByTimeAsync(499);
    expect(first.readyState).toBe(MockWebSocket.CONNECTING);
    await vi.advanceTimersByTimeAsync(2);
    expect(first.readyState).toBe(MockWebSocket.CLOSED);
    expect(s.state).toBe('reconnecting');
    await vi.advanceTimersByTimeAsync(3000);
    expect(MockWebSocket.instances.length).toBeGreaterThan(1);
    s.disconnect();
  });

  it('does not touch an attempt that opened in time', async () => {
    const s = new SharedSocket('wss://x', { connectTimeout: 500 });
    await s.connect();
    const sock = MockWebSocket.last();
    sock.open();
    await vi.advanceTimersByTimeAsync(2000);
    expect(sock.readyState).toBe(MockWebSocket.OPEN);
    expect(s.state).toBe('connected');
    s.disconnect();
  });

  it('is off by default and cleaned up on disconnect', async () => {
    const s = new SharedSocket('wss://x');
    await s.connect();
    const sock = MockWebSocket.last();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sock.readyState).toBe(MockWebSocket.CONNECTING);
    s.disconnect();

    const t = new SharedSocket('wss://x', { connectTimeout: 500 });
    await t.connect();
    t.disconnect();
    await vi.advanceTimersByTimeAsync(2000);
    expect(vi.getTimerCount()).toBe(0);
  });
});
