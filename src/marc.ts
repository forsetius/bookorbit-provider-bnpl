import { isObject } from './bn-data.ts';
import { canonicalIsbn13, readMarcIsbn } from './isbn.ts';

export type MediaType = 'book' | 'audiobook' | 'comic';
export type BnKind = 'książka' | 'e-book' | 'audiobook';

export interface BookRecord {
  providerId: string;
  title: string;
  mediaType: MediaType;
  subtitle?: string;
  authors?: string[];
  publisher?: string;
  publishedYear?: string;
  isbn13?: string;
  isbn10?: string;
  languageCode?: string;
  pages?: number;
  genres?: string[];
  series?: Array<{ series: string; sequence: string }>;
}

interface MarcField {
  secondIndicator: string | undefined;
  subfields: Array<{ code: string; value: string }>;
}

export interface AvailableRecord {
  id: string;
  state: 'available';
  book: BookRecord;
  isbns: string[];
}

type CatalogueRecord = AvailableRecord | { id: string; state: 'deleted' | 'unsupported' };

const comicDescriptors = new Set(['Komiks', 'Komiks historyczny']);
const authorTerms = new Set(['autor', 'autorka', 'autor tekstu', 'autorka tekstu', 'współautor', 'współautorka']);
const languages = new Map(Object.entries({
  pol: 'pl', eng: 'en', ger: 'de', deu: 'de', fre: 'fr', fra: 'fr', spa: 'es', ita: 'it',
  rus: 'ru', ukr: 'uk', bel: 'be', cze: 'cs', ces: 'cs', slo: 'sk', slk: 'sk', lit: 'lt',
  lat: 'la', por: 'pt', dut: 'nl', nld: 'nl', swe: 'sv', nor: 'no', dan: 'da', fin: 'fi',
  hun: 'hu', rum: 'ro', ron: 'ro', jpn: 'ja', chi: 'zh', zho: 'zh', kor: 'ko', ara: 'ar',
  heb: 'he', yid: 'yi', epo: 'eo', gre: 'el', ell: 'el', tur: 'tr',
}));

function clean(value: string): string {
  return value.normalize('NFC').replace(/\s+/gu, ' ').trim();
}

function stripDelimiter(value: string): string {
  return clean(value).replace(/(?:\s+[:/;=])+$/u, '').trimEnd();
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values.filter(Boolean))];
}

function first(field: MarcField | undefined, code: string): string | undefined {
  return field?.subfields.find((subfield) => subfield.code === code)?.value;
}

function values(fields: readonly MarcField[], code: string): string[] {
  return fields.flatMap((field) => field.subfields.filter((subfield) => subfield.code === code).map((subfield) => subfield.value));
}

function parseMarc(rawFields: readonly unknown[]) {
  const control = new Map<string, string>();
  const data = new Map<string, MarcField[]>();
  for (const rawField of rawFields) {
    if (!isObject(rawField)) continue;
    for (const [tag, value] of Object.entries(rawField)) {
      if (typeof value === 'string') {
        control.set(tag, value);
      } else if (isObject(value) && Array.isArray(value.subfields)) {
        const subfields: MarcField['subfields'] = [];
        for (const subfield of value.subfields) {
          if (!isObject(subfield)) continue;
          for (const [code, text] of Object.entries(subfield)) {
            if (typeof text === 'string' && clean(text)) subfields.push({ code, value: clean(text) });
          }
        }
        const field = { secondIndicator: typeof value.ind2 === 'string' ? value.ind2 : undefined, subfields };
        const existing = data.get(tag);
        if (existing) existing.push(field);
        else data.set(tag, [field]);
      }
    }
  }
  return { control, get: (tag: string): MarcField[] => data.get(tag) ?? [] };
}

function personalName(heading: string): string {
  const [lastName, firstName, ...qualifiers] = heading.split(/,\s+/u);
  return firstName && qualifiers.length === 0 ? `${firstName} ${lastName}` : heading;
}

function readAuthors(get: ReturnType<typeof parseMarc>['get']): string[] {
  const authors: string[] = [];
  for (const tag of ['100', '110', '700', '710']) {
    for (const field of get(tag)) {
      const name = first(field, 'a');
      if (!name) continue;
      const codes = values([field], '4').map((code) => code.toLowerCase());
      const roles = values([field], 'e').map((role) => role.replace(/[,.]$/u, '').toLocaleLowerCase('pl'));
      const hasAuthorRole = codes.includes('aut') || roles.some((role) => authorTerms.has(role));
      const mainHeadingWithoutRole = tag.startsWith('1') && !codes.length && !roles.length;
      if (hasAuthorRole || mainHeadingWithoutRole) {
        const heading = stripDelimiter(name).replace(/,$/u, '');
        authors.push(tag.endsWith('00') ? personalName(heading) : heading);
      }
    }
  }
  return unique(authors);
}

function publicationYear(publication: readonly MarcField[], fixed: string): string | undefined {
  const dates = unique(values(publication, 'c').flatMap((date) => {
    const year = /^(?:cop\.\s*|©\s*)?\[?([1-9]\d{3})\]?\.?$/iu.exec(stripDelimiter(date))?.[1];
    return year ? [year] : [];
  }));
  if (dates.length === 1) return dates[0];
  if (dates.length > 1 || !/^[erst]$/.test(fixed.charAt(6))) return undefined;
  const year = fixed.slice(7, 11);
  return /^[1-9]\d{3}$/.test(year) ? year : undefined;
}

