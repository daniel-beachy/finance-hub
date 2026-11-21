import { useState } from "react";
import { Link } from "react-router";
import type { AccountView, NetWorthAccount, NetWorthData, Snapshot } from "../api.ts";
import { LineChart } from "../components/charts.tsx";
import { Card, Empty, ErrorNote, PageHeader } from "../components/Shell.tsx";
import { AmountForm, parseDollars, TAX_TREATMENT_OPTIONS } from "../components/wealth.tsx";
import { money, shortDate, txLink } from "../lib/format.ts";
import { useEdit, useGet } from "../lib/hooks.ts";

const RANGES = [
  { label: "6M", months: 6 },
  { label: "1Y", months: 12 },
  { label: "2Y", months: 24 },
  { label: "5Y", months: 60 },
  { label: "All", months: 240 },
];

const BUCKET_ORDER = ["cash", "taxable", "roth", "traditional", "hsa", "property", "vehicles", "other", "credit", "loans"];

type Row = AccountView & Partial<Pick<NetWorthAccount, "bucket" | "stale">>;

export function NetWorth() {
  const [months, setMonths] = useState(24);
  const { data, error } = useGet<NetWorthData>(`/api/net-worth?months=${months}`);
  if (error) return <ErrorNote error={error} />;
  if (!data) return null;

  const { history, breakdown, today, equity, snapshots } = data;
  const first = history[0];
  const change = first ? breakdown.net_cents - first.net_cents : 0;
  const firstLive = history.find((p) => p.source === "live");
  const fromSnapshots = history.filter((p) => p.source === "snapshot").length;
  const point = (date: string) =>
    new Date(`${date}T12:00:00`).toLocaleDateString("en-US", date === today ? { month: "short", day: "numeric" } : { month: "short", year: "2-digit" });

  const meta = new Map(breakdown.accounts.map((a) => [a.id, a]));
  const rows: Row[] = data.accounts.map((a) => ({ ...a, bucket: meta.get(a.id)?.bucket, stale: meta.get(a.id)?.stale }));
  const counted = rows.filter((r) => r.bucket);
  const left = rows.filter((r) => !r.bucket);
  const stale = counted.filter((r) => r.stale);
  const assets = breakdown.buckets.filter((b) => b.cents >= 0 && b.bucket !== "credit" && b.bucket !== "loans");
  const debts = breakdown.buckets.filter((b) => !assets.includes(b));

  return (
    <>
      <PageHeader title="Net worth" sub={`As of ${shortDate(today)}`}>
        <div className="flex rounded-[7px] border border-line bg-panel p-0.5 text-[13px]">
          {RANGES.map((r) => (
            <button
              key={r.label}
              type="button"
              aria-pressed={months === r.months}
              className={`num cursor-pointer rounded-[5px] px-2.5 py-0.5 ${months === r.months ? "bg-accent-wash font-medium text-accent" : "text-muted"}`}
              onClick={() => setMonths(r.months)}
            >
              {r.label}
            </button>
          ))}
        </div>
      </PageHeader>

      {stale.length > 0 && (
        <p className="mb-4 rounded-md border border-line bg-raised px-3 py-2 text-[13px]">
          {stale.length === 1 ? `${stale[0]!.name} hasn't` : `${stale.length} manual accounts haven't`} been updated in over a quarter. Open {stale.length === 1 ? "it" : "them"} below to enter
          today's value.
        </p>
      )}

      <Card>
        <div className="flex flex-wrap items-end justify-between gap-x-8 gap-y-2 px-4 pt-4">
          <div>
            <div className="num font-serif text-[38px] leading-none tracking-tight">{money(breakdown.net_cents, { whole: true })}</div>
            {first && history.length > 1 && (
              <p className="mt-1.5 text-[13px] text-muted">
                <span className="num text-ink">{money(change, { whole: true, plus: true })}</span> since {shortDate(first.date, today)}
              </p>
            )}
          </div>
          <dl className="flex gap-8 text-[13px]">
            <div>
              <dt className="eyebrow">Assets</dt>
              <dd className="num mt-0.5 text-[17px]">{money(breakdown.assets_cents, { whole: true })}</dd>
            </div>
            <div>
              <dt className="eyebrow">Debts</dt>
              <dd className="num mt-0.5 text-[17px]">{money(-breakdown.liabilities_cents, { whole: true })}</dd>
            </div>
          </dl>
        </div>
        <div className="px-2 pt-4 pb-3 md:px-4">
          {history.length > 1 ? (
            <LineChart points={history.map((p) => ({ label: point(p.date), value: p.net_cents, t: Date.parse(`${p.date}T12:00:00`) }))} height={240} />
          ) : (
            <Empty>The chart fills in as balances are recorded over time.</Empty>
          )}
          {fromSnapshots > 0 && firstLive && (
            <p className="px-2 text-xs text-muted">Before {shortDate(firstLive.date, today)} the line uses recorded quarterly snapshots; after, the accounts' own balances.</p>
          )}
        </div>
      </Card>

      <div className="mt-4 grid items-start gap-4 md:grid-cols-2">
        <Card title="Where it is">
          <ul className="pt-1.5 pb-2">
            {assets.map((b) => (
              <li key={b.bucket} className="flex items-baseline justify-between gap-3 px-4 py-1 text-[13px]">
                <span>{b.label}</span>
                <span className="num">{money(b.cents, { whole: true })}</span>
              </li>
            ))}
            {debts.length > 0 && <li className="mx-4 my-1 border-t border-line-soft" />}
            {debts.map((b) => (
              <li key={b.bucket} className="flex items-baseline justify-between gap-3 px-4 py-1 text-[13px]">
                <span>{b.label}</span>
                <span className="num">{money(b.cents, { whole: true })}</span>
              </li>
            ))}
          </ul>
        </Card>
        <Card title="Not counted">
          <ul className="pt-1.5 pb-2 text-[13px]">
            <li className="flex items-baseline justify-between gap-3 px-4 py-1">
              <Link to="/investments" className="underline decoration-line underline-offset-2">
                Unvested RSUs
              </Link>
              <span className="num">{money(equity.unvested_cents, { whole: true })}</span>
            </li>
            {left.map((a) => (
              <li key={a.id} className="flex items-baseline justify-between gap-3 px-4 py-1 text-muted">
                <span className="min-w-0 truncate">{a.name}</span>
                <span className="num">{money(a.current_cents)}</span>
              </li>
            ))}
          </ul>
          <p className="px-4 pb-3 text-xs text-muted">Unvested shares aren't yours yet, so they stay out of the total. Accounts you leave out are listed here.</p>
        </Card>
      </div>

      <Accounts rows={[...counted, ...left]} today={today} />
      <Snapshots snapshots={snapshots} today={today} />
    </>
  );
}

