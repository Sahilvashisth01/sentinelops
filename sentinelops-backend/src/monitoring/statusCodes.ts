/** Parses expressions like "200-299,301,304" or "2xx,404". Throws an Error with a user-facing message. */
export class StatusCodeMatcher {
  private constructor(private readonly ranges: ReadonlyArray<readonly [number, number]>) {}

  static parse(expression: string | null | undefined): StatusCodeMatcher {
    if (expression == null || expression.trim() === '') throw new Error('Expected status codes are required');
    const ranges: Array<[number, number]> = [];
    for (const part of expression.split(',')) {
      const p = part.trim();
      if (p === '') continue;
      let lo: number;
      let hi: number;
      if (p.includes('-')) {
        const idx = p.indexOf('-');
        lo = parseCode(p.substring(0, idx));
        hi = parseCode(p.substring(idx + 1));
      } else if (/^[1-5]xx$/.test(p)) {
        lo = Number(p[0]) * 100;
        hi = lo + 99;
      } else {
        lo = hi = parseCode(p);
      }
      if (lo > hi) throw new Error(`Invalid status code range: ${p}`);
      ranges.push([lo, hi]);
    }
    if (ranges.length === 0) throw new Error('Expected status codes are required');
    return new StatusCodeMatcher(ranges);
  }

  matches(status: number): boolean {
    return this.ranges.some(([lo, hi]) => status >= lo && status <= hi);
  }
}

function parseCode(s: string): number {
  const t = s.trim();
  if (!/^[+-]?\d+$/.test(t)) throw new Error(`Invalid status code: ${s}`);
  const code = Number(t);
  if (code < 100 || code > 599) throw new Error(`Status code out of range: ${s}`);
  return code;
}
