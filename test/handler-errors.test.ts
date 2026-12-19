import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { SharedWebSocket } from '../src/SharedWebSocket';
import { SubscriptionManager } from '../src/SubscriptionManager';
import { MessageBus } from '../src/MessageBus';
import { TabSync } from '../src/TabSync';
import { MockWebSocket } from './mocks/websocket';

/** A throwing user handler must not break its siblings, and must still be reported. */
describe('handler isolation', () => {
  let reported: unknown[];
  beforeEach(() => {
    vi.useFakeTimers();
    reported = [];
    vi.stubGlobal('reportError', (e: unknown) => reported.push(e));
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('SubscriptionManager.emit runs the remaining handlers and reports the error', () => {
    const subs = new SubscriptionManager();
    const seen: unknown[] = [];
    subs.on('e', () => { throw new Error('boom'); });
    subs.on('e', (d) => seen.push(d));
    expect(() => subs.emit('e', 1)).not.toThrow();
    expect(seen).toEqual([1]);
    expect(reported).toHaveLength(1);
  });

  it('MessageBus.broadcast: a throwing subscriber does not stop others or the caller', () => {
    const bus = new MessageBus('t-handler-errors', 'tab-a');
    const seen: unknown[] = [];
    bus.subscribe('x', () => { throw new Error('boom'); });
    bus.subscribe('x', (d) => seen.push(d));
    expect(() => bus.broadcast('x', 7)).not.toThrow();
    expect(seen).toEqual([7]);
    bus[Symbol.dispose]();
  });

  it('MessageBus ignores a malformed response without data', () => {
    const bus = new MessageBus('t-handler-errors-2', 'tab-a');
    const handle = (bus as unknown as { handleMessage(m: unknown): void }).handleMessage.bind(bus);
    expect(() => handle({ id: '1', source: 'z', topic: 't', type: 'response', data: null, timestamp: 0 })).not.toThrow();
  });

  it('TabSync listeners are isolated too', () => {
    const sync = new TabSync('t-handler-errors-3');
    const seen: unknown[] = [];
    sync.on('k', () => { throw new Error('boom'); });
    sync.on('k', (v) => seen.push(v));
    expect(() => sync.set('k', 5)).not.toThrow();
    expect(seen).toEqual([5]);
    sync.dispose();
  });

  it('an app handler that throws on an incoming frame does not starve channel handlers', async () => {
    const ws = new SharedWebSocket('wss://x', { electionTimeout: 50 });
    const cp = ws.connect();
    await vi.advanceTimersByTimeAsync(80);
    await cp;
    const sock = MockWebSocket.last();
    sock.open();

    const got: unknown[] = [];
    ws.on('room:1:msg', () => { throw new Error('boom'); });
    ws.channel('room:1').on('msg', (d) => got.push(d));
    sock.emit(JSON.stringify({ event: 'room:1:msg', data: 'hi' }));
    await vi.advanceTimersByTimeAsync(5);

    expect(got).toEqual(['hi']);
    expect(reported).toHaveLength(1);
    ws.disconnect();
  });
});