function Accounts({ rows, today }: { rows: Row[]; today: string }) {
  const [open, setOpen] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const sorted = [...rows].sort(
    (a, b) => (a.bucket ? BUCKET_ORDER.indexOf(a.bucket) : 99) - (b.bucket ? BUCKET_ORDER.indexOf(b.bucket) : 99) || a.name.localeCompare(b.name),
  );
  return (
    <Card title="Accounts" className="mt-4" action={`${rows.length}`}>
      <ul className="pt-1 pb-1">
        {sorted.map((a) => (
          <li key={a.id} className="border-b border-line-soft last:border-0">
            <button
              type="button"
              className="flex w-full cursor-pointer items-baseline gap-3 px-4 py-1.5 text-left hover:bg-raised"
              aria-expanded={open === a.id}
              onClick={() => setOpen(open === a.id ? null : a.id)}
            >
              <span className="min-w-0 flex-1 truncate text-[13.5px]">
                {a.name}
                {a.mask && <span className="text-faint"> ··{a.mask}</span>}
                <span className="ml-2 text-xs text-muted">
                  {a.owner_name}
                  {a.feed === "manual" && " · entered by hand"}
                  {a.type === "investment" && ` · ${TAX_TREATMENT_OPTIONS.find(([k]) => k === a.tax_treatment)?.[1] ?? a.tax_treatment}`}
                </span>
                {a.stale && <span className="chip ml-2">Update</span>}
                {!a.include_in_net_worth && <span className="chip ml-2">Not counted</span>}
              </span>
              <span className="num shrink-0 text-[13.5px]">{money(a.current_cents)}</span>
            </button>
            {open === a.id && <AccountSettings account={a} today={today} />}
          </li>
        ))}
      </ul>
      <div className="border-t border-line-soft px-4 py-2.5">
        {adding ? (
          <ManualAccountForm today={today} onDone={() => setAdding(false)} />
        ) : (
          <button type="button" className="btn" onClick={() => setAdding(true)}>
            Add a home, car, loan or other account
          </button>
        )}
      </div>
    </Card>
  );
}

