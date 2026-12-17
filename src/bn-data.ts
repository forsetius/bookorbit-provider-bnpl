import { RequestLimiter, SourceFailure, SourceThrottle } from './request-limiter.ts';

const endpoint = 'https://data.bn.org.pl/api/institutions/bibs.json';
const maximumResponseBytes = 4 * 1024 * 1024;
export const minimumIntervalMilliseconds = 1000;

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readRetryAfter(value: string | null): number {
  if (!value) return 1;
  const seconds = /^\d+$/.test(value) ? Number(value) : Math.ceil((Date.parse(value) - Date.now()) / 1000);
  return Number.isSafeInteger(seconds) ? Math.max(1, seconds) : 1;
}

async function readJson(response: Response): Promise<unknown> {
  if (!response.body) throw new SourceFailure('upstream-empty-body');
  if (Number(response.headers.get('content-length')) > maximumResponseBytes) {
    await response.body.cancel();
    throw new SourceFailure('upstream-body-too-large');
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let bytes = 0;
  let body = '';
  try {
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
      bytes += chunk.value.byteLength;
      if (bytes > maximumResponseBytes) throw new SourceFailure('upstream-body-too-large');
      body += decoder.decode(chunk.value, { stream: true });
    }
    return JSON.parse(body + decoder.decode()) as unknown;
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

export type SourceSearch = (parameters: URLSearchParams, signal: AbortSignal) => Promise<readonly unknown[]>;

export function createBnDataSearch(
  version: string,
  fetchResponse: typeof fetch = fetch,
  intervalMilliseconds = minimumIntervalMilliseconds,
): SourceSearch {
  const limiter = new RequestLimiter(intervalMilliseconds);
  return (parameters, signal) => limiter.run(async () => {
    try {
      const url = new URL(endpoint);
      url.search = parameters.toString();
      const response = await fetchResponse(url, {
        headers: { Accept: 'application/json', 'User-Agent': `bookorbit-provider-bnpl/${version}` },
        redirect: 'error',
        signal,
      });
      if (!response.ok) {
        const retryAfter = response.headers.get('retry-after');
        await response.body?.cancel();
        if (response.status === 429) {
          const retryAfterSeconds = readRetryAfter(retryAfter);
          limiter.pause(retryAfterSeconds);
          throw new SourceThrottle(retryAfterSeconds);
        }
        throw new SourceFailure(response.status >= 500 ? 'upstream-unavailable' : 'upstream-http-error');
      }

      const page = await readJson(response);
      if (!isObject(page) || !Array.isArray(page.bibs)) throw new SourceFailure('upstream-invalid-envelope');
      return page.bibs;
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof SourceFailure || error instanceof SourceThrottle) throw error;
      throw new SourceFailure(error instanceof SyntaxError ? 'upstream-invalid-json' : 'upstream-transport-error');
    }
  }, signal);
}
