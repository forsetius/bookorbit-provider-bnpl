import { describe, expect, it } from 'vitest';
import { isbnSearchTerms, normalizeIsbn, readMarcIsbn } from '../src/isbn.ts';
import { decodeBnRecord, serializeBook } from '../src/marc.ts';
import { field, fixture } from './fixtures.ts';

function mapFixture(name: string) {
  const record = decodeBnRecord(fixture(name));
  if (record?.state !== 'available') throw new Error(`Expected an available record for ${name}`);
  return serializeBook(record);
}

describe('ISBN normalization', () => {
  it('validates ISBN-10 with X and converts between equivalent forms', () => {
    expect(normalizeIsbn(' 83-06 02432-x ')).toBe('830602432X');
    expect(isbnSearchTerms('830602432X')).toEqual(['9788306024326', '830602432X']);
    expect(isbnSearchTerms('9788306024326')).toEqual(['9788306024326', '830602432X']);
    expect(isbnSearchTerms('9791090636071')).toEqual(['9791090636071']);
    expect(readMarcIsbn('978-83-7779-209-4 (ebook) :')).toBe('9788377792094');
  });

  it.each(['8365646154', '9788365646157', '9790000000001', '978836564615X', 'foo 830602432X'])(
    'rejects invalid numbers (%s)',
    (isbn) => expect(normalizeIsbn(isbn)).toBeUndefined(),
  );
});

describe('BN MARC21 mapping', () => {
  it('maps a printed edition and an ebook with different stable identities', () => {
    expect(mapFixture('print')).toMatchObject({
      providerId: '1004401', mediaType: 'book', title: 'Lalka', authors: ['Bolesław Prus'],
      publisher: 'Państ. Instytut Wydawniczy', publishedYear: '1995',
      languageCode: 'pl', isbn10: '830602432X', isbn13: '9788306024326', genres: ['Powieść'],
    });
    expect(mapFixture('print')).not.toHaveProperty('pages');
    expect(mapFixture('ebook')).toMatchObject({
      providerId: '5321208', mediaType: 'book', publishedYear: '2015', isbn13: '9788377792094',
    });
  });

  it('maps the audiobook without treating the performer as an author or reading 020$z', () => {
    expect(mapFixture('audiobook')).toMatchObject({
      providerId: '1917178', mediaType: 'audiobook', title: 'Lalka', authors: ['Bolesław Prus'],
    });
    expect(mapFixture('audiobook')).not.toHaveProperty('isbn10');
    expect(mapFixture('audiobook')).not.toHaveProperty('isbn13');
    expect(mapFixture('modern-audiobook')).toMatchObject({ mediaType: 'audiobook', isbn13: '9788375780420' });
    expect(mapFixture('modern-audiobook')).not.toHaveProperty('pages');
  });

  it('recognizes a comic and excludes the translator while keeping a picture book as book', () => {
    expect(mapFixture('comic')).toMatchObject({
      title: 'Asteriks gladiator', mediaType: 'comic', authors: ['René Goscinny'],
      pages: 48, series: [{ series: 'Asterix', sequence: '3' }],
    });
    expect(mapFixture('picture-book')).toMatchObject({ mediaType: 'book' });
  });

  it('keeps part numbers and distinguishes a parallel title from a subtitle', () => {
    expect(mapFixture('volume')).toMatchObject({ title: 'Lalka. T. 1' });
    expect(mapFixture('parallel-title')).toMatchObject({ title: 'Venus in furs', languageCode: 'en' });
    expect(mapFixture('parallel-title')).not.toHaveProperty('subtitle');
  });

  it('uses publication fields and explicit author roles, keeping ambiguous ISBNs out of lookup', () => {
    const record = decodeBnRecord({
      id: 700, deleted: false, kind: 'książka',
      marc: { fields: [
        field('245', [{ a: 'Tytuł :' }, { b: 'podtytuł /' }]),
        field('110', [{ a: 'Biblioteka Narodowa' }]),
        field('700', [{ a: 'Kowalski, Jan' }, { e: 'Autor' }]),
        field('700', [{ a: 'Nowak, Anna' }, { e: 'Redakcja' }]),
        field('710', [{ a: 'Stowarzyszenie Autorów' }, { '4': 'aut' }]),
        field('264', [{ b: 'Drukarnia' }, { c: '2030' }], '3'),
        field('264', [{ b: 'Wydawnictwo,' }, { c: '2021.' }], '1'),
        field('260', [{ b: 'Wydawca wcześniejszy,' }, { c: '1995' }]),
        field('020', [{ a: '830602432X' }]),
        field('020', [{ a: '9788365646156' }, { q: 'tom 1' }]),
        field('020', [{ z: '9788377792094' }]),
      ] },
    });

    expect(record?.state).toBe('available');
    if (record?.state !== 'available') throw new Error('Expected available record');
    expect(serializeBook(record)).toMatchObject({
      title: 'Tytuł', subtitle: 'podtytuł', publisher: 'Wydawnictwo', publishedYear: '2021',
      authors: ['Biblioteka Narodowa', 'Jan Kowalski', 'Stowarzyszenie Autorów'],
    });
    expect(serializeBook(record)).not.toHaveProperty('isbn13');
    expect(serializeBook(record, '9788365646156')).toMatchObject({ isbn13: '9788365646156' });
    expect(serializeBook(record, '9788365646156')).not.toHaveProperty('isbn10');
  });
});
