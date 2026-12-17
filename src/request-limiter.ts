export class SourceFailure extends Error {
  constructor(code: string) {
    super(code);
  }
}

export class SourceThrottle extends Error {
  readonly retryAfterSeconds: number;

  constructor(retryAfterSeconds: number) {
    super('upstream-throttled');
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

type PendingRequest = {
  start: () => void;
  fail: (reason: unknown) => void;
};

export class RequestLimiter {
  readonly #minimumIntervalMilliseconds: number;
  readonly #pending: PendingRequest[] = [];
  #running = false;
  #nextStart = 0;
  #pausedUntil = 0;
  #timer: NodeJS.Timeout | undefined;

  constructor(minimumIntervalMilliseconds: number) {
    this.#minimumIntervalMilliseconds = minimumIntervalMilliseconds;
  }

  async run<Result>(operation: () => Promise<Result>, signal: AbortSignal): Promise<Result> {
    await this.#acquire(signal);
    try {
      signal.throwIfAborted();
      return await operation();
    } finally {
      this.#running = false;
      this.#dispatch();
    }
  }

  pause(retryAfterSeconds: number): void {
    this.#pausedUntil = Math.max(this.#pausedUntil, performance.now() + retryAfterSeconds * 1000);
  }

  #acquire(signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    const remainingPause = this.#remainingPause();
    if (remainingPause > 0) throw new SourceThrottle(remainingPause);
    if (this.#pending.length >= 4) throw new SourceFailure('upstream-queue-full');

    return new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        const index = this.#pending.indexOf(request);
        if (index >= 0) this.#pending.splice(index, 1);
        request.fail(signal.reason);
        this.#dispatch();
      };
      const request: PendingRequest = {
        start: () => {
          signal.removeEventListener('abort', onAbort);
          resolve();
        },
        fail: (reason) => {
          signal.removeEventListener('abort', onAbort);
          reject(reason);
        },
      };
      this.#pending.push(request);
      signal.addEventListener('abort', onAbort, { once: true });
      this.#dispatch();
    });
  }

  #dispatch(): void {
    clearTimeout(this.#timer);
    if (this.#running || this.#pending.length === 0) return;

    const remainingPause = this.#remainingPause();
    if (remainingPause > 0) {
      for (const request of this.#pending.splice(0)) request.fail(new SourceThrottle(remainingPause));
      return;
    }

    const delay = Math.ceil(this.#nextStart - performance.now());
    if (delay > 0) {
      this.#timer = setTimeout(() => this.#dispatch(), delay);
      return;
    }

    const request = this.#pending.shift();
    if (!request) return;
    this.#running = true;
    this.#nextStart = performance.now() + this.#minimumIntervalMilliseconds;
    request.start();
  }

  #remainingPause(): number {
    return Math.max(0, Math.ceil((this.#pausedUntil - performance.now()) / 1000));
  }
}
