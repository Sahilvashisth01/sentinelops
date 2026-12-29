import {
  Area, AreaChart, Bar, BarChart, CartesianGrid, Cell, Legend, Line, LineChart, Pie, PieChart, ResponsiveContainer, Tooltip, XAxis, YAxis,
} from 'recharts';
import type { LatencyPoint, UptimePoint } from '@/types';
import { formatMs, formatTick } from '@/utils/format';

export const COLORS = {
  up: '#34c88a',
  degraded: '#f3aa3c',
  down: '#ef5a6f',
  paused: '#7b8796',
  pending: '#3fb4f0',
  primary: '#5b8def',
  p50: '#5b8def',
  p95: '#b38cf5',
  p99: '#ef5a6f',
  grid: 'rgba(148,163,184,0.12)',
  axis: 'rgba(148,163,184,0.7)',
};

const axisProps = { stroke: COLORS.axis, fontSize: 11, tickLine: false, axisLine: false } as const;

function ChartTooltip({ active, payload, label, bucket, formatter }: {
  active?: boolean; payload?: { name: string; value: number; color: string }[]; label?: string; bucket: number;
  formatter: (v: number) => string;
}) {
  if (!active || !payload?.length || !label) return null;
  return (
    <div className="rounded-md border bg-popover px-3 py-2 text-xs shadow-lg">
      <div className="mb-1 text-muted-foreground">{formatTick(label, bucket)}</div>
      {payload.map((p) => (
        <div key={p.name} className="flex items-center gap-2">
          <span className="h-2 w-2 rounded-full" style={{ background: p.color }} />
          <span className="text-muted-foreground">{p.name}</span>
          <span className="ml-auto font-medium tabular">{p.value === null || p.value === undefined ? '—' : formatter(p.value)}</span>
        </div>
      ))}
    </div>
  );
}

export function ChartEmpty({ height = 220, text = 'No data for this range yet' }: { height?: number; text?: string }) {
  return <div className="flex items-center justify-center rounded-md border border-dashed text-xs text-muted-foreground" style={{ height }}>{text}</div>;
}

export function UptimeChart({ data, bucket, height = 220 }: { data: UptimePoint[]; bucket: number; height?: number }) {
  if (!data.length) return <ChartEmpty height={height} />;
  const rows = data.map((d) => ({ t: d.t, uptime: d.uptime === null ? null : +(d.uptime * 100).toFixed(3) }));
  return (
    <ResponsiveContainer width="100%" height={height}>
      <AreaChart data={rows} margin={{ top: 8, right: 8, left: -12, bottom: 0 }}>
        <defs>
          <linearGradient id="uptimeFill" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor={COLORS.up} stopOpacity={0.35} />
            <stop offset="100%" stopColor={COLORS.up} stopOpacity={0} />
          </linearGradient>
        </defs>
        <CartesianGrid stroke={COLORS.grid} vertical={false} />
        <XAxis dataKey="t" tickFormatter={(v) => formatTick(v, bucket)} {...axisProps} minTickGap={32} />
        <YAxis domain={[(min: number) => Math.max(0, Math.floor(min - 2)), 100]} tickFormatter={(v) => `${v}%`} {...axisProps} width={48} />
        <Tooltip content={<ChartTooltip bucket={bucket} formatter={(v) => `${v.toFixed(2)}%`} />} />
        <Area type="monotone" dataKey="uptime" name="Uptime" stroke={COLORS.up} strokeWidth={1.8} fill="url(#uptimeFill)" connectNulls />
      </AreaChart>
    </ResponsiveContainer>
  );
}

export function ErrorRateChart({ data, bucket, height = 220 }: { data: UptimePoint[]; bucket: number; height?: number }) {
  if (!data.length) return <ChartEmpty height={height} />;
  const rows = data.map((d) => ({ t: d.t, failed: d.failed, degraded: d.degraded, ok: d.successful }));
  return (
    <ResponsiveContainer width="100%" height={height}>
      <BarChart data={rows} margin={{ top: 8, right: 8, left: -18, bottom: 0 }}>
        <CartesianGrid stroke={COLORS.grid} vertical={false} />
        <XAxis dataKey="t" tickFormatter={(v) => formatTick(v, bucket)} {...axisProps} minTickGap={32} />
        <YAxis allowDecimals={false} {...axisProps} width={40} />
        <Tooltip content={<ChartTooltip bucket={bucket} formatter={(v) => String(v)} />} cursor={{ fill: 'rgba(148,163,184,0.08)' }} />
        <Bar dataKey="ok" name="Successful" stackId="a" fill={COLORS.up} fillOpacity={0.55} />
        <Bar dataKey="degraded" name="Degraded" stackId="a" fill={COLORS.degraded} />
        <Bar dataKey="failed" name="Failed" stackId="a" fill={COLORS.down} radius={[2, 2, 0, 0]} />
      </BarChart>
    </ResponsiveContainer>
  );
}

