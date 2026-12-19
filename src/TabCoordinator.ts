import { callAll } from './utils/safe';
import './utils/disposable';
import { MessageBus } from './MessageBus';
import { generateId } from './utils/id';
import { COORD, COORD_DEFAULTS, coordPongReply } from './constants';
import type { Unsubscribe } from './types';

/** The slice of `navigator.locks` the coordinator needs (injectable for tests). */
export interface LockManagerLike {
  request(
    name: string,
    options: { signal?: AbortSignal; ifAvailable?: boolean },
    callback: (lock: unknown) => Promise<unknown> | unknown,
  ): Promise<unknown>;
}

interface CoordinatorOptions {
  /**
   * Web Locks manager. When set, the leader holds an exclusive lock for its
   * tenure and followers queue on it: the browser releases the lock the instant
   * the leader tab closes or crashes, so a follower starts an election at once
   * instead of waiting out `leaderTimeout`. The BroadcastChannel election still
   * decides the winner, so this can only speed failover up, never split the brain.
   */
  locks?: LockManagerLike | null;
  /** Lock name (default `'shared-ws:leader'`). */
  lockName?: string;
  electionTimeout?: number;   // ms to wait for rejection (default 200)
  heartbeatInterval?: number; // ms between heartbeats (default 2000)
  leaderTimeout?: number;     // ms without heartbeat to trigger election (default 5000)
  leaderPingTimeout?: number; // ms to wait for a leader pong on active-tab verify (default 1500)
}

export class TabCoordinator implements Disposable {
  private _isLeader = false;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private leaderCheckTimer: ReturnType<typeof setInterval> | null = null;
  private lastHeartbeat = 0;
  private disposed = false;
  private lockAbort: AbortController | null = null;
  private releaseLock: (() => void) | null = null;
  private lockRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly locks: LockManagerLike | null;
  private readonly lockName: string;

  private onBecomeLeaderFns = new Set<() => void>();
  private onLoseLeadershipFns = new Set<() => void>();
  private onLeaderUnhealthyFns = new Set<() => void>();
  private cleanups: Unsubscribe[] = [];

  /**
   * Optional predicate supplied by the owner that reports whether THIS tab's
   * leader socket is actually alive. A backgrounded leader whose socket has
   * silently died still has `_isLeader === true`, so without this check an
   * election would keep deferring to a zombie. When set, a leader only
   * answers health pings (and passes self-verification) while it returns true.
   */
  private healthCheck: (() => boolean) | null = null;
  /** Re-entrancy guard so rapid visibility toggles don't stack verifications. */
  private verifying = false;
  /**
   * Set while an election is in flight. Lets a concurrent election from a
   * tab with a lower tabId pre-empt this one (deterministic tie-break) so two
   * tabs electing at the same instant can't both become leader (split-brain).
   * Calling it makes this tab yield and become a follower.
   */
  private electionAbort: (() => void) | null = null;

  private readonly electionTimeout: number;
  private readonly heartbeatInterval: number;
  private readonly leaderTimeout: number;
  private readonly leaderPingTimeout: number;

  constructor(
    private readonly bus: MessageBus,
    private readonly tabId: string,
    options: CoordinatorOptions = {},
  ) {
    this.locks = options.locks ?? null;
    this.lockName = options.lockName ?? 'shared-ws:leader';
    this.electionTimeout = options.electionTimeout ?? COORD_DEFAULTS.ELECTION_TIMEOUT;
    this.heartbeatInterval = options.heartbeatInterval ?? COORD_DEFAULTS.HEARTBEAT_INTERVAL;
    this.leaderTimeout = options.leaderTimeout ?? COORD_DEFAULTS.LEADER_TIMEOUT;
    this.leaderPingTimeout = options.leaderPingTimeout ?? COORD_DEFAULTS.LEADER_PING_TIMEOUT;

    // Listen for election requests. If we're already leader, reject so the
    // candidate backs off. If we're mid-election ourselves, the candidate
    // with the smaller tabId wins and we yield — a deterministic tie-break
    // that prevents two simultaneous electors from both becoming leader.
    this.cleanups.push(
      this.bus.subscribe<{ tabId: string }>(COORD.ELECTION, (msg) => {
        if (this._isLeader) {
          this.bus.publish(COORD.REJECT, { tabId: this.tabId });
        } else if (this.electionAbort && msg.tabId < this.tabId) {
          this.electionAbort();
        }
      }),
    );

    // Listen for heartbeats
    this.cleanups.push(
      this.bus.subscribe<{ tabId: string }>(COORD.HEARTBEAT, () => {
        this.lastHeartbeat = Date.now();
      }),
    );

    // Listen for abdication
    this.cleanups.push(
      this.bus.subscribe(COORD.ABDICATE, () => {
        if (!this._isLeader && !this.disposed) {
          this.elect();
        }
      }),
    );

    // Answer health pings — but ONLY while we are a leader whose socket is
    // actually alive. A zombie leader (timer-throttled tab, dead socket)
    // stays silent so the asking tab knows to take over.
    this.cleanups.push(
      this.bus.subscribe<{ replyId: string }>(COORD.PING, (req) => {
        if (this._isLeader && !this.disposed && (this.healthCheck?.() ?? true)) {
          this.bus.publish(coordPongReply(req.replyId), { tabId: this.tabId });
        }
      }),
    );

    // Forced step-down — another tab found us unresponsive and is taking
    // over. Demote silently: the demanding tab runs the election itself, so
    // we must NOT publish `coord:abdicate` (that would make every follower
    // elect at once and risk split-brain).
    this.cleanups.push(
      this.bus.subscribe(COORD.STEP_DOWN, () => {
        if (this._isLeader && !this.disposed) {
          this._isLeader = false;
          this.stopHeartbeat();
          this.releaseLock?.();
          callAll(this.onLoseLeadershipFns);
          // We're a follower now: watch the new leader. Without this the
          // demoted tab never notices if that leader later dies, and the
          // connection stays dead until a visibility change.
          this.startLeaderCheck();
        }
      }),
    );
  }

