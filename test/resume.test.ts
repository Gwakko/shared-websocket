import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { SharedWebSocket } from '../src/SharedWebSocket';
import { MockWebSocket } from './mocks/websocket';

const frames = (s: MockWebSocket) => s.sent.map((x) => JSON.parse(x as string));

async function makeLeader(opts: Record<string, unknown>) {
  const ws = new SharedWebSocket('wss://x', { electionTimeout: 50, ...opts });
  const cp = ws.connect();
  await vi.advanceTimersByTimeAsync(80);
  await cp;
  const sock = MockWebSocket.last();
  sock.open();
  await vi.advanceTimersByTimeAsync(5);
  return { ws, sock };
}

async function reconnect(first: MockWebSocket) {
  first.serverClose(1006);
  await vi.advanceTimersByTimeAsync(5000);
  const next = MockWebSocket.last();
  expect(next).not.toBe(first);
  next.open();
  await vi.advanceTimersByTimeAsync(400);
  return next;
}

describe('resume', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('sends the last seen event id after reconnect, after channel re-joins', async () => {
    const { ws, sock } = await makeLeader({ resume: true });
    ws.channel('room:1');
    await vi.advanceTimersByTimeAsync(5);
    sock.emit(JSON.stringify({ event: 'msg', id: 'e1', data: 1 }));
    sock.emit(JSON.stringify({ event: 'msg', id: 'e2', data: 2 }));
    await vi.advanceTimersByTimeAsync(5);
    expect(ws.lastEventId).toBe('e2');
    await vi.advanceTimersByTimeAsync(400); // let the first connection's join window close
    expect(frames(sock).some((f) => f.event === 'resume')).toBe(false); // no resume on the first connect

    const second = await reconnect(sock);
    const evs = frames(second).map((f) => f.event);
    const resumes = frames(second).filter((f) => f.event === 'resume');
    expect(resumes).toHaveLength(1); // exactly once per connection
    expect(resumes[0].data).toEqual({ lastEventId: 'e2' });
    // channel join (replay) precedes the resume request
    expect(evs.indexOf('resume')).toBeGreaterThan(evs.findIndex((e) => e !== 'resume' && e !== 'auth-login'));
    ws.disconnect();
  });

  it('sends nothing before any event id was seen', async () => {
    const { ws, sock } = await makeLeader({ resume: true });
    const second = await reconnect(sock);
    expect(frames(second).some((f) => f.event === 'resume')).toBe(false);
    ws.disconnect();
  });

  it('honours custom idField and event name, and numeric ids', async () => {
    const { ws, sock } = await makeLeader({ resume: { idField: 'seq', event: 'catchup' } });
    sock.emit(JSON.stringify({ event: 'msg', seq: 41, data: 1 }));
    await vi.advanceTimersByTimeAsync(5);
    const second = await reconnect(sock);
    expect(frames(second).find((f) => f.event === 'catchup').data).toEqual({ lastEventId: '41' });
    ws.disconnect();
  });

  it('does nothing when the option is off', async () => {
    const { ws, sock } = await makeLeader({});
    sock.emit(JSON.stringify({ event: 'msg', id: 'e1', data: 1 }));
    await vi.advanceTimersByTimeAsync(5);
    expect(ws.lastEventId).toBeNull();
    const second = await reconnect(sock);
    expect(frames(second).some((f) => f.event === 'resume')).toBe(false);
    ws.disconnect();
  });
});