function readLanguage(fields: readonly MarcField[], fixed: string): string | undefined {
  const textLanguages = unique(values(fields.filter((field) => !field.secondIndicator?.trim()), 'a'));
  const primaryLanguage = fixed.slice(35, 38).trim();
  if (textLanguages.length === 1) return languages.get(textLanguages[0] ?? '');
  if (!textLanguages.length || textLanguages.includes(primaryLanguage)) return languages.get(primaryLanguage);
  return undefined;
}

function readPages(fields: readonly MarcField[]): number | undefined {
  const extents = unique(values(fields, 'a'));
  if (extents.length !== 1) return undefined;
  const extent = stripDelimiter(extents[0] ?? '');
  const pages = /^(\d{1,5})\s*(?:s\.|str\.|stron(?:a|y)?|p\.|pages?)\.?$/iu.exec(extent)?.[1];
  return pages && Number(pages) > 0 ? Number(pages) : undefined;
}

function readSeries(get: ReturnType<typeof parseMarc>['get']): Array<{ series: string; sequence: string }> {
  const seriesByName = new Map<string, { series: string; sequence: string }>();
  for (const tag of ['830', '490']) {
    const volumePattern = tag === '830'
      ? /^(?:(?:t\.|tom|z\.|zeszyt|cz\.|część|vol\.|volume)\s*)?(\d+(?:[.,]\d+)?)\.?$/iu
      : /^(?:t\.|tom|z\.|zeszyt|cz\.|część|vol\.|volume)\s*(\d+(?:[.,]\d+)?)\.?$/iu;
    for (const field of get(tag)) {
      const name = stripDelimiter(first(field, 'a') ?? '');
      const volume = volumePattern.exec(stripDelimiter(first(field, 'v') ?? ''))?.[1];
      if (name && volume && !name.includes(' / ') && !seriesByName.has(name.toLocaleLowerCase('pl'))) {
        seriesByName.set(name.toLocaleLowerCase('pl'), { series: name, sequence: volume.replace(',', '.') });
      }
    }
    if (seriesByName.size) break;
  }
  return [...seriesByName.values()];
}

export function decodeBnRecord(value: unknown): CatalogueRecord | undefined {
  if (!isObject(value) || typeof value.id !== 'number' || !Number.isSafeInteger(value.id) ||
      value.id < 1 || typeof value.deleted !== 'boolean') return undefined;
  const id = String(value.id);
  if (value.deleted) return { id, state: 'deleted' };
  const kind = value.kind;
  if (typeof kind !== 'string' || !kind) return undefined;
  if (kind !== 'książka' && kind !== 'e-book' && kind !== 'audiobook') return { id, state: 'unsupported' };
  if (!isObject(value.marc) || !Array.isArray(value.marc.fields)) return undefined;

  const { control, get } = parseMarc(value.marc.fields);
  const titleField = get('245')[0];
  const mainTitle = first(titleField, 'a');
  if (!mainTitle) return undefined;
  let title = stripDelimiter(mainTitle);
  if (!title) return undefined;
  for (const part of titleField?.subfields ?? []) {
    if (part.code !== 'n' && part.code !== 'p') continue;
    const text = stripDelimiter(part.value);
    if (text) title += /[.!?]$/u.test(title) ? ` ${text}` : `. ${text}`;
  }
  const otherTitle = first(titleField, 'b');
  const subtitle = mainTitle.endsWith('=') || otherTitle?.startsWith('=')
    ? undefined
    : stripDelimiter(otherTitle?.split(/\s+=\s+/u)[0] ?? '');

  const genreFields = get('655');
  const isComic = genreFields.some((field) => first(field, '2')?.toUpperCase() === 'DBN' &&
    values([field], 'a').some((descriptor) => comicDescriptors.has(descriptor)));
  const mediaType: MediaType = kind === 'audiobook' ? 'audiobook' : isComic ? 'comic' : 'book';
  const authors = readAuthors(get);
  const publicationFields = get('264').filter((field) => field.secondIndicator === '1');
  const legacyPublication = get('260');
  const publisher = unique(values(publicationFields, 'b').map(stripDelimiter))[0] ??
    unique(values(legacyPublication, 'b').map(stripDelimiter))[0];
  const fixed = control.get('008') ?? '';
  const year = publicationYear(publicationFields.length ? publicationFields : legacyPublication, fixed);
  const languageCode = readLanguage(get('041'), fixed);
  const pages = mediaType === 'audiobook' ? undefined : readPages(get('300'));
  const genres = unique(values(genreFields, 'a').map(stripDelimiter));
  const series = readSeries(get);
  const isbns = unique(values(get('020'), 'a').map(readMarcIsbn).filter((isbn) => isbn !== undefined));

  return {
    id,
    state: 'available',
    isbns,
    book: {
      providerId: id,
      title,
      mediaType,
      ...(subtitle ? { subtitle } : {}),
      ...(authors.length ? { authors } : {}),
      ...(publisher ? { publisher: publisher.replace(/,$/u, '') } : {}),
      ...(year ? { publishedYear: year } : {}),
      ...(languageCode ? { languageCode } : {}),
      ...(pages ? { pages } : {}),
      ...(genres.length ? { genres } : {}),
      ...(series.length ? { series } : {}),
    },
  };
}

export function serializeBook(record: AvailableRecord, requestedIsbn?: string): BookRecord {
  const families = unique(record.isbns.map(canonicalIsbn13));
  const isbn13 = requestedIsbn ?? (families.length === 1 ? families[0] : undefined);
  if (!isbn13) return record.book;

  const isbn10 = record.isbns.find((isbn) => isbn.length === 10 && canonicalIsbn13(isbn) === isbn13);
  return { ...record.book, isbn13, ...(isbn10 ? { isbn10 } : {}) };
}
