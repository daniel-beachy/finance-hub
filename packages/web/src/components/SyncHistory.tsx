import type { SyncDay, SyncHistoryRow } from "../api.ts";
import { useGet } from "../lib/hooks.ts";
import { Card } from "./Shell.tsx";

/**
 * Has the daily sync been getting through? One row per bank, one cell per
 * day. Each state has its own glyph and a legend, so nothing rests on
 * colour alone; hovering a cell gives the day's runs and last error.
 */

const STATE: Record<SyncDay["status"], { label: string; glyph: string; cell: string }> = {
  ok: { label: "Synced", glyph: "✓", cell: "bg-series-1 text-white border-transparent" },
  recovered: { label: "Failed, then synced", glyph: "↻", cell: "border-series-1 text-series-1 bg-transparent" },
  error: { label: "Failed", glyph: "✕", cell: "bg-alert text-white border-transparent" },
  login_required: { label: "Needs sign-in", glyph: "!", cell: "bg-alert text-white border-transparent" },
  none: { label: "No sync", glyph: "", cell: "border-line bg-transparent" },
};

const weekday = (date: string) => new Date(`${date}T12:00:00`).toLocaleDateString(undefined, { weekday: "narrow" });
const dayLabel = (date: string) => new Date(`${date}T12:00:00`).toLocaleDateString(undefined, { month: "short", day: "numeric" });

function describe(name: string, d: SyncDay): string {
  const head = `${name}, ${dayLabel(d.date)}: ${STATE[d.status].label}`;
  if (d.runs === 0) return head;
  const runs = `${d.runs} run${d.runs === 1 ? "" : "s"}${d.failed ? `, ${d.failed} failed` : ""}, ${d.added} new`;
  return `${head}\n${runs}${d.last_error ? `\nLast error: ${d.last_error}` : ""}`;
}

export function SyncHistory({ days = 14 }: { days?: number }) {
  const rows = useGet<{ connections: SyncHistoryRow[] }>(`/api/sync-history?days=${days}`).data?.connections ?? [];
  if (rows.length === 0) return null;
  const dates = rows[0]!.days.map((d) => d.date);
  const used = new Set(rows.flatMap((r) => r.days.map((d) => d.status)));
  return (
    <Card title={<>Daily sync, last <span className="sm:hidden">{Math.min(days, 7)}</span><span className="hidden sm:inline">{days}</span> days</>} className="mt-4">
      <div className="overflow-x-auto px-4 pt-3 pb-3">
        <table className="border-separate border-spacing-[3px] text-[13px]">
          <thead>
            <tr>
              <th className="sr-only">Bank</th>
              {dates.map((date, i) => (
                <th key={date} scope="col" className={`w-6 text-center text-[11px] font-normal text-faint ${i < dates.length - 7 ? "hidden sm:table-cell" : ""}`} title={dayLabel(date)}>
                  {i === dates.length - 1 ? "Today" : weekday(date)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.connection_id}>
                <th scope="row" className="whitespace-nowrap pr-3 text-left font-normal">
                  {r.institution_name}
                </th>
                {r.days.map((d, i) => (
                  <td key={d.date} className={`p-0 ${i < r.days.length - 7 ? "hidden sm:table-cell" : ""}`}>
                    <span
                      role="img"
                      title={describe(r.institution_name, d)}
                      aria-label={describe(r.institution_name, d)}
                      className={`flex size-6 items-center justify-center rounded-[4px] border-2 text-[12px] leading-none font-semibold ${STATE[d.status].cell}`}
                    >
                      {STATE[d.status].glyph}
                    </span>
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
        <p className="mt-1 text-[11px] text-faint">
          <span className="hidden sm:inline">{dayLabel(dates[0]!)}</span>
          <span className="sm:hidden">{dayLabel(dates[Math.max(0, dates.length - 7)]!)}</span> to {dayLabel(dates[dates.length - 1]!)}. It runs at 6:30 AM and retries every hour until each bank gets through.
        </p>
        <ul className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted">
          {(Object.keys(STATE) as SyncDay["status"][])
            .filter((k) => used.has(k) || k === "ok")
            .map((k) => (
              <li key={k} className="flex items-center gap-1.5">
                <span className={`flex size-4 items-center justify-center rounded-[3px] border-2 text-[10px] leading-none font-semibold ${STATE[k].cell}`} aria-hidden="true">
                  {STATE[k].glyph}
                </span>
                {STATE[k].label}
              </li>
            ))}
        </ul>
      </div>
    </Card>
  );
}