function AccountSettings({ account: a, today }: { account: Row; today: string }) {
  const edit = useEdit();
  const [balance, setBalance] = useState(false);
  const [owner, setOwner] = useState(a.owner_name);
  const patch = (body: Record<string, unknown>, message: string) => edit.mutate({ path: `/api/accounts/${a.id}`, method: "PATCH", body, message });
  return (
    <div className="grid gap-2.5 bg-raised px-4 pt-2 pb-3 text-[13px]">
      <p className="text-xs text-muted">
        {a.balance_as_of ? `Balance as of ${shortDate(a.balance_as_of, today)}` : "No balance yet"}
        {a.transaction_count > 0 && (
          <>
            {" · "}
            <Link className="underline decoration-line underline-offset-2" to={txLink({ account_id: a.id })}>
              {a.transaction_count} transactions
            </Link>
          </>
        )}
      </p>

      {a.feed === "manual" &&
        (balance ? (
          <AmountForm
            initial={a.current_cents}
            label={`New balance for ${a.name}`}
            busy={edit.isPending}
            withDate
            today={today}
            onCancel={() => setBalance(false)}
            onSave={(cents, asOf) =>
              edit.mutate(
                { path: `/api/accounts/${a.id}/balance`, body: { balance_cents: cents, as_of: asOf }, message: `${a.name} balance saved` },
                { onSuccess: () => setBalance(false) },
              )
            }
          />
        ) : (
          <div>
            <button type="button" className="btn btn-primary" onClick={() => setBalance(true)}>
              {a.type === "loan" || a.type === "credit" ? "Update what's owed" : "Update value"}
            </button>
          </div>
        ))}

      <div className="flex flex-wrap items-center gap-x-5 gap-y-2">
        {a.type === "investment" && (
          <label className="flex items-center gap-2">
            <span className="text-muted">Tax treatment</span>
            <select
              className="field"
              value={a.tax_treatment}
              onChange={(e) => patch({ tax_treatment: e.target.value }, `${a.name} set to ${TAX_TREATMENT_OPTIONS.find(([k]) => k === e.target.value)?.[1]}`)}
            >
              {TAX_TREATMENT_OPTIONS.map(([k, label]) => (
                <option key={k} value={k}>
                  {label}
                </option>
              ))}
            </select>
          </label>
        )}
        <form
          className="flex items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (owner.trim() && owner.trim() !== a.owner_name) patch({ owner_name: owner.trim() }, `${a.name} belongs to ${owner.trim()}`);
          }}
        >
          <label className="flex items-center gap-2">
            <span className="text-muted">Owner</span>
            <input className="field w-32" value={owner} onChange={(e) => setOwner(e.target.value)} />
          </label>
          {owner.trim() !== a.owner_name && (
            <button type="submit" className="btn">
              Save
            </button>
          )}
        </form>
        <label className="flex items-center gap-2">
          <input
            type="checkbox"
            checked={!!a.include_in_net_worth}
            onChange={(e) => patch({ include_in_net_worth: e.target.checked }, e.target.checked ? `${a.name} counted in net worth` : `${a.name} left out of net worth`)}
          />
          Count in net worth
        </label>
        {a.feed === "manual" && (
          <button type="button" className="btn" onClick={() => patch({ closed: true }, `${a.name} closed`)}>
            Close account
          </button>
        )}
      </div>
      {edit.error && <ErrorNote error={edit.error} />}
    </div>
  );
}

const MANUAL_KINDS: { key: string; label: string; type: string; subtype: string | null }[] = [
  { key: "home", label: "Home", type: "property", subtype: "home" },
  { key: "vehicle", label: "Vehicle", type: "property", subtype: "vehicle" },
  { key: "mortgage", label: "Mortgage", type: "loan", subtype: "mortgage" },
  { key: "auto", label: "Car loan", type: "loan", subtype: "auto" },
  { key: "student", label: "Student loan", type: "loan", subtype: "student" },
  { key: "investment", label: "Investment account", type: "investment", subtype: null },
  { key: "cash", label: "Cash account", type: "depository", subtype: null },
  { key: "other", label: "Other asset", type: "other", subtype: null },
];

