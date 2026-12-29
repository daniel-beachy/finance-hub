import { Component, type ReactNode, useEffect, useState } from "react";
import { NavLink, useLocation } from "react-router";
import { DEMO, type ReviewCounts } from "../api.ts";
import { useGet } from "../lib/hooks.ts";
import { BankIcon, ChartPieIcon, CompassIcon, DocumentIcon, EyeIcon, EyeOffIcon, HomeIcon, InboxIcon, ListIcon, MoonIcon, PieIcon, RepeatIcon, RuleIcon, SparkIcon, SunIcon, TrendIcon, WalletIcon } from "./icons.tsx";
import { UndoToast } from "./rules.tsx";

const NAV = [
  { to: "/", label: "Home", short: "Home", icon: HomeIcon },
  // On a phone the Advisor is in the More sheet; Home links to it.
  { to: "/advisor", label: "Advisor", short: "Advisor", icon: SparkIcon, more: true },
  { to: "/transactions", label: "Transactions", short: "Activity", icon: ListIcon },
  { to: "/review", label: "Review", short: "Review", icon: InboxIcon },
  { to: "/spending", label: "Spending", short: "Spending", icon: PieIcon },
  // On a phone, pages marked `more` are in the More sheet; the tab bar has room for five.
  { to: "/budget", label: "Budget", short: "Budget", icon: WalletIcon, more: true },
  { to: "/recurring", label: "Recurring", short: "Recurring", icon: RepeatIcon, more: true },
  { to: "/net-worth", label: "Net worth", short: "Worth", icon: TrendIcon },
  { to: "/investments", label: "Investments", short: "Invest", icon: ChartPieIcon, more: true },
  { to: "/plan", label: "Plan", short: "Plan", icon: CompassIcon, more: true },
  { to: "/documents", label: "Documents", short: "Docs", icon: DocumentIcon, more: true },
  { to: "/accounts", label: "Accounts", short: "Accounts", icon: BankIcon, more: true },
  { to: "/rules", label: "Rules", short: "Rules", icon: RuleIcon, more: true },
] as const;

const MORE = NAV.filter((n) => "more" in n);

function MoreIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
      <circle cx="3" cy="8" r="1.4" />
      <circle cx="8" cy="8" r="1.4" />
      <circle cx="13" cy="8" r="1.4" />
    </svg>
  );
}

function useTheme(): [string, () => void] {
  const [theme, setTheme] = useState(() => document.documentElement.dataset.theme ?? "dark");
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    try {
      localStorage.setItem("fh-theme", theme);
    } catch {
      // Private browsing: the choice just lasts for this visit.
    }
  }, [theme]);
  return [theme, () => setTheme((t) => (t === "dark" ? "light" : "dark"))];
}

/** Pages whose figures privacy mode hides: what someone looking over Dan's shoulder shouldn't see. */
const PRIVATE_PATHS = ["/net-worth", "/investments", "/plan", "/accounts", "/documents"];

/**
 * Privacy mode blurs net worth, balances, investments and the plan, so the hub can be shown to
 * someone. Spending (all but the full-pay chart), transactions, budget and Review stay as they are. Remembered on this device.
 */
function usePrivacy(): [boolean, () => void] {
  const [on, setOn] = useState(() => document.documentElement.dataset.private === "on");
  useEffect(() => {
    if (on) document.documentElement.dataset.private = "on";
    else delete document.documentElement.dataset.private;
    try {
      localStorage.setItem("fh-private", on ? "on" : "off");
    } catch {
      // Private browsing: the choice just lasts for this visit.
    }
  }, [on]);
  return [on, () => setOn((v) => !v)];
}

function PrivacyButton({ on, toggle, className }: { on: boolean; toggle: () => void; className: string }) {
  return (
    <button
      type="button"
      onClick={toggle}
      className={className}
      aria-pressed={on}
      aria-label={on ? "Show balances" : "Hide balances"}
      title={on ? "Show balances" : "Hide balances (privacy mode)"}
    >
      {on ? <EyeOffIcon /> : <EyeIcon />}
    </button>
  );
}

