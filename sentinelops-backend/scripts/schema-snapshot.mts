// Writes the structural catalog of a database as JSON: tsx scripts/schema-snapshot.mts <DATABASE_URL> <out.json>
import { writeFileSync } from 'node:fs';
import { readCatalog } from '../test/support/catalog.js';
const c = await readCatalog(process.argv[2]!);
writeFileSync(process.argv[3]!, JSON.stringify(c, null, 2) + '\n');
const t = Object.values(c.tables);
console.log('tables', t.length, 'columns', t.reduce((a, x) => a + Object.keys(x.columns).length, 0),
  'constraints', t.reduce((a, x) => a + Object.keys(x.constraints).length, 0), 'indexes', t.reduce((a, x) => a + Object.keys(x.indexes).length, 0), 'seqs', c.sequences.length);
