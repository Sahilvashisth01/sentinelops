import type { RangeKey } from '@/types';
import { cn } from '@/utils/cn';
import { Input } from '@/components/ui/input';

export interface RangeValue {
  range: RangeKey;
  from?: string;
  to?: string;
}

const OPTIONS: { key: RangeKey; label: string }[] = [
  { key: '1h', label: '1h' },
  { key: '24h', label: '24h' },
  { key: '7d', label: '7d' },
  { key: '30d', label: '30d' },
  { key: 'custom', label: 'Custom' },
];

export function rangeQuery(v: RangeValue) {
  if (v.range === 'custom' && v.from && v.to) return { range: 'custom', from: new Date(v.from).toISOString(), to: new Date(v.to).toISOString() };
  return { range: v.range === 'custom' ? '24h' : v.range };
}

export function RangePicker({ value, onChange }: { value: RangeValue; onChange: (v: RangeValue) => void }) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      <div className="inline-flex rounded-md border bg-card p-0.5" role="group" aria-label="Time range">
        {OPTIONS.map((o) => (
          <button
            key={o.key}
            type="button"
            onClick={() => onChange({ ...value, range: o.key })}
            className={cn('rounded px-2.5 py-1 text-xs font-medium transition-colors',
              value.range === o.key ? 'bg-secondary text-foreground' : 'text-muted-foreground hover:text-foreground')}
            aria-pressed={value.range === o.key}
          >
            {o.label}
          </button>
        ))}
      </div>
      {value.range === 'custom' && (
        <div className="flex items-center gap-1.5">
          <Input type="datetime-local" className="h-8 w-48 text-xs" value={value.from ?? ''} aria-label="From"
            onChange={(e) => onChange({ ...value, from: e.target.value })} />
          <span className="text-xs text-muted-foreground">to</span>
          <Input type="datetime-local" className="h-8 w-48 text-xs" value={value.to ?? ''} aria-label="To"
            onChange={(e) => onChange({ ...value, to: e.target.value })} />
        </div>
      )}
    </div>
  );
}