export function Shell({ children }: { children: ReactNode }) {
  const [theme, toggleTheme] = useTheme();
  const [hidden, togglePrivacy] = usePrivacy();
  const waiting = useGet<{ counts: ReviewCounts }>("/api/review?tab=flagged").data?.counts.all ?? 0;
  const urgent = useGet<{ needs_you: { priority: string }[] }>("/api/advisor").data?.needs_you.filter((i) => i.priority === "urgent").length ?? 0;
  const [more, setMore] = useState(false);
  const { pathname } = useLocation();
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new page closes the sheet
  useEffect(() => setMore(false), [pathname]);
  const inMore = MORE.some((n) => pathname.startsWith(n.to));

  return (
    <div className="min-h-dvh md:pl-52">
      {/* Desktop: a fixed rail. */}
      <aside className="fh-rail fixed inset-y-0 left-0 hidden w-52 flex-col border-r border-line bg-panel md:flex">
        <div className="px-5 pt-6 pb-5">
          <div className="font-serif text-[19px] leading-none tracking-tight">Finance Hub</div>
          <div className="mt-1.5 text-xs text-faint">{DEMO ? "Demo household" : "Your ledger"}</div>
        </div>
        <nav className="flex flex-1 flex-col gap-0.5 px-2.5" aria-label="Main">
          {NAV.map(({ to, label, icon: Icon }) => (
            <NavLink
              key={to}
              to={to}
              end={to === "/"}
              className={({ isActive }) =>
                `flex items-center gap-2.5 rounded-md px-2.5 py-1.5 text-[13.5px] ${
                  isActive ? "bg-accent-wash font-medium text-accent" : "text-muted hover:bg-raised hover:text-ink"
                }`
              }
            >
              <Icon />
              <span className="flex-1">{label}</span>
              {to === "/review" && waiting > 0 && (
                <span className="num rounded-full bg-accent px-1.5 text-[11px] font-semibold leading-[18px] text-accent-ink">
                  {waiting}
                </span>
              )}
              {to === "/advisor" && urgent > 0 && (
                <span className="num rounded-full bg-alert px-1.5 text-[11px] font-semibold leading-[18px] text-white" title={`${urgent} urgent`}>
                  {urgent}
                </span>
              )}
            </NavLink>
          ))}
        </nav>
        <div className="flex items-center gap-1 border-t border-line p-2.5">
          <button
            type="button"
            onClick={toggleTheme}
            className="flex flex-1 items-center gap-2.5 rounded-md px-2.5 py-1.5 text-[13px] text-muted hover:bg-raised hover:text-ink"
          >
            {theme === "dark" ? <SunIcon /> : <MoonIcon />}
            {theme === "dark" ? "Light mode" : "Dark mode"}
          </button>
          <PrivacyButton
            on={hidden}
            toggle={togglePrivacy}
            className={`rounded-md p-1.5 hover:bg-raised hover:text-ink ${hidden ? "text-accent" : "text-faint"}`}
          />
        </div>
      </aside>

      {/* Phone: a slim header and a tab bar. */}
      <header className="fh-top flex items-center justify-between border-b border-line bg-panel px-4 py-2.5 md:hidden">
        <div className="font-serif text-[17px] tracking-tight">Finance Hub</div>
        <div className="-mr-1.5 flex items-center">
          <PrivacyButton on={hidden} toggle={togglePrivacy} className={`rounded-md p-1.5 ${hidden ? "text-accent" : "text-faint"}`} />
          <button type="button" onClick={toggleTheme} className="rounded-md p-1.5 text-muted" aria-label="Switch theme">
            {theme === "dark" ? <SunIcon /> : <MoonIcon />}
          </button>
        </div>
      </header>

      {DEMO && (
        <div className="border-b border-line bg-accent-wash px-4 py-1.5 text-center text-[12.5px] text-ink md:px-8">
          Demo data. Nothing here is real.{" "}
          <a className="underline underline-offset-2" href="https://github.com/daniel-beachy/finance-hub">
            Source
          </a>
          {" · "}
          <a className="underline underline-offset-2" href="https://daniel-beachy.github.io/">
            Portfolio
          </a>
        </div>
      )}

      <main className={`fh-main ${PRIVATE_PATHS.some((p) => pathname.startsWith(p)) ? "fh-private" : ""} mx-auto max-w-[1080px] px-4 pt-5 pb-24 md:px-8 md:pt-8 md:pb-12`}>
        <PageGuard key={pathname}>{children}</PageGuard>
      </main>

      <UndoToast />

      <nav
        className="fixed inset-x-0 bottom-0 z-30 flex border-t border-line bg-panel pb-[env(safe-area-inset-bottom)] md:hidden"
        aria-label="Main"
      >
        {NAV.filter((n) => !("more" in n)).map(({ to, short, icon: Icon }) => (
          <NavLink
            key={to}
            to={to}
            end={to === "/"}
            className={({ isActive }) =>
              `relative flex flex-1 flex-col items-center gap-0.5 pt-2 pb-1.5 text-[10px] ${isActive && !more ? "text-accent" : "text-muted"}`
            }
          >
            <Icon />
            {short}
            {to === "/review" && waiting > 0 && (
              <span className="absolute top-1 left-1/2 ml-1.5 h-2 w-2 rounded-full bg-accent" aria-hidden="true" />
            )}
          </NavLink>
        ))}
        <button
          type="button"
          aria-expanded={more}
          aria-controls="more-sheet"
          onClick={() => setMore((m) => !m)}
          className={`flex flex-1 flex-col items-center gap-0.5 pt-2 pb-1.5 text-[10px] ${more || inMore ? "text-accent" : "text-muted"}`}
        >
          <MoreIcon />
          More
        </button>
      </nav>

      {more && (
        <>
          <button type="button" aria-label="Close menu" className="fixed inset-0 z-20 bg-black/30 md:hidden" onClick={() => setMore(false)} />
          <div
            id="more-sheet"
            className="fixed inset-x-0 bottom-[calc(49px+env(safe-area-inset-bottom))] z-30 rounded-t-xl border-t border-line bg-panel px-2 pt-2 pb-2 md:hidden"
          >
            <nav className="grid grid-cols-2 gap-0.5" aria-label="More pages">
              {MORE.map(({ to, label, icon: Icon }) => (
                <NavLink
                  key={to}
                  to={to}
                  className={({ isActive }) =>
                    `flex items-center gap-2.5 rounded-md px-3 py-2.5 text-[14px] ${isActive ? "bg-accent-wash font-medium text-accent" : "text-ink hover:bg-raised"}`
                  }
                >
                  <Icon />
                  {label}
                </NavLink>
              ))}
              <button type="button" onClick={toggleTheme} className="flex items-center gap-2.5 rounded-md px-3 py-2.5 text-left text-[14px] text-ink hover:bg-raised">
                {theme === "dark" ? <SunIcon /> : <MoonIcon />}
                {theme === "dark" ? "Light mode" : "Dark mode"}
              </button>
            </nav>
          </div>
        </>
      )}
    </div>
  );
}

