const separators = /[\s\-‐‑‒–]/gu;

function isbn13CheckDigit(stem: string): number {
  const sum = Array.from(stem).reduce((total, digit, index) => total + Number(digit) * (index % 2 === 0 ? 1 : 3), 0);
  return (10 - sum % 10) % 10;
}

function isbn10CheckDigit(stem: string): string {
  const sum = Array.from(stem).reduce((total, digit, index) => total + Number(digit) * (10 - index), 0);
  const checkDigit = (11 - sum % 11) % 11;
  return checkDigit === 10 ? 'X' : String(checkDigit);
}

export function normalizeIsbn(value: string): string | undefined {
  const normalized = value.replace(separators, '').toUpperCase();
  if (/^\d{9}[\dX]$/.test(normalized) && isbn10CheckDigit(normalized.slice(0, -1)) === normalized.at(-1)) {
    return normalized;
  }
  if (/^(?:978\d{10}|979[1-9]\d{9})$/.test(normalized) &&
      String(isbn13CheckDigit(normalized.slice(0, -1))) === normalized.at(-1)) {
    return normalized;
  }
  return undefined;
}

export function canonicalIsbn13(isbn: string): string {
  if (isbn.length === 13) return isbn;
  const stem = `978${isbn.slice(0, -1)}`;
  return stem + isbn13CheckDigit(stem);
}

export function isbnSearchTerms(isbn: string): string[] {
  const canonical = canonicalIsbn13(isbn);
  if (!canonical.startsWith('978')) return [canonical];
  const stem = canonical.slice(3, -1);
  return [canonical, stem + isbn10CheckDigit(stem)];
}

export function readMarcIsbn(value: string): string | undefined {
  // Some records put the qualification or ISBD delimiter directly in 020$a.
  return normalizeIsbn(value.replace(/\s*(?:\([^()]*\)\s*)?[:;,]?\s*$/u, ''));
}
