import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect } from 'vitest';

/**
 * Frontend-compatibility check: reads the React app's TypeScript interfaces (sentinelops-frontend/src/types)
 * and asserts that an API response carries every field the UI declares as always present
 * (not optional and not `| null`), with a JSON type compatible with the declaration.
 */
const SRC = readFileSync(resolve(import.meta.dirname, '../../../sentinelops-frontend/src/types/index.ts'), 'utf8');

interface Field { name: string; type: string; required: boolean }
const cache = new Map<string, Field[]>();

export function frontendFields(iface: string): Field[] {
  const hit = cache.get(iface);
  if (hit) return hit;
  const m = new RegExp(`export interface ${iface}(?:<[^>]+>)? \\{([\\s\\S]*?)\\n\\}`).exec(SRC);
  if (!m) throw new Error(`interface ${iface} not found in frontend types`);
  const fields: Field[] = [];
  let depth = 0;
  for (const line of m[1]!.split('\n')) {
    const fm = depth === 0 ? /^\s{2}(\w+)(\??):\s*(.+?);?\s*$/.exec(line) : null;
    if (fm) {
      const type = fm[3]!.replace(/;$/, '');
      fields.push({ name: fm[1]!, type, required: fm[2] !== '?' && !/\bnull\b/.test(type) && !/\bundefined\b/.test(type) });
    }
    depth += (line.match(/\{/g) ?? []).length - (line.match(/\}/g) ?? []).length;
  }
  cache.set(iface, fields);
  return fields;
}

function compatible(value: unknown, type: string): boolean {
  const t = type.trim();
  if (/\[\]$/.test(t) || t.startsWith('Array<')) return Array.isArray(value);
  if (t === 'string' || /^'[^']*'(\s*\|\s*'[^']*')*$/.test(t)) return typeof value === 'string';
  if (t === 'number') return typeof value === 'number';
  if (t === 'boolean') return typeof value === 'boolean';
  if (t.startsWith('Record<') || t.startsWith('{')) return typeof value === 'object' && value !== null && !Array.isArray(value);
  return true; // named types, unions etc.: presence is enough
}

export function expectShape(body: unknown, iface: string, label = iface) {
  expect(body, `${label}: body`).toBeTypeOf('object');
  const obj = body as Record<string, unknown>;
  const problems: string[] = [];
  for (const f of frontendFields(iface)) {
    const v = obj[f.name];
    if (f.required && v === undefined) problems.push(`missing ${f.name}`);
    else if (v !== undefined && v !== null && !compatible(v, f.type)) problems.push(`${f.name}: ${JSON.stringify(v)} is not ${f.type}`);
  }
  expect(problems, `${label} vs frontend interface ${iface}`).toEqual([]);
}

export function expectPage(body: unknown, item: string) {
  expectShape(body, 'Page', `Page<${item}>`);
  for (const [i, row] of ((body as { content: unknown[] }).content ?? []).entries()) expectShape(row, item, `${item}[${i}]`);
}
