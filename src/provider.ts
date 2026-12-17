import type { SourceSearch } from './bn-data.ts';
import { canonicalIsbn13, isbnSearchTerms } from './isbn.ts';
import { decodeBnRecord, serializeBook } from './marc.ts';
import type { AvailableRecord, BnKind, BookRecord, MediaType } from './marc.ts';
import { SourceFailure, SourceThrottle } from './request-limiter.ts';

export interface SearchParameters {
  title: string;
  author: string;
  isbn: string | undefined;
  mediaType: MediaType | undefined;
  limit: number;
}

export interface SearchResult {
  matches: BookRecord[];
  partial?: true;
}

function acceptsMediaType(requested: MediaType | undefined, actual: MediaType): boolean {
  if (!requested) return true;
  // BookOrbit sends "book" for both ebooks and comics and uses the result type to rank them.
  return requested === 'book' ? actual !== 'audiobook' : actual === requested;
}

function selectRecords(rawRecords: readonly unknown[], mediaType: MediaType | undefined) {
  const records = new Map<string, AvailableRecord>();
  let malformed = false;
  for (const rawRecord of rawRecords) {
    const record = decodeBnRecord(rawRecord);
    if (!record) malformed = true;
    else if (record.state === 'available' && acceptsMediaType(mediaType, record.book.mediaType)) {
      records.set(record.id, record);
    }
  }
  return { records, malformed };
}

function fold(text: string): string {
  return text.toLocaleLowerCase('pl').normalize('NFD')
    .replace(/\p{M}/gu, '').replace(/ł/gu, 'l').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

function textRank(foldedQuery: string, value: string): number {
  if (!foldedQuery) return 0;
  const foldedValue = fold(value);
  if (foldedQuery === foldedValue) return 3;
  if (` ${foldedValue} `.includes(` ${foldedQuery} `)) return 2;
  const words = new Set(foldedValue.split(' '));
  return foldedQuery.split(' ').every((word) => words.has(word)) ? 1 : 0;
}

function rank(records: Iterable<AvailableRecord>, parameters: SearchParameters, isbn?: string): BookRecord[] {
  const title = fold(parameters.title);
  const author = fold(parameters.author);
  return [...records]
    .map((record) => ({
      record,
      titleRank: textRank(title, record.book.title),
      authorRank: (record.book.authors ?? []).reduce((best, name) => Math.max(best, textRank(author, name)), 0),
      polish: Number(record.book.languageCode === 'pl'),
    }))
    .sort((left, right) => right.titleRank - left.titleRank || right.authorRank - left.authorRank ||
      right.polish - left.polish || Number(left.record.id) - Number(right.record.id))
    .slice(0, parameters.limit)
    .map(({ record }) => serializeBook(record, isbn));
}

function kindsFor(mediaType: MediaType | undefined): readonly BnKind[] {
  if (mediaType === 'audiobook') return ['audiobook'];
  return mediaType ? ['książka', 'e-book'] : ['książka', 'e-book', 'audiobook'];
}

export function createProvider(searchBn: SourceSearch) {
  async function search(parameters: SearchParameters, signal: AbortSignal): Promise<SearchResult> {
    if (parameters.isbn) {
      const terms = isbnSearchTerms(parameters.isbn);
      const maximumCandidates = 100;
      const query = new URLSearchParams({ isbnIssn: terms.join(' | '), limit: String(maximumCandidates) });
      if (terms.length > 1) query.set('boolean', 'true');
      const response = await searchBn(query, signal);
      const { records, malformed } = selectRecords(response, parameters.mediaType);
      const requestedIsbn = canonicalIsbn13(parameters.isbn);
      const exactMatches = [...records.values()].filter((record) => record.isbns.some((isbn) => canonicalIsbn13(isbn) === requestedIsbn));
      if (exactMatches.length) {
        return { matches: rank(exactMatches, parameters, requestedIsbn), ...(malformed ? { partial: true } : {}) };
      }
      if (malformed || response.length >= maximumCandidates) throw new SourceFailure('upstream-inconclusive-isbn');
      if (!parameters.title) return { matches: [] };
    }

    return searchByTitle(parameters, signal);
  }

  async function searchByTitle(parameters: SearchParameters, signal: AbortSignal): Promise<SearchResult> {
    const sourceLimit = String(Math.min(50, Math.max(20, parameters.limit * 2)));
    const matchesById = new Map<string, AvailableRecord>();
    let failure: SourceFailure | DOMException | undefined;
    for (const kind of kindsFor(parameters.mediaType)) {
      const query = new URLSearchParams({ title: parameters.title, kind, limit: sourceLimit });
      if (parameters.author) query.set('author', parameters.author);
      try {
        const { records, malformed } = selectRecords(await searchBn(query, signal), parameters.mediaType);
        for (const [id, record] of records) matchesById.set(id, record);
        if (malformed) failure ??= new SourceFailure('upstream-invalid-record');
      } catch (error) {
        if (error instanceof SourceThrottle) throw error;
        if (!(error instanceof SourceFailure) && !(error instanceof DOMException && signal.aborted)) throw error;
        failure ??= error;
        if (signal.aborted) break;
      }
    }

    if (failure && !matchesById.size) throw failure;
    return { matches: rank(matchesById.values(), parameters), ...(failure ? { partial: true } : {}) };
  }

  async function lookup(id: string, signal: AbortSignal): Promise<BookRecord | undefined> {
    const response = await searchBn(new URLSearchParams({ id, limit: '1' }), signal);
    if (!response.length) return undefined;
    const record = decodeBnRecord(response[0]);
    if (response.length !== 1 || !record || record.id !== id || record.state === 'unsupported') {
      throw new SourceFailure('upstream-invalid-lookup');
    }
    return record.state === 'available' ? serializeBook(record) : undefined;
  }

  return { search, lookup };
}

export type Provider = ReturnType<typeof createProvider>;
