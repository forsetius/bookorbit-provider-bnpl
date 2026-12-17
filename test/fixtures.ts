import { readFileSync } from 'node:fs';

export function fixture(name: string): Record<string, unknown> {
  const contents = readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), 'utf8');
  const { bibs: [record] } = JSON.parse(contents) as { bibs: Array<Record<string, unknown>> };
  if (!record) throw new Error(`Fixture ${name} must contain a bibliographic record`);
  return record;
}

export function field(tag: string, subfields: Array<Record<string, string>>, secondIndicator = ' ') {
  return { [tag]: { ind1: ' ', ind2: secondIndicator, subfields } };
}
