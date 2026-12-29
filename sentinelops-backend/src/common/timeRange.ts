import { ApiException } from './errors.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
export const MAX_SPAN_MS = 90 * DAY;

/** Resolved analytics time range (1h, 24h, 7d, 30d or custom from/to, max 90 days). */
export class TimeRange {
  constructor(
    readonly from: Date,
    readonly to: Date,
    /** Named range ('1h', '24h', '7d', '30d') ending now; undefined for custom ranges. */
    readonly label?: string,
  ) {}

  static resolve(range?: string | null, from?: Date | null, to?: Date | null, now: Date = new Date()): TimeRange {
    if (range == null || range.trim() === '' || range.toLowerCase() === 'custom') {
      if (!from || !to) {
        if (range != null && range.toLowerCase() === 'custom') throw ApiException.badRequest('custom range requires from and to');
        return new TimeRange(new Date(now.getTime() - 24 * HOUR), now);
      }
      if (from.getTime() >= to.getTime()) throw ApiException.badRequest('from must be before to');
      if (to.getTime() - from.getTime() > MAX_SPAN_MS) throw ApiException.badRequest('range may not exceed 90 days');
      return new TimeRange(from, to);
    }
    const spans: Record<string, number> = { '1h': HOUR, '24h': 24 * HOUR, '7d': 7 * DAY, '30d': 30 * DAY };
    const d = spans[range];
    if (d === undefined) throw ApiException.badRequest('range must be one of 1h, 24h, 7d, 30d, custom');
    return new TimeRange(new Date(now.getTime() - d), now, range);
  }

  spanMs(): number {
    return this.to.getTime() - this.from.getTime();
  }

  /** Bucket width in milliseconds that keeps charts to roughly 60-170 points. */
  bucketMs(): number {
    const hours = Math.floor(this.spanMs() / HOUR);
    if (hours <= 1) return MINUTE;
    if (hours <= 6) return 5 * MINUTE;
    if (hours <= 24) return 15 * MINUTE;
    if (hours <= 24 * 7) return HOUR;
    if (hours <= 24 * 31) return 6 * HOUR;
    return DAY;
  }

  /** PostgreSQL interval literal for the bucket (used with date_bin). */
  bucketInterval(): string {
    return `${this.bucketMs() / 1000} seconds`;
  }

  /** Raw checks for spans up to 48h (exact percentiles), hourly rollups beyond. */
  useRaw(): boolean {
    return this.spanMs() <= 48 * HOUR;
  }
}