function ManualAccountForm({ today, onDone }: { today: string; onDone: () => void }) {
  const edit = useEdit();
  const [kind, setKind] = useState("home");
  const [name, setName] = useState("");
  const [amount, setAmount] = useState("");
  const [treatment, setTreatment] = useState("taxable");
  const k = MANUAL_KINDS.find((m) => m.key === kind)!;
  const cents = parseDollars(amount);
  const valid = name.trim() && cents !== null;
  return (
    <form
      className="grid gap-2 text-[13px]"
      onSubmit={(e) => {
        e.preventDefault();
        if (!valid) return;
        edit.mutate(
          {
            path: "/api/accounts/manual",
            body: { name: name.trim(), type: k.type, subtype: k.subtype, balance_cents: cents, as_of: today, ...(k.type === "investment" ? { tax_treatment: treatment } : {}) },
            message: `${name.trim()} added`,
          },
          { onSuccess: onDone },
        );
      }}
    >
      <div className="flex flex-wrap items-center gap-2">
        <select className="field" value={kind} aria-label="Kind of account" onChange={(e) => setKind(e.target.value)}>
          {MANUAL_KINDS.map((m) => (
            <option key={m.key} value={m.key}>
              {m.label}
            </option>
          ))}
        </select>
        <input className="field min-w-0 flex-1" placeholder="Name, e.g. 2019 Outback" aria-label="Name" value={name} onChange={(e) => setName(e.target.value)} />
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-muted">{k.type === "loan" ? "Owed today" : "Worth today"}</span>
        <span className="relative">
          <span className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-muted">$</span>
          <input className="field num w-32 !pl-5" inputMode="decimal" aria-label="Amount" value={amount} onChange={(e) => setAmount(e.target.value)} />
        </span>
        {k.type === "investment" && (
          <select className="field" value={treatment} aria-label="Tax treatment" onChange={(e) => setTreatment(e.target.value)}>
            {TAX_TREATMENT_OPTIONS.map(([key, label]) => (
              <option key={key} value={key}>
                {label}
              </option>
            ))}
          </select>
        )}
      </div>
      {edit.error && <ErrorNote error={edit.error} />}
      <div className="flex gap-2">
        <button type="submit" className="btn btn-primary" disabled={!valid || edit.isPending}>
          Add account
        </button>
        <button type="button" className="btn" onClick={onDone}>
          Cancel
        </button>
      </div>
    </form>
  );
}

function Snapshots({ snapshots, today }: { snapshots: Snapshot[]; today: string }) {
  const [show, setShow] = useState(false);
  const edit = useEdit();
  if (snapshots.length === 0) return null;
  const recent = [...snapshots].reverse();
  return (
    <Card
      title="Quarterly snapshots"
      className="mt-4"
      action={
        <button type="button" className="cursor-pointer underline decoration-line underline-offset-2" aria-expanded={show} onClick={() => setShow(!show)}>
          {show ? "Hide" : `Show ${snapshots.length}`}
        </button>
      }
    >
      <p className="px-4 pt-1 pb-2 text-xs text-muted">
        One a quarter: recorded by Finance Hub at each quarter's end, or brought in from your own records for the years before.
      </p>
      {show && (
        <table className="mb-2 w-full text-[13px]">
          <thead>
            <tr className="text-left text-xs text-muted">
              <th className="px-4 py-1 font-normal">Date</th>
              <th className="py-1 font-normal">From</th>
              <th className="py-1 text-right font-normal">Net worth</th>
              <th className="px-4 py-1" />
            </tr>
          </thead>
          <tbody>
            {recent.map((s) => (
              <tr key={s.date} className="border-t border-line-soft" title={s.buckets.map((b) => `${b.label}: ${money(b.cents, { whole: true })}`).join("\n")}>
                <td className="num px-4 py-1">{shortDate(s.date, today)}</td>
                <td className="py-1 text-xs text-muted">{s.source === "close" ? "Quarter close" : (s.note ?? "Imported")}</td>
                <td className="num py-1 text-right">{money(s.net_cents, { whole: true })}</td>
                <td className="px-4 py-1 text-right">
                  <button
                    type="button"
                    className="cursor-pointer text-xs text-muted hover:text-ink"
                    aria-label={`Delete the ${s.date} snapshot`}
                    onClick={() => edit.mutate({ path: `/api/net-worth/snapshots/${s.date}`, method: "DELETE", message: `${shortDate(s.date)} snapshot deleted` })}
                  >
                    Delete
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Card>
  );
}
