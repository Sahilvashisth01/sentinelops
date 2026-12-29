import { formatDateTime, formatDateTimeFull, timeAgo } from '@/utils/format';

/**
 * A timestamp in the viewer's time zone, as a semantic <time> element whose hover title gives the full date,
 * time and zone (so short forms such as "3m ago" or "Dec 18, 10:41:07" are never ambiguous).
 */
export function When({ iso, relative = false, className }: { iso: string | null | undefined; relative?: boolean; className?: string }) {
  if (!iso) return <span className={className}>{relative ? 'never' : '—'}</span>;
  return (
    <time dateTime={iso} title={formatDateTimeFull(iso)} className={className}>
      {relative ? timeAgo(iso) : formatDateTime(iso)}
    </time>
  );
}