export function LatencyChart({ data, bucket, height = 220, showPercentiles = true }: { data: LatencyPoint[]; bucket: number; height?: number; showPercentiles?: boolean }) {
  if (!data.length) return <ChartEmpty height={height} />;
  const dot = data.length <= 3 ? { r: 2.5 } : false; // single buckets would otherwise be invisible
  return (
    <ResponsiveContainer width="100%" height={height}>
      <LineChart data={data} margin={{ top: 8, right: 8, left: -8, bottom: 0 }}>
        <CartesianGrid stroke={COLORS.grid} vertical={false} />
        <XAxis dataKey="t" tickFormatter={(v) => formatTick(v, bucket)} {...axisProps} minTickGap={32} />
        <YAxis tickFormatter={(v) => `${v}ms`} {...axisProps} width={56} />
        <Tooltip content={<ChartTooltip bucket={bucket} formatter={formatMs} />} />
        {showPercentiles ? (
          <>
            <Line type="monotone" dataKey="p50" name="p50" stroke={COLORS.p50} strokeWidth={1.8} dot={dot} connectNulls />
            <Line type="monotone" dataKey="p95" name="p95" stroke={COLORS.p95} strokeWidth={1.5} dot={dot} connectNulls />
            <Line type="monotone" dataKey="p99" name="p99" stroke={COLORS.p99} strokeWidth={1.2} strokeDasharray="4 3" dot={dot} connectNulls />
            <Legend iconType="plainline" wrapperStyle={{ fontSize: 11 }} />
          </>
        ) : (
          <Line type="monotone" dataKey="avg" name="Average" stroke={COLORS.primary} strokeWidth={1.8} dot={dot} connectNulls />
        )}
      </LineChart>
    </ResponsiveContainer>
  );
}

export function CountBarChart({ data, bucket, color = COLORS.down, name = 'Incidents', height = 200 }: {
  data: { t: string; count: number }[]; bucket: number; color?: string; name?: string; height?: number;
}) {
  if (!data.length) return <ChartEmpty height={height} text="No incidents in this range" />;
  return (
    <ResponsiveContainer width="100%" height={height}>
      <BarChart data={data} margin={{ top: 8, right: 8, left: -18, bottom: 0 }}>
        <CartesianGrid stroke={COLORS.grid} vertical={false} />
        <XAxis dataKey="t" tickFormatter={(v) => formatTick(v, bucket)} {...axisProps} minTickGap={32} />
        <YAxis allowDecimals={false} {...axisProps} width={40} />
        <Tooltip content={<ChartTooltip bucket={bucket} formatter={(v) => String(v)} />} cursor={{ fill: 'rgba(148,163,184,0.08)' }} />
        <Bar dataKey="count" name={name} fill={color} radius={[3, 3, 0, 0]} maxBarSize={28} />
      </BarChart>
    </ResponsiveContainer>
  );
}

export function RecoveryChart({ data, bucket, height = 200 }: { data: { t: string; succeeded: number; failed: number }[]; bucket: number; height?: number }) {
  if (!data.length) return <ChartEmpty height={height} text="No recovery executions in this range" />;
  return (
    <ResponsiveContainer width="100%" height={height}>
      <BarChart data={data} margin={{ top: 8, right: 8, left: -18, bottom: 0 }}>
        <CartesianGrid stroke={COLORS.grid} vertical={false} />
        <XAxis dataKey="t" tickFormatter={(v) => formatTick(v, bucket)} {...axisProps} minTickGap={32} />
        <YAxis allowDecimals={false} {...axisProps} width={40} />
        <Tooltip content={<ChartTooltip bucket={bucket} formatter={(v) => String(v)} />} cursor={{ fill: 'rgba(148,163,184,0.08)' }} />
        <Bar dataKey="succeeded" name="Succeeded" stackId="r" fill={COLORS.up} maxBarSize={28} />
        <Bar dataKey="failed" name="Failed / escalated" stackId="r" fill={COLORS.down} radius={[3, 3, 0, 0]} maxBarSize={28} />
      </BarChart>
    </ResponsiveContainer>
  );
}

export function DonutChart({ data, height = 180 }: { data: { name: string; value: number; color: string }[]; height?: number }) {
  const total = data.reduce((s, d) => s + d.value, 0);
  if (!total) return <ChartEmpty height={height} text="No data" />;
  return (
    <div className="flex items-center gap-6">
      <div style={{ width: height, height }}>
        <ResponsiveContainer>
          <PieChart>
            <Pie data={data.filter((d) => d.value > 0)} dataKey="value" nameKey="name" innerRadius="62%" outerRadius="92%" paddingAngle={2} stroke="none" isAnimationActive={false}>
              {data.filter((d) => d.value > 0).map((d) => <Cell key={d.name} fill={d.color} />)}
            </Pie>
          </PieChart>
        </ResponsiveContainer>
      </div>
      <ul className="space-y-1.5 text-sm">
        {data.map((d) => (
          <li key={d.name} className="flex items-center gap-2">
            <span className="h-2.5 w-2.5 rounded-sm" style={{ background: d.color }} />
            <span className="text-muted-foreground">{d.name}</span>
            <span className="ml-4 font-medium tabular">{d.value}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}
