import { describe, expect, it } from 'vitest';
import { returnPath } from '../pages/AuthPages';

describe('returnPath', () => {
  it('returns same-app paths', () => {
    expect(returnPath({ from: '/incidents?status=OPEN' })).toBe('/incidents?status=OPEN');
    expect(returnPath({ from: '/invite?token=abc' })).toBe('/invite?token=abc');
  });
  it('rejects external and protocol-relative targets', () => {
    for (const from of ['//evil.example', '/\\evil.example', 'https://evil.example', 'javascript:alert(1)', '', 42]) {
      expect(returnPath({ from })).toBe('/');
    }
  });
  it('falls back to / without state', () => {
    expect(returnPath(null)).toBe('/');
    expect(returnPath(undefined)).toBe('/');
  });
});
