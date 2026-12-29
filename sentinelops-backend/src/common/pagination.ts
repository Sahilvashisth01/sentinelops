import { ApiException } from './errors.js';

export const MAX_PAGE_SIZE = 100;

export interface PageRequest {
  page: number;
  size: number;
  offset: number;
  sortProperty: string;
  direction: 'asc' | 'desc';
}

/** Wire format of paginated responses (identical to the former Spring `PageResponse`). */
export interface PageResponse<T> {
  content: T[];
  page: number;
  size: number;
  totalElements: number;
  totalPages: number;
}

/**
 * Builds a page request restricted to an allowlist of sortable properties (prevents sort-injection and
 * unindexed sorts). `sort` uses the Spring syntax `property[,asc|desc]`; the default direction is desc.
 */
export function pageRequest(
  page: unknown,
  size: unknown,
  sort: unknown,
  allowedSorts: ReadonlySet<string>,
  defaultSort: string,
  defaultSize = 20,
): PageRequest {
  const p = page === undefined || page === '' ? 0 : Number(page);
  if (!Number.isInteger(p) || p < 0) throw ApiException.badRequest('page must be >= 0');
  const rawSize = size === undefined || size === '' ? defaultSize : Number(size);
  if (!Number.isFinite(rawSize)) throw ApiException.badRequest('size must be a number');
  const boundedSize = Math.min(Math.max(Math.trunc(rawSize), 1), MAX_PAGE_SIZE);
  const spec = typeof sort === 'string' && sort.trim() !== '' ? sort : defaultSort;
  const parts = spec.split(',');
  const property = parts[0]!.trim();
  if (!allowedSorts.has(property)) throw ApiException.badRequest(`Unsupported sort property: ${property}`);
  const direction = parts.length > 1 && parts[1]!.trim().toLowerCase() === 'asc' ? 'asc' : 'desc';
  return { page: p, size: boundedSize, offset: p * boundedSize, sortProperty: property, direction };
}

export function pageOf<E, T>(items: E[], total: number, req: PageRequest, mapper: (e: E) => T): PageResponse<T> {
  return {
    content: items.map(mapper),
    page: req.page,
    size: req.size,
    totalElements: total,
    totalPages: req.size === 0 ? 1 : Math.ceil(total / req.size),
  };
}
