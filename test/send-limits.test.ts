import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { SharedWebSocket } from '../src/SharedWebSocket';
import { SendLimitError } from '../src/utils/sendLimits';
import { MockWebSocket } from './mocks/websocket';

async function makeLeader(sendLimits: ConstructorParameters<typeof SharedWebSocket>[1] extends infer O ? NonNullable<O> extends { sendLimits?: infer L } ? L : never : never) {
  const ws = new SharedWebSocket('wss://x', { electionTimeout: 50, sendLimits });
  const cp = ws.connect();
  await vi.advanceTimersByTimeAsync(80);
  await cp;
  const sock = MockWebSocket.last();
  sock.open();
  return { ws, sock };
}

describe('sendLimits', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('rejects an oversized payload and sends nothing', async () => {
    const { ws, sock } = await makeLeader({ maxMessageSize: 10 });
    const before = sock.sent.length;
    expect(() => ws.send('x', 'a'.repeat(11))).toThrow(SendLimitError);
    expect(() => ws.send('x', { big: 'a'.repeat(20) })).toThrowError(/limit is 10/);
    expect(sock.sent.length).toBe(before);
    ws.send('x', 'ok');
    expect(sock.sent.length).toBe(before + 1);
    ws.disconnect();
  });

  it('measures binary payloads by byteLength', async () => {
    const { ws } = await makeLeader({ maxMessageSize: 4 });
    expect(() => ws.send('x', new Uint8Array(5))).toThrow(SendLimitError);
    ws.disconnect();
  });

  it('enforces a sliding-window rate and recovers afterwards', async () => {
    const { ws, sock } = await makeLeader({ maxRate: { count: 2, per: 1000 } });
    const before = sock.sent.length;
    ws.send('x', 1);
    ws.send('x', 2);
    try {
      ws.send('x', 3);
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(SendLimitError);
      expect((e as SendLimitError).reason).toBe('rate');
    }
    expect(sock.sent.length).toBe(before + 2);
    await vi.advanceTimersByTimeAsync(1001);
    ws.send('x', 4);
    expect(sock.sent.length).toBe(before + 3);
    ws.disconnect();
  });

  it('a rejected send does not consume rate budget', async () => {
    const { ws } = await makeLeader({ maxMessageSize: 3, maxRate: { count: 1, per: 1000 } });
    expect(() => ws.send('x', 'toolong')).toThrow(/limit is 3/);
    ws.send('x', 'ok');
    ws.disconnect();
  });

  it('is a no-op when sendLimits is not configured', async () => {
    const ws = new SharedWebSocket('wss://x', { electionTimeout: 50 });
    const cp = ws.connect();
    await vi.advanceTimersByTimeAsync(80);
    await cp;
    MockWebSocket.last().open();
    expect(() => ws.send('x', 'a'.repeat(100000))).not.toThrow();
    ws.disconnect();
  });
});
