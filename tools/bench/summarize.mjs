// Prints a k6 summary JSON (handleSummary output) as a Markdown table, plus the matching resource sample file.
// Usage: node summarize.mjs api-50.json [resources-50.json]
import { readFileSync, existsSync } from 'node:fs';
const [file, resFile] = process.argv.slice(2);
const d = JSON.parse(readFileSync(file, 'utf8'));
const m = d.metrics;
const dur = m.http_req_duration.values;
const fmt = (x) => (x === undefined ? '-' : x < 10 ? x.toFixed(2) : x.toFixed(0));
const reqs = m.http_reqs.values;
const failed = m.http_req_failed?.values?.rate ?? 0;
console.log(`total: ${reqs.count} requests, ${reqs.rate.toFixed(1)} req/s, error rate ${(failed * 100).toFixed(2)}%, avg ${fmt(dur.avg)} ms, median ${fmt(dur.med)} ms, p95 ${fmt(dur['p(95)'])} ms, p99 ${fmt(dur['p(99)'])} ms, max ${fmt(dur.max)} ms; checks ${(m.checks.values.rate * 100).toFixed(2)}% ok`);
console.log('| endpoint | requests | avg ms | median ms | p95 ms | p99 ms | max ms |');
console.log('|---|---:|---:|---:|---:|---:|---:|');
for (const k of Object.keys(m).filter((k) => k.startsWith('http_req_duration{name:')).sort()) {
  const n = k.slice('http_req_duration{name:'.length, -1);
  const v = m[k].values;
  const c = m[`http_reqs{name:${n}}`]?.values?.count ?? '-';
  console.log(`| ${n} | ${c} | ${fmt(v.avg)} | ${fmt(v.med)} | ${fmt(v['p(95)'])} | ${fmt(v['p(99)'])} | ${fmt(v.max)} |`);
}
if (resFile && existsSync(resFile)) {
  const r = JSON.parse(readFileSync(resFile, 'utf8'));
  for (const [name, s] of Object.entries(r)) console.log(`${name}: CPU avg ${s.cpuAvg.toFixed(0)}% max ${s.cpuMax.toFixed(0)}% (100% = one core), RSS avg ${s.rssAvgMb.toFixed(0)} MB max ${s.rssMaxMb.toFixed(0)} MB`);
}
