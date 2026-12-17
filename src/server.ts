import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { minimumIntervalMilliseconds } from './bn-data.ts';
import { normalizeIsbn } from './isbn.ts';
import type { MediaType } from './marc.ts';
import type { Provider, SearchParameters } from './provider.ts';
import { SourceFailure, SourceThrottle } from './request-limiter.ts';

const searchMediaTypes: readonly MediaType[] = ['book', 'audiobook', 'comic'];
const maximumResponseBytes = 2 * 1024 * 1024;
const maximumIdLength = 16;
const supportedFields = [
  'title', 'subtitle', 'authors', 'publisher', 'publishedYear', 'isbn',
  'language', 'pageCount', 'genres', 'seriesName', 'seriesIndex',
];

interface ServerOptions {
  provider: Provider;
  version: string;
  authToken?: string;
  requestTimeoutMilliseconds?: number;
  logFailure?: (operation: string, status: number, elapsedMilliseconds: number, reason: string) => void;
}

function parseSearchParameters(query: URLSearchParams): SearchParameters | undefined {
  const title = query.get('query')?.trim() ?? '';
  const author = query.get('author')?.trim() ?? '';
  const isbn = normalizeIsbn(query.get('isbn') ?? '');
  const mediaType = query.get('mediaType')?.trim();
  const knownMediaType = searchMediaTypes.find((type) => type === mediaType);
  const rawLimit = query.get('limit')?.trim();
  if ((!title && !isbn) || title.length > 512 || author.length > 256 ||
      (mediaType && !knownMediaType) || (rawLimit && !/^0*[1-9]\d*$/.test(rawLimit))) return undefined;

  return { title, author, isbn, mediaType: knownMediaType, limit: rawLimit ? Math.min(Number(rawLimit), 50) : 10 };
}

function send(response: ServerResponse, status: number, payload: unknown, headers: Record<string, string> = {}): void {
  if (response.destroyed) return;
  const body = JSON.stringify(payload);
  const length = Buffer.byteLength(body);
  if (length > maximumResponseBytes) throw new SourceFailure('response-too-large');
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': length,
    ...headers,
  });
  response.end(body);
}

function authorize(expectedHash: Buffer, authorization: string | undefined): boolean {
  if (!authorization) return false;
  const match = /^Bearer (\S+)$/iu.exec(authorization);
  return !!match?.[1] && timingSafeEqual(expectedHash, createHash('sha256').update(match[1]).digest());
}

export function createProviderServer(options: ServerOptions) {
  const { provider, version, authToken, requestTimeoutMilliseconds = 9000, logFailure } = options;
  const expectedHash = authToken ? createHash('sha256').update(authToken).digest() : undefined;
  const manifest = {
    name: 'Biblioteka Narodowa (BN Data)',
    key: 'bn-data',
    version,
    color: '#355B83',
    mediaTypes: searchMediaTypes,
    lookup: true,
    idMaxLength: maximumIdLength,
    searchParams: ['isbn', 'limit'],
    supportedFields,
    rateLimit: { maxConcurrency: 1, minIntervalMs: minimumIntervalMilliseconds },
    ...(expectedHash ? { authenticationRequired: true } : {}),
  };

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const started = performance.now();
    let operation = 'http';
    const disconnected = new AbortController();
    const timeout = AbortSignal.timeout(requestTimeoutMilliseconds);
    const signal = AbortSignal.any([disconnected.signal, timeout]);
    response.once('close', () => disconnected.abort());
    const log = (status: number, reason: string) => logFailure?.(operation, status, Math.round(performance.now() - started), reason);

    try {
      const url = new URL(request.url ?? '/', 'http://provider.invalid');
      if (request.method !== 'GET') return send(response, 405, { error: 'method-not-allowed' }, { Allow: 'GET' });
      if (url.pathname === '/healthz') return send(response, 200, { ok: true });
      if (expectedHash && !authorize(expectedHash, request.headers.authorization)) {
        return send(response, 401, { error: 'unauthorized' }, { 'WWW-Authenticate': 'Bearer' });
      }
      if (url.pathname === '/provider/info') return send(response, 200, manifest);
      if (url.pathname === '/search') {
        operation = 'search';
        const parameters = parseSearchParameters(url.searchParams);
        if (!parameters) return send(response, 400, { error: 'invalid-search-parameters' });
        const result = await provider.search(parameters, signal);
        if (result.partial) log(200, 'partial-result');
        return send(response, 200, result);
      }
      if (url.pathname.startsWith('/book/')) {
        operation = 'lookup';
        const id = decodeURIComponent(url.pathname.slice('/book/'.length));
        if (id.length > maximumIdLength || !/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(Number(id))) {
          return send(response, 404, { error: 'not-found' });
        }
        const book = await provider.lookup(id, signal);
        return book ? send(response, 200, book) : send(response, 404, { error: 'not-found' });
      }
      send(response, 404, { error: 'not-found' });
    } catch (error) {
      if (disconnected.signal.aborted) return;
      if (error instanceof URIError) return send(response, 400, { error: 'invalid-request' });
      if (error instanceof SourceThrottle) {
        log(429, 'upstream-throttled');
        return send(response, 429, { error: 'upstream-throttled' }, { 'Retry-After': String(error.retryAfterSeconds) });
      }
      const reason = timeout.aborted ? 'upstream-timeout' : error instanceof SourceFailure ? error.message : 'internal-error';
      const status = ['upstream-unavailable', 'upstream-queue-full', 'upstream-timeout'].includes(reason)
        ? 503 : error instanceof SourceFailure ? 502 : 500;
      log(status, reason);
      send(response, status, { error: reason });
    }
  }

  return createServer((request, response) => void handle(request, response));
}
