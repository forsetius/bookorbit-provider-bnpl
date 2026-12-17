import { once } from 'node:events';
import type { Server } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createBnDataSearch } from '../src/bn-data.ts';
import { createProvider } from '../src/provider.ts';
import { createProviderServer } from '../src/server.ts';
import { fixture } from './fixtures.ts';

const servers: Server[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
  }
});

function bnPage(...records: unknown[]): Response {
  return Response.json({ nextPage: '', bibs: records });
}

type Upstream = (query: URLSearchParams, signal: AbortSignal) => Response | Promise<Response>;

async function httpFixture(handleUpstream: Upstream, options: { token?: string; timeout?: number } = {}) {
  const fetchUpstream = vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(String(input));
    const signal = init?.signal;
    if (!signal) throw new Error('Expected an abort signal');
    return handleUpstream(url.searchParams, signal);
  });
  const logFailure = vi.fn();
  const server = createProviderServer({
    provider: createProvider(createBnDataSearch('0.1.0', fetchUpstream, 0)),
    version: '0.1.0',
    ...(options.token ? { authToken: options.token } : {}),
    ...(options.timeout ? { requestTimeoutMilliseconds: options.timeout } : {}),
    logFailure,
  });
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected a TCP address');
  const request = (path: string, init?: RequestInit) => fetch(new URL(path, `http://127.0.0.1:${address.port}`), init);
  const search = (parameters: Record<string, string>) => request(`/search?${new URLSearchParams(parameters)}`);
  return { request, search, fetchUpstream, logFailure };
}