/** A page that breaks says so in its place, and the menu still works. */
class PageGuard extends Component<{ children: ReactNode }, { error: Error | null }> {
  state = { error: null };
  static getDerivedStateFromError(error: Error) {
    return { error };
  }
  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div role="alert">
        <PageHeader title="This page broke" sub="Something on it went wrong. Nothing you saved is lost, and the other pages still work." />
        <button type="button" className="btn" onClick={() => this.setState({ error: null })}>
          Try again
        </button>
      </div>
    );
  }
}

export function PageHeader({ title, sub, children }: { title: string; sub?: ReactNode; children?: ReactNode }) {
  return (
    <div className="mb-5 flex flex-wrap items-end justify-between gap-x-4 gap-y-2">
      <div>
        <h1 className="font-serif text-[26px] leading-tight tracking-tight">{title}</h1>
        {sub && <p className="mt-0.5 text-[13px] text-muted">{sub}</p>}
      </div>
      {children && <div className="flex flex-wrap items-center gap-2">{children}</div>}
    </div>
  );
}

export function Card({ title, action, children, className = "" }: { title?: ReactNode; action?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={`card ${className}`}>
      {title && (
        <div className="flex items-center justify-between gap-3 px-4 pt-3.5">
          <h2 className="eyebrow">{title}</h2>
          {action && <div className="text-xs text-muted">{action}</div>}
        </div>
      )}
      {children}
    </section>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return <p className="px-4 py-8 text-center text-[13px] text-muted">{children}</p>;
}

export function ErrorNote({ error }: { error: unknown }) {
  return (
    <p role="alert" className="rounded-md border border-alert bg-alert-wash px-3 py-2 text-[13px]">
      {error instanceof Error ? error.message : "Something went wrong."}
    </p>
  );
}
