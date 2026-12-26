import { DurableEventQueue } from './queue';

export interface SchedulerClock {
  now(): Date;
  wait(delayMs: number, signal: AbortSignal): Promise<void>;
}

export class SystemSchedulerClock implements SchedulerClock {
  now(): Date {
    return new Date();
  }

  wait(delayMs: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      if (signal.aborted) {
        resolve();
        return;
      }
      const timer = setTimeout(finish, Math.max(0, delayMs));
      const onAbort = (): void => finish();

      function finish(): void {
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        resolve();
      }

      signal.addEventListener('abort', onAbort, { once: true });
    });
  }
}

interface ManualWaiter {
  dueAt: number;
  finish(): void;
}

export class ManualSchedulerClock implements SchedulerClock {
  private currentTime: number;
  private nextWaiterId = 0;
  private readonly waiters = new Map<number, ManualWaiter>();

  constructor(start: Date | string | number) {
    this.currentTime = new Date(start).getTime();
    if (!Number.isFinite(this.currentTime)) throw new Error('Manual clock start must be a valid date.');
  }

  now(): Date {
    return new Date(this.currentTime);
  }

  wait(delayMs: number, signal: AbortSignal): Promise<void> {
    if (signal.aborted || delayMs <= 0) return Promise.resolve();
    return new Promise((resolve) => {
      const waiterId = this.nextWaiterId++;
      const finish = (): void => {
        if (!this.waiters.delete(waiterId)) return;
        signal.removeEventListener('abort', finish);
        resolve();
      };
      this.waiters.set(waiterId, {
        dueAt: this.currentTime + delayMs,
        finish
      });
      signal.addEventListener('abort', finish, { once: true });
    });
  }

  advanceTo(target: Date | string | number): void {
    const targetTime = new Date(target).getTime();
    if (!Number.isFinite(targetTime) || targetTime < this.currentTime) {
      throw new Error('Manual clock can only advance to a valid, non-earlier time.');
    }
    this.currentTime = targetTime;
    for (const waiter of [...this.waiters.values()]) {
      if (waiter.dueAt <= this.currentTime) waiter.finish();
    }
  }

  advanceBy(delayMs: number): void {
    if (!Number.isFinite(delayMs) || delayMs < 0) {
      throw new Error('Manual clock advance must be a non-negative duration.');
    }
    this.advanceTo(this.currentTime + delayMs);
  }
}

export interface EventSchedulerStatus {
  state: 'stopped' | 'running' | 'stopping';
  active: boolean;
  lastProcessedAt: string | null;
  lastErrorAt: string | null;
  lastErrorName: string | null;
}

export interface EventSchedulerOptions {
  clock?: SchedulerClock;
  idlePollMs?: number;
  onError?: (error: unknown) => void;
}

export class EventScheduler {
  private readonly clock: SchedulerClock;
  private readonly idlePollMs: number;
  private readonly onError?: (error: unknown) => void;
  private state: EventSchedulerStatus['state'] = 'stopped';
  private active = false;
  private started = false;
  private wakeRequested = false;
  private wakeResolver: (() => void) | undefined;
  private loopPromise: Promise<void> | undefined;
  private unsubscribe: (() => void) | undefined;
  private lastProcessedAt: string | null = null;
  private lastErrorAt: string | null = null;
  private lastErrorName: string | null = null;

  constructor(
    private readonly events: DurableEventQueue,
    private readonly processDueEvent: (nowIso: string) => Promise<unknown>,
    options: EventSchedulerOptions = {}
  ) {
    this.clock = options.clock ?? new SystemSchedulerClock();
    this.idlePollMs = options.idlePollMs ?? 30_000;
    this.onError = options.onError;
    if (!Number.isInteger(this.idlePollMs) || this.idlePollMs < 1) {
      throw new Error('idlePollMs must be a positive integer.');
    }
  }

  now(): Date {
    return this.clock.now();
  }

  getStatus(): EventSchedulerStatus {
    return {
      state: this.state,
      active: this.active,
      lastProcessedAt: this.lastProcessedAt,
      lastErrorAt: this.lastErrorAt,
      lastErrorName: this.lastErrorName
    };
  }

  start(): void {
    if (this.started) throw new Error('Event scheduler cannot be started more than once.');
    this.started = true;
    this.state = 'running';
    this.unsubscribe = this.events.subscribe(() => this.wake());
    this.loopPromise = this.runLoop();
  }

  async stop(): Promise<void> {
    if (this.state === 'stopped') return;
    this.state = 'stopping';
    this.wake();
    await this.loopPromise;
  }

  private wake(): void {
    this.wakeRequested = true;
    this.wakeResolver?.();
  }

  private async waitForWakeOrTimeout(delayMs: number): Promise<void> {
    if (this.wakeRequested) {
      this.wakeRequested = false;
      return;
    }
    const controller = new AbortController();
    let resolveWake!: () => void;
    const wakePromise = new Promise<void>((resolve) => {
      resolveWake = resolve;
      this.wakeResolver = resolve;
    });
    try {
      await Promise.race([
        this.clock.wait(Math.min(delayMs, 2_147_483_647), controller.signal),
        wakePromise
      ]);
    } finally {
      controller.abort();
      if (this.wakeResolver === resolveWake) this.wakeResolver = undefined;
      this.wakeRequested = false;
    }
  }

  private async runLoop(): Promise<void> {
    try {
      while (this.state === 'running') {
        const now = this.clock.now();
        const nowIso = now.toISOString();
        const queueStatus = this.events.getOperationalStatus(nowIso);
        const next = queueStatus.nextScheduledEvent;
        const dueAt = next ? Date.parse(next.scheduledFor) : Number.POSITIVE_INFINITY;

        if (next && dueAt <= now.getTime()) {
          this.active = true;
          try {
            const beforeDueCount = queueStatus.due;
            await this.processDueEvent(nowIso);
            this.lastProcessedAt = this.clock.now().toISOString();
            const afterStatus = this.events.getOperationalStatus(this.clock.now().toISOString());
            if (afterStatus.due >= beforeDueCount && afterStatus.due > 0) {
              await this.waitForWakeOrTimeout(this.idlePollMs);
            }
          } catch (error) {
            this.lastErrorAt = this.clock.now().toISOString();
            this.lastErrorName = error instanceof Error ? error.name : 'UnknownError';
            this.onError?.(error);
          } finally {
            this.active = false;
          }
          continue;
        }

        const untilDue = next ? Math.max(0, dueAt - now.getTime()) : this.idlePollMs;
        await this.waitForWakeOrTimeout(untilDue);
      }
    } catch (error) {
      this.lastErrorAt = this.clock.now().toISOString();
      this.lastErrorName = error instanceof Error ? error.name : 'UnknownError';
      this.onError?.(error);
    } finally {
      this.active = false;
      this.state = 'stopped';
      this.unsubscribe?.();
      this.unsubscribe = undefined;
    }
  }
}
