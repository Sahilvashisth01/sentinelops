/**
 * JSON serialisation matching the former Jackson configuration: null/undefined properties are omitted
 * (`default-property-inclusion: non_null`), dates are ISO-8601 strings and bigint counters become numbers.
 */
export function jsonReplacer(_key: string, value: unknown): unknown {
  if (value === null) return undefined;
  if (typeof value === 'bigint') return Number(value);
  return value;
}

export function toJson(value: unknown): string {
  // Top-level null must still serialise to "null" (e.g. an empty Optional result).
  if (value === null) return 'null';
  return JSON.stringify(value, jsonReplacer);
}