describe('BookOrbit metadata HTTP API', () => {
  it('announces supported capabilities and keeps its healthcheck independent of BN', async () => {
    const { request, fetchUpstream } = await httpFixture(() => bnPage());
    const info = await request('/provider/info');
    expect(info.headers.get('content-type')).toContain('application/json');
    expect(await info.json()).toMatchObject({
      key: 'bn-data', version: '0.1.0', lookup: true, searchParams: ['isbn', 'limit'],
      mediaTypes: ['book', 'audiobook', 'comic'],
      rateLimit: { maxConcurrency: 1, minIntervalMs: 1000 },
      supportedFields: expect.arrayContaining(['pageCount', 'language', 'seriesName']),
    });
    expect(await (await request('/healthz')).json()).toEqual({ ok: true });
    expect(fetchUpstream).not.toHaveBeenCalled();
  });

  it('uses a Bearer token only for the BookOrbit API when configured', async () => {
    const { request, fetchUpstream } = await httpFixture(() => bnPage(), { token: 'test-secret' });
    expect((await request('/healthz')).status).toBe(200);
    expect((await request('/provider/info')).status).toBe(401);
    expect((await request('/provider/info', { headers: { Authorization: 'Bearer wrong-value' } })).status).toBe(401);
    const headers = { Authorization: 'Bearer test-secret' };
    expect(await (await request('/provider/info', { headers })).json()).toMatchObject({ authenticationRequired: true });
    await request('/search?query=Lalka&mediaType=book', { headers });
    for (const [, init] of fetchUpstream.mock.calls) {
      expect(new Headers(init?.headers).get('authorization')).toBeNull();
    }
  });

  it('normalizes ISBN, filters the catalogue response and uses the same ID for lookup', async () => {
    const { search, request, fetchUpstream } = await httpFixture((query) => query.has('id')
      ? bnPage(fixture('print'))
      : bnPage(fixture('ebook'), fixture('print')));
    const response = await search({ query: 'Inny tytuł', isbn: ' 83-06-02432-x ', mediaType: 'book' });
    expect(await response.json()).toEqual({ matches: [expect.objectContaining({ providerId: '1004401', isbn10: '830602432X' })] });
    const firstCall = fetchUpstream.mock.calls[0];
    expect(firstCall?.[0]).toBeInstanceOf(URL);
    const upstreamUrl = new URL(String(firstCall?.[0]));
    expect(upstreamUrl.origin + upstreamUrl.pathname).toBe('https://data.bn.org.pl/api/institutions/bibs.json');
    expect(upstreamUrl.searchParams.get('isbnIssn')).toBe('9788306024326 | 830602432X');
    expect(upstreamUrl.searchParams.get('boolean')).toBe('true');
    expect(upstreamUrl.searchParams.has('title')).toBe(false);
    expect(fetchUpstream).toHaveBeenCalledTimes(1);
    expect(await (await request('/book/1004401')).json()).toMatchObject({ providerId: '1004401', title: 'Lalka' });
  });

  it('falls back after an ISBN miss, preserving the ISBN and ID of the actual edition', async () => {
    const { search } = await httpFixture((query) => {
      if (query.has('isbnIssn')) return bnPage(fixture('audiobook'));
      expect(query.get('title')).toBe('Lalka');
      expect(query.get('author')).toBe('Bolesław Prus');
      expect(query.get('kind')).toBe('audiobook');
      return bnPage(fixture('audiobook'));
    });
    const result = await search({ isbn: '837294007X', query: 'Lalka', author: 'Bolesław Prus', mediaType: 'audiobook' });
    const payload = await result.json() as { matches: Array<Record<string, unknown>> };
    expect(payload.matches).toEqual([expect.objectContaining({ providerId: '1917178', mediaType: 'audiobook' })]);
    expect(payload.matches[0]).not.toHaveProperty('isbn10');
    expect(payload.matches[0]).not.toHaveProperty('isbn13');
  });

  it('exposes a different edition’s own ISBN on a title fallback', async () => {
    const { search } = await httpFixture((query) => query.get('kind') === 'e-book' ? bnPage(fixture('ebook')) : bnPage());
    const result = await search({ isbn: '9788365646156', query: 'Lalka', mediaType: 'book' });
    expect(await result.json()).toEqual({ matches: [expect.objectContaining({ providerId: '5321208', isbn13: '9788377792094' })] });
  });

  it('ranks title matches, preserves distinct editions and removes duplicate record IDs', async () => {
    const { search, fetchUpstream } = await httpFixture((query) => query.get('kind') === 'książka'
      ? bnPage(fixture('volume'), fixture('print'), { id: 1, kind: 'artykuł', deleted: false })
      : bnPage(fixture('ebook'), fixture('print')));
    const response = await search({ query: 'Lalka', author: 'Prus', mediaType: 'book', limit: '2' });
    expect(await response.json()).toEqual({ matches: [
      expect.objectContaining({ providerId: '1004401' }),
      expect.objectContaining({ providerId: '5321208' }),
    ] });
    expect(fetchUpstream).toHaveBeenCalledTimes(2);
  });

  it('returns comic results also on the book route and sends Unicode queries and limits correctly', async () => {
    const { search, fetchUpstream } = await httpFixture((query) => {
      expect(query.get('title')).toBe('Żółć & Łódź');
      expect(query.get('author')).toBe('Goscinny, René');
      expect(query.get('limit')).toBe('50');
      return query.get('kind') === 'książka' ? bnPage(fixture('comic')) : bnPage();
    });
    const response = await search({ query: 'Żółć & Łódź', author: 'Goscinny, René', mediaType: 'book', limit: '9999' });
    expect(await response.json()).toEqual({ matches: [expect.objectContaining({ mediaType: 'comic' })] });
    expect(fetchUpstream).toHaveBeenCalledTimes(2);
  });

  it('caps the combined result set at 50 records', async () => {
    const print = fixture('print');
    const ebook = fixture('ebook');
    const { search } = await httpFixture((query) => query.get('kind') === 'książka'
      ? bnPage(...Array.from({ length: 30 }, (_unused, index) => ({ ...print, id: index + 1 })))
      : bnPage(...Array.from({ length: 30 }, (_unused, index) => ({ ...ebook, id: index + 31 }))));
    const response = await search({ query: 'Lalka', mediaType: 'book', limit: '100' });
    const result = await response.json() as { matches: Array<{ providerId: string }> };
    expect(result.matches).toHaveLength(50);
    expect(result.matches.at(-1)?.providerId).toBe('50');
  });

  it('distinguishes confirmed empty search, unknown ID and invalid requests', async () => {
    const { request, search, fetchUpstream } = await httpFixture(() => bnPage());
    expect((await request('/search')).status).toBe(400);
    expect((await search({ isbn: '978123' })).status).toBe(400);
    expect((await search({ query: 'Lalka', limit: '-1' })).status).toBe(400);
    expect((await request('/book/conformance-unknown-id')).status).toBe(404);
    expect((await request('/book/%xx')).status).toBe(400);
    expect((await request('/search', { method: 'POST' })).status).toBe(405);
    expect(fetchUpstream).not.toHaveBeenCalled();
    expect(await (await search({ isbn: '9788365646156' })).json()).toEqual({ matches: [] });
    expect((await request('/book/999999999')).status).toBe(404);
  });

  it('returns 404 for a deleted record and reports a wrong upstream ID as a failure', async () => {
    const { request } = await httpFixture((query) => query.get('id') === '2026'
      ? bnPage({ id: 2026, deleted: true })
      : bnPage(fixture('print')));
    expect((await request('/book/2026')).status).toBe(404);
    expect((await request('/book/2027')).status).toBe(502);
  });

  it('returns partial results if one title query fails', async () => {
    const { search } = await httpFixture((query) => query.get('kind') === 'książka'
      ? bnPage(fixture('print'))
      : new Response(null, { status: 503 }));
    const response = await search({ query: 'Lalka', mediaType: 'book' });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ matches: [expect.objectContaining({ providerId: '1004401' })], partial: true });
  });

  it('keeps malformed records from triggering a title fallback', async () => {
    const { search, fetchUpstream } = await httpFixture(() => bnPage({ kind: 'książka', deleted: false }));
    const response = await search({ query: 'Lalka', isbn: '9788365646156' });
    expect(response.status).toBe(502);
    expect(fetchUpstream).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['502 on malformed JSON', () => new Response('{'), 502],
    ['502 on wrong envelope', () => Response.json({ books: [] }), 502],
    ['502 on oversized reply', () => new Response(' '.repeat(4 * 1024 * 1024 + 1)), 502],
    ['503 on upstream outage', () => new Response(null, { status: 503 }), 503],
    ['502 on a transport error', () => { throw new Error('private upstream request details'); }, 502],
  ] as const)('reports %s across search and lookup', async (_label, reply, status) => {
    const { request, search, fetchUpstream, logFailure } = await httpFixture(reply);
    expect((await search({ query: 'Prywatny tytuł', isbn: '9788365646156' })).status).toBe(status);
    expect(fetchUpstream).toHaveBeenCalledTimes(1);
    expect((await request('/book/1004401')).status).toBe(status);
    expect(JSON.stringify(logFailure.mock.calls)).not.toMatch(/Prywatny|9788365646156|private upstream/);
  });

  it('applies Retry-After to calls across endpoints', async () => {
    const { search, request, fetchUpstream } = await httpFixture(() => new Response(null, {
      status: 429, headers: { 'Retry-After': '4' },
    }));
    const throttled = await search({ isbn: '9788365646156' });
    expect(throttled.status).toBe(429);
    expect(throttled.headers.get('retry-after')).toBe('4');
    expect((await request('/book/1004401')).status).toBe(429);
    expect(fetchUpstream).toHaveBeenCalledTimes(1);
  });

  it('times out a pending BN call without reporting a missing book', async () => {
    const { request } = await httpFixture((_query, signal) =>
      new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true })),
    { timeout: 50 });
    const response = await request('/book/1004401');
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'upstream-timeout' });
  });
});
