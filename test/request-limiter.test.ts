import { afterEach, expect, it, vi } from 'vitest';
import { RequestLimiter } from '../src/request-limiter.ts';

afterEach(() => vi.useRealTimers());

it('allows just one active call, spaces out starts, and skips aborted queued calls', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  const limiter = new RequestLimiter(1000);
  const first = Promise.withResolvers<string>();
  const startFirst = vi.fn(() => first.promise);
  const startSecond = vi.fn(async () => 'second');
  const startLast = vi.fn(async () => 'last');
  const abort = new AbortController();
  const signal = new AbortController().signal;
  const firstResult = limiter.run(startFirst, signal);
  const abortedResult = expect(limiter.run(startSecond, abort.signal)).rejects.toMatchObject({ name: 'AbortError' });
  const lastResult = limiter.run(startLast, signal);

  await vi.advanceTimersByTimeAsync(1200);
  expect(startFirst).toHaveBeenCalledOnce();
  expect(startLast).not.toHaveBeenCalled();
  abort.abort();
  await abortedResult;
  first.resolve('first');
  await expect(firstResult).resolves.toBe('first');

  const startAfterLast = vi.fn(async () => 'after');
  const afterLastResult = limiter.run(startAfterLast, signal);
  await expect(lastResult).resolves.toBe('last');
  await vi.advanceTimersByTimeAsync(999);
  expect(startAfterLast).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  await expect(afterLastResult).resolves.toBe('after');
  expect(startSecond).not.toHaveBeenCalled();
});
