import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { SharedWebSocket } from '../src/SharedWebSocket';
import { MockWebSocket } from './mocks/websocket';

const frames = (s: MockWebSocket) => s.sent.map((x) => JSON.parse(x as string));

async function makeTab(opts: Record<string, unknown> = {}) {
  const ws = new SharedWebSocket('wss://x', { electionTimeout: 50, ...opts });
  const cp = ws.connect();
  await vi.advanceTimersByTimeAsync(80);
  await cp;
  return ws;
}

describe('idempotencyField', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('stamps each send with a unique id', async () => {
    const ws = await makeTab({ idempotencyField: 'messageId' });
    const sock = MockWebSocket.last();
    sock.open();
    ws.send('a', 1);
    ws.send('a', 1);
    const [f1, f2] = frames(sock).filter((f) => f.event === 'a');
    expect(f1.messageId).toBeTruthy();
    expect(f2.messageId).toBeTruthy();
    expect(f1.messageId).not.toBe(f2.messageId);
    ws.disconnect();
  });

  it('a caller-supplied value wins and other extras are kept', async () => {
    const ws = await makeTab({ idempotencyField: 'messageId' });
    const sock = MockWebSocket.last();
    sock.open();
    ws.send('a', 1, { messageId: 'mine', type: 'event' });
    const f = frames(sock).find((x) => x.event === 'a');
    expect(f.messageId).toBe('mine');
    expect(f.type).toBe('event');
    ws.disconnect();
  });

  it('does nothing when the option is unset', async () => {
    const ws = await makeTab();
    const sock = MockWebSocket.last();
    sock.open();
    ws.send('a', 1);
    expect(Object.keys(frames(sock).find((x) => x.event === 'a')).sort()).toEqual(['data', 'event']);
    ws.disconnect();
  });

  it('the id survives an outbox replay after a failed socket', async () => {
    const leader = await makeTab({ idempotencyField: 'messageId' });
    const first = MockWebSocket.last();
    first.open();
    const follower = await makeTab({ idempotencyField: 'messageId' });
    first.serverClose(1008);
    await vi.advanceTimersByTimeAsync(5);
    follower.send('order', { n: 1 });
    await vi.advanceTimersByTimeAsync(5);
    leader.reconnect();
    await vi.advanceTimersByTimeAsync(5);
    const second = MockWebSocket.last();
    second.open();
    await vi.advanceTimersByTimeAsync(400);
    const sent = frames(second).filter((f) => f.event === 'order');
    expect(sent).toHaveLength(1);
    expect(sent[0].messageId).toBeTruthy();
    leader.disconnect();
    follower.disconnect();
  });
});
