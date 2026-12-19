import type { SendLimits } from '../types';

/** Thrown by `send()` when a configured send limit is exceeded. Nothing was sent. */
export class SendLimitError extends Error {
  constructor(
    readonly reason: 'size' | 'rate',
    message: string,
  ) {
    super(message);
    this.name = 'SendLimitError';
  }
}

const encoder = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;

/** Approximate wire size of a payload in bytes (UTF-8 for text/JSON); `null` if unknown. */
export function payloadSize(data: unknown): number | null {
  if (data === undefined || data === null) return 0;
  if (typeof data === 'string') return encoder ? encoder.encode(data).length : data.length;
  if (data instanceof ArrayBuffer) return data.byteLength;
  if (ArrayBuffer.isView(data)) return data.byteLength;
  if (typeof Blob !== 'undefined' && data instanceof Blob) return data.size;
  try {
    const json = JSON.stringify(data);
    return json === undefined ? 0 : payloadSize(json);
  } catch {
    return null;
  }
}

/** Per-tab guard: max payload size and a sliding-window send rate. */
export class SendLimiter {
  private stamps: number[] = [];

  constructor(private readonly limits: SendLimits) {}

  /** Throws SendLimitError when `data` would break a limit; otherwise records the send. */
  check(event: string, data: unknown, now = Date.now()): void {
    const { maxMessageSize, maxRate } = this.limits;
    if (maxMessageSize !== undefined) {
      const size = payloadSize(data);
      if (size !== null && size > maxMessageSize) {
        throw new SendLimitError('size', `send("${event}"): payload is ${size} bytes, limit is ${maxMessageSize}`);
      }
    }
    if (maxRate) {
      const cutoff = now - maxRate.per;
      while (this.stamps.length && this.stamps[0] <= cutoff) this.stamps.shift();
      if (this.stamps.length >= maxRate.count) {
        throw new SendLimitError('rate', `send("${event}"): more than ${maxRate.count} sends per ${maxRate.per}ms`);
      }
      this.stamps.push(now);
    }
  }
}
