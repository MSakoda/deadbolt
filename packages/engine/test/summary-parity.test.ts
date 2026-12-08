import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect } from 'vitest';
import { summarize, type SummaryInput } from '../src';

// The same files are read by the Java service's parity test. If this passes in TypeScript and
// that passes in Java, both give the same summary for every case here.
const DIR = join(dirname(fileURLToPath(import.meta.url)), '../../../fixtures/summary');
const files = readdirSync(DIR).filter((f) => f.endsWith('.json')).sort();

describe('summary parity fixtures', () => {
  it('has fixtures to check', () => {
    expect(files.length).toBeGreaterThanOrEqual(10);
  });

  for (const file of files) {
    const fx = JSON.parse(readFileSync(join(DIR, file), 'utf8')) as { requirement: string; input: SummaryInput; expected: unknown };
    it(`${file}: ${fx.requirement}`, () => {
      // Compare as JSON, because JSON is what crosses the wire between Fastify and Java.
      const actual = JSON.parse(JSON.stringify(summarize(fx.input)));
      expect(actual).toEqual(fx.expected);
    });
  }
});
