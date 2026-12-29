import { describe, expect, it } from 'vitest';
import { ApiException } from '../../src/common/errors.js';
import { pageOf, pageRequest } from '../../src/common/pagination.js';
import { TimeRange } from '../../src/common/timeRange.js';

const H = 3_600_000;

describe('TimeRange', () => {
  it('resolves presets, chooses buckets and the data source', () => {
    const h = TimeRange.resolve('1h');
    expect(h.spanMs()).toBe(H);
    expect(h.bucketMs()).toBe(60_000);
    expect(h.useRaw()).toBe(true);
    const month = TimeRange.resolve('30d');
    expect(month.useRaw()).toBe(false);
    expect(month.bucketMs()).toBe(6 * H);
    expect(TimeRange.resolve('7d').bucketMs()).toBe(H);
    expect(TimeRange.resolve('24h').bucketInterval()).toBe('900 seconds');
  });

  it('defaults to the last 24 hours', () => {
    const now = new Date('2026-01-02T00:00:00Z');
    const r = TimeRange.resolve(undefined, null, null, now);
    expect(r.to).toEqual(now);
    expect(r.spanMs()).toBe(24 * H);
  });

  it('validates custom ranges', () => {
    const to = new Date('2026-01-02T00:00:00Z');
    const custom = TimeRange.resolve('custom', new Date(to.getTime() - 3 * H), to);
    expect(custom.bucketMs()).toBe(5 * 60_000);
    expect(() => TimeRange.resolve('custom', to, new Date(to.getTime() - 1000))).toThrow(ApiException);
    expect(() => TimeRange.resolve('custom', new Date(to.getTime() - 91 * 24 * H), to)).toThrow(/90 days/);
    expect(() => TimeRange.resolve('custom')).toThrow(/requires from and to/);
    expect(() => TimeRange.resolve('2y')).toThrow(ApiException);
    expect(TimeRange.resolve('custom', new Date(to.getTime() - 50 * H), to).useRaw()).toBe(false);
  });
});

describe('pagination', () => {
  const sorts = new Set(['createdAt', 'name']);

  it('bounds page size and parses Spring-style sort', () => {
    const p = pageRequest('2', '500', 'name,asc', sorts, 'createdAt');
    expect(p).toEqual({ page: 2, size: 100, offset: 200, sortProperty: 'name', direction: 'asc' });
    const d = pageRequest(undefined, undefined, undefined, sorts, 'createdAt');
    expect(d).toMatchObject({ page: 0, size: 20, sortProperty: 'createdAt', direction: 'desc' });
    expect(pageRequest(0, 0, 'name', sorts, 'createdAt').size).toBe(1);
  });

  it('rejects negative pages and non-allowlisted sort properties', () => {
    expect(() => pageRequest('-1', 10, null, sorts, 'createdAt')).toThrow(/page must be >= 0/);
    expect(() => pageRequest(0, 10, 'password', sorts, 'createdAt')).toThrow(/Unsupported sort property/);
    expect(() => pageRequest(0, 'abc', null, sorts, 'createdAt')).toThrow(ApiException);
  });

  it('builds the Spring PageResponse shape', () => {
    const req = pageRequest(1, 2, null, sorts, 'createdAt');
    expect(pageOf([1, 2], 5, req, (n) => n * 10)).toEqual({ content: [10, 20], page: 1, size: 2, totalElements: 5, totalPages: 3 });
  });
});
