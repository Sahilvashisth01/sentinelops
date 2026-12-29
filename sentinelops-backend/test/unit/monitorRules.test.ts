import { describe, expect, it } from 'vitest';
import { validateHeader } from '../../src/monitoring/headers.js';
import { StatusCodeMatcher } from '../../src/monitoring/statusCodes.js';

/** Port of the Java StatusCodeMatcherTest plus header rules used by monitor validation. */
describe('StatusCodeMatcher', () => {
  it('parses ranges, lists and wildcards', () => {
    const m = StatusCodeMatcher.parse('200-299, 301,4xx');
    expect(m.matches(200)).toBe(true);
    expect(m.matches(299)).toBe(true);
    expect(m.matches(301)).toBe(true);
    expect(m.matches(302)).toBe(false);
    expect(m.matches(404)).toBe(true);
    expect(m.matches(500)).toBe(false);
  });

  it.each(['', 'abc', '700', '300-200'])('rejects %j', (expr) => {
    expect(() => StatusCodeMatcher.parse(expr)).toThrow();
  });
});

describe('validateHeader', () => {
  it.each(['Host', 'content-length', 'Transfer-Encoding', 'Connection'])('forbids %s', (name) => {
    expect(() => validateHeader(name, 'x')).toThrow();
  });
  it('rejects CR/LF injection and invalid names', () => {
    expect(() => validateHeader('X-Ok', 'a\r\nInjected: 1')).toThrow();
    expect(() => validateHeader('Bad Name', 'x')).toThrow();
  });
  it('accepts ordinary headers', () => {
    expect(() => validateHeader('X-Api-Key', 'abc123')).not.toThrow();
  });
});
