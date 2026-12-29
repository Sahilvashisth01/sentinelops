// Samples CPU% and RSS of named processes from /proc once a second until SIGTERM, then writes a JSON summary.
// Usage: node sample.mjs out.json name=pid|name=comm:<process name> ...   (CPU% is per core: 200% = two cores busy)
// comm:<name> sums every process with that command name (PostgreSQL runs one process per connection).
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
const [out, ...pairs] = process.argv.slice(2);
const procs = pairs.map((p) => { const [name, pid] = p.split('='); return { name, pid, last: null, cpu: [], rss: [] }; });
const HZ = 100;
const one = (pid) => {
  const f = readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1].split(' ');
  return { ticks: Number(f[11]) + Number(f[12]), rss: Number(f[21]) * 4096 };
};
const pidsOf = (comm) => readdirSync('/proc').filter((d) => /^\d+$/.test(d)).filter((d) => { try { return readFileSync(`/proc/${d}/comm`, 'utf8').trim() === comm; } catch { return false; } });
// For comm groups, CPU is measured per pid between samples (processes come and go).
const read = (p) => {
  if (!p.pid.startsWith('comm:')) return { ...one(p.pid), t: Date.now() };
  const per = {};
  let rss = 0;
  for (const pid of pidsOf(p.pid.slice(5))) { try { const o = one(pid); per[pid] = o.ticks; rss += o.rss; } catch { /* gone */ } }
  let ticks = 0;
  for (const [pid, t] of Object.entries(per)) ticks += t - (p.lastPer?.[pid] ?? t);
  p.lastPer = per;
  p.acc = (p.acc ?? 0) + ticks;
  return { ticks: p.acc, rss, t: Date.now() };
};
const timer = setInterval(() => {
  for (const p of procs) {
    try {
      const now = read(p);
      if (p.last) p.cpu.push(((now.ticks - p.last.ticks) / HZ) / ((now.t - p.last.t) / 1000) * 100);
      p.rss.push(now.rss / 1048576);
      p.last = now;
    } catch { /* process gone */ }
  }
}, 1000);
const avg = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0);
process.on('SIGTERM', () => {
  clearInterval(timer);
  writeFileSync(out, JSON.stringify(Object.fromEntries(procs.map((p) => [p.name, { cpuAvg: avg(p.cpu), cpuMax: Math.max(0, ...p.cpu), rssAvgMb: avg(p.rss), rssMaxMb: Math.max(0, ...p.rss), samples: p.cpu.length }]))));
  process.exit(0);
});