  get isLeader(): boolean {
    return this._isLeader;
  }

  async elect(): Promise<void> {
    if (this.disposed) return;

    return new Promise<void>((resolve) => {
      let settled = false;

      // `won` true → become leader; false → yield and monitor as follower.
      const finish = (won: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        unsub();
        this.electionAbort = null;
        if (this.disposed) {
          resolve();
          return;
        }
        if (won) this.becomeLeader();
        else this.startLeaderCheck();
        resolve();
      };

      // A live leader rejected us, OR a lower-tabId concurrent candidate
      // pre-empted us — either way we step back and become a follower.
      const unsub = this.bus.subscribe(COORD.REJECT, () => finish(false));
      this.electionAbort = () => finish(false);

      this.bus.publish(COORD.ELECTION, { tabId: this.tabId });

      const timer = setTimeout(() => finish(true), this.electionTimeout);
    });
  }

  abdicate(): void {
    if (!this._isLeader) return;
    this._isLeader = false;
    this.stopHeartbeat();
    this.releaseLock?.();
    this.bus.publish(COORD.ABDICATE, { tabId: this.tabId });
    callAll(this.onLoseLeadershipFns);
  }

  onBecomeLeader(fn: () => void): Unsubscribe {
    this.onBecomeLeaderFns.add(fn);
    return () => this.onBecomeLeaderFns.delete(fn);
  }

  onLoseLeadership(fn: () => void): Unsubscribe {
    this.onLoseLeadershipFns.add(fn);
    return () => this.onLoseLeadershipFns.delete(fn);
  }

  /**
   * Fired when a self-verification finds THIS tab is leader but its socket
   * is unhealthy (per `setHealthCheck`). The owner should reconnect.
   */
  onLeaderUnhealthy(fn: () => void): Unsubscribe {
    this.onLeaderUnhealthyFns.add(fn);
    return () => this.onLeaderUnhealthyFns.delete(fn);
  }

  /** Supply a predicate reporting whether this tab's leader socket is alive. */
  setHealthCheck(fn: () => boolean): void {
    this.healthCheck = fn;
  }

  /**
   * Verify the active leader is alive and re-elect if it isn't. Call this
   * when a tab becomes visible again after being idle: browser timer
   * throttling can leave a backgrounded leader with a dead socket while its
   * last heartbeat still looks recent enough that no follower would elect.
   *
   * - Leader tab → checks its own socket health; if unhealthy, fires
   *   `onLeaderUnhealthy` so the owner can reconnect.
   * - Follower tab → pings the leader and waits up to `leaderPingTimeout`.
   *   If no healthy leader answers, forces a step-down and runs a fresh
   *   election so this (active) tab can take over the connection.
   */
  async verifyLeader(): Promise<void> {
    if (this.disposed || this.verifying) return;
    this.verifying = true;
    try {
      if (this._isLeader) {
        if (this.healthCheck && !this.healthCheck()) {
          callAll(this.onLeaderUnhealthyFns);
        }
        return;
      }
      await this.takeOverIfLeaderDead();
    } finally {
      this.verifying = false;
    }
  }

  /**
   * Follower-only: ping the current leader and take over the connection if no
   * healthy leader answers. Shared by `verifyLeader()` (active-tab path) and
   * the heartbeat-staleness check (covers the case where THIS tab stays active
   * the whole time while a backgrounded leader's socket silently dies — there
   * is no visibility change to trigger `verifyLeader`, but the leader-check
   * timer keeps running and routes here).
   */
  private async takeOverIfLeaderDead(): Promise<void> {
    if (this.disposed || this._isLeader) return;

    const alive = await this.pingLeader();
    if (this.disposed || this._isLeader) return;
    if (alive) {
      // Leader is healthy (its heartbeat may just have been throttled) —
      // treat the pong as a fresh heartbeat so we don't immediately retry.
      this.lastHeartbeat = Date.now();
      return;
    }

    // No healthy leader answered — demand step-down, then take over. The
    // step-down message is delivered before our election frame on the same
    // ordered channel, so the old leader won't reject the election.
    this.bus.publish(COORD.STEP_DOWN, { tabId: this.tabId });
    this.stopLeaderCheck();
    await this.elect();
  }

  /** Ping the current leader; resolve true if a healthy leader ponged in time. */
  private pingLeader(): Promise<boolean> {
    const replyId = generateId();
    return new Promise<boolean>((resolve) => {
      let answered = false;
      const unsub = this.bus.subscribe(coordPongReply(replyId), () => {
        if (answered) return;
        answered = true;
        unsub();
        resolve(true);
      });
      this.bus.publish(COORD.PING, { replyId });
      setTimeout(() => {
        unsub();
        if (!answered) resolve(false);
      }, this.leaderPingTimeout);
    });
  }

  private becomeLeader(): void {
    this._isLeader = true;
    this.stopLeaderCheck();
    this.holdLock();
    this.startHeartbeat();
    callAll(this.onBecomeLeaderFns);
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    this.heartbeatTimer = setInterval(() => {
      this.bus.publish(COORD.HEARTBEAT, { tabId: this.tabId });
    }, this.heartbeatInterval);
    // Send immediately
    this.bus.publish(COORD.HEARTBEAT, { tabId: this.tabId });
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private startLeaderCheck(): void {
    this.stopLeaderCheck();
    this.lastHeartbeat = Date.now();
    this.watchLock();
    this.leaderCheckTimer = setInterval(() => {
      if (this.disposed || this.verifying) return;
      if (Date.now() - this.lastHeartbeat > this.leaderTimeout) {
        // Heartbeat lapsed. Don't blindly elect — a zombie leader (alive tab,
        // dead socket) would still reject the election and keep the connection
        // stuck. Ping for real health first; take over only if nobody healthy
        // answers. `verifying` guards against overlapping pings each tick.
        this.verifying = true;
        void this.takeOverIfLeaderDead().finally(() => {
          this.verifying = false;
        });
      }
    }, COORD_DEFAULTS.LEADER_CHECK_INTERVAL);
  }

  /** Leader: take the leader lock for the length of the tenure (best effort). */
  private holdLock(): void {
    if (!this.locks || this.releaseLock) return;
    this.cancelWatch();
    void this.locks
      .request(this.lockName, { ifAvailable: true }, (lock) => (lock ? this.hold() : undefined))
      .catch(() => {});
  }

  /** Resolves when this tab stops leading; keeps the lock held until then. */
  private hold(): Promise<void> {
    return new Promise<void>((resolve) => {
      this.releaseLock = () => {
        this.releaseLock = null;
        resolve();
      };
    });
  }

  /**
   * Follower: queue for the leader lock. It is granted the moment the current
   * holder's tab goes away; we then run a (still arbitrated) election.
   */
  private watchLock(): void {
    if (!this.locks || this.disposed || this._isLeader || this.lockAbort) return;
    const ac = new AbortController();
    this.lockAbort = ac;
    void this.locks
      .request(this.lockName, { signal: ac.signal }, async () => {
        // Keep `lockAbort` set until we finish: elect() ends in startLeaderCheck(),
        // which would otherwise re-queue and spin while the lock is free.
        if (this.disposed || this._isLeader || this.electionAbort) return;
        await this.elect();
        if (this._isLeader) await this.hold();
      })
      .catch(() => {})
      .then(() => {
        if (this.lockAbort === ac) this.lockAbort = null;
        if (this.disposed || this._isLeader) return;
        // Lost the election to a live leader that holds no lock (older tab or
        // lock unavailable): back off instead of spinning.
        this.lockRetryTimer = setTimeout(() => {
          this.lockRetryTimer = null;
          this.watchLock();
        }, this.leaderTimeout);
      });
  }

  private cancelWatch(): void {
    this.lockAbort?.abort();
    this.lockAbort = null;
    if (this.lockRetryTimer) {
      clearTimeout(this.lockRetryTimer);
      this.lockRetryTimer = null;
    }
  }

  private stopLeaderCheck(): void {
    if (this.leaderCheckTimer) {
      clearInterval(this.leaderCheckTimer);
      this.leaderCheckTimer = null;
    }
  }

  [Symbol.dispose](): void {
    this.disposed = true;
    this.electionAbort = null;
    if (this._isLeader) {
      this.abdicate();
    }
    this.stopHeartbeat();
    this.stopLeaderCheck();
    this.cancelWatch();
    this.releaseLock?.();
    for (const unsub of this.cleanups) unsub();
    this.cleanups = [];
    this.onBecomeLeaderFns.clear();
    this.onLoseLeadershipFns.clear();
    this.onLeaderUnhealthyFns.clear();
  }
}
