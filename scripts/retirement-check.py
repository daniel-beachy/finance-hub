#!/usr/bin/env python3
"""A second opinion on the retirement math.

Works out the hub's retirement projection, its simulation and its Social
Security estimate again, from the description in docs/PLAN.md, and compares
the two on 12 made-up households. Written without reading the engine, so the
two can only agree by both being right (or by both following a plan that is
wrong, which is what docs/reviews/retirement-math.md looks at next).

Standard library only. Yearly tax comes from the hub's own
`retirementYearTaxCents`, through a small Node process: tax is out of scope.

    python3 scripts/retirement-check.py            # prints the tables
    python3 scripts/retirement-check.py --runs 2000

Needs Node 26 (`node` on PATH, or set NODE). About a minute on four cores.
"""

import argparse
import array
import json
import math
import os
import random
import subprocess
import sys
from concurrent.futures import ProcessPoolExecutor

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
ACCOUNTS = ("taxable", "traditional", "roth", "hsa")

# ---------------------------------------------------------------------------
# The hub, over a pipe: JSON questions, and yearly tax for many runs at once.

NODE = r"""
import { readSync, writeSync } from "node:fs";
const hub = await import(process.argv[1]);
const params = new Map();
function read(n) {
  const buf = Buffer.alloc(n);
  for (let got = 0; got < n; ) {
    const k = readSync(0, buf, got, n - got);
    if (k === 0) process.exit(0);
    got += k;
  }
  return buf;
}
function write(buf) { for (let put = 0; put < buf.length; ) put += writeSync(1, buf, put); }
for (;;) {
  const head = JSON.parse(read(read(4).readUInt32LE(0)).toString());
  if (head.op === "tax") {
    if (!params.has(head.year)) params.set(head.year, hub.taxParams(head.year));
    const p = params.get(head.year);
    const body = read(head.n * 16), out = Buffer.alloc(head.n * 8);
    for (let i = 0; i < head.n; i++) {
      out.writeDoubleLE(hub.retirementYearTaxCents(p, head.status, {
        age: head.age, socialSecurityCents: head.ss,
        traditionalCents: Math.round(body.readDoubleLE(i * 16)), realizedGainCents: Math.round(body.readDoubleLE(i * 16 + 8)),
      }), i * 8);
    }
    write(out);
  } else {
    const answer = Buffer.from(JSON.stringify(typeof hub[head.op] === "function" ? hub[head.op](...head.args) : hub[head.op]));
    const size = Buffer.alloc(4); size.writeUInt32LE(answer.length); write(Buffer.concat([size, answer]));
  }
}
"""


class Hub:
    def __init__(self):
        module = "file://" + os.path.join(ROOT, "packages/core/src/index.ts")
        self.p = subprocess.Popen(
            [os.environ.get("NODE", "node"), "--input-type=module", "-e", NODE, module],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE,
        )

    def _send(self, head, body=b""):
        raw = json.dumps(head).encode()
        self.p.stdin.write(len(raw).to_bytes(4, "little") + raw + body)
        self.p.stdin.flush()

    def call(self, name, *args):
        self._send({"op": name, "args": args})
        return json.loads(self.p.stdout.read(int.from_bytes(self.p.stdout.read(4), "little")))

    def taxes(self, h, age, ss, pairs):
        """Tax for many (traditional withdrawal, realized gain) pairs in the same year."""
        flat = array.array("d", (x for pair in pairs for x in pair))
        self._send({"op": "tax", "year": h["taxYear"], "status": h["filingStatus"], "age": age, "ss": ss, "n": len(pairs)}, flat.tobytes())
        out = array.array("d")
        out.frombytes(self.p.stdout.read(8 * len(pairs)))
        return out

    def close(self):
        self.p.stdin.close()
        self.p.wait()


# ---------------------------------------------------------------------------
# The projection, from the plan: today's dollars, real returns. While saving,
# balances grow and the year's savings go in at year end. In retirement the
# year's spending and tax come out at the start and the rest grows. Money
# comes from taxable, then traditional, then Roth, then the HSA.

def portfolio(h):
    classes, rho = h["assetClasses"], h.get("correlation", 0)
    mean = sum(c["weight"] * c["realReturn"] for c in classes)
    var = sum(
        a["weight"] * a["volatility"] * b["weight"] * b["volatility"] * (1 if i == j else rho)
        for i, a in enumerate(classes) for j, b in enumerate(classes)
    )
    # A lognormal 1 + r with this mean and variance.
    sigma2 = math.log(1 + var / (1 + mean) ** 2)
    mu = math.log(1 + mean) - sigma2 / 2
    return mean, math.sqrt(var), mu, math.sqrt(sigma2)


def simulate(hub, h, returns, tolerance):
    """Many lives side by side. `returns(year)` gives each run's return that year.

    Returns the total at the start of every age and the end, the age each run
    first fell short (or None), and the yearly tax and withdrawals.
    """
    n = len(returns(0))
    state = [[float(h["balances"][a + "Cents"])] * n for a in ACCOUNTS]
    basis = [float(h.get("taxableBasisCents", h["balances"]["taxableCents"]))] * n
    totals, taxes_paid, short_at = [], [], [None] * n
    last_tax = [0.0] * n
    for year, age in enumerate(range(h["currentAge"], h["endAge"])):
        totals.append([sum(s) for s in zip(*state)])
        r = returns(year)
        if age < h["retirementAge"]:
            growth = (1 + h.get("savingsGrowth", 0)) ** year
            for k, a in enumerate(ACCOUNTS):
                add = h["annualSavings"][a + "Cents"] * growth
                state[k] = [b * (1 + x) + add for b, x in zip(state[k], r)]
            add = h["annualSavings"]["taxableCents"] * growth
            basis = [b / (1 + h["inflation"]) + add for b in basis]
            taxes_paid.append([0.0] * n)
            continue
        ss_rule = h.get("socialSecurity")
        ss = ss_rule["annualBenefitCents"] if ss_rule and age >= ss_rule["startAge"] else 0
        spend = h["retirementSpendingCents"]
        gain_share = [max(0.0, 1 - b / t) if t > 0 else 0.0 for b, t in zip(basis, state[0])]
        # The withdrawal has to cover the tax it causes: repeat until they agree.
        tax, took = last_tax[:], [None] * n
        todo = list(range(n))
        for _ in range(200):
            pairs = []
            for i in todo:
                need = max(0.0, spend + tax[i] - ss)
                w = []
                for k in range(4):
                    x = min(need, state[k][i])
                    need -= x
                    w.append(x)
                took[i] = (w, need)
                pairs.append((w[1], w[0] * gain_share[i]))
            again = []
            for i, new in zip(todo, hub.taxes(h, age, ss, pairs)):
                if abs(new - tax[i]) > tolerance:
                    again.append(i)
                tax[i] = new
            todo = again
            if not todo:
                break
        else:
            raise SystemExit(f"{h['name']}: tax and withdrawal never agreed at {age}")
        for i in range(n):
            w, need = took[i]
            if need > 100 and short_at[i] is None:
                short_at[i] = age
            if state[0][i] > 0:
                basis[i] *= 1 - w[0] / state[0][i]
            # Benefits beyond spending and tax go into the taxable account. The plan
            # didn't say; the hub's assumptions do, and the first comparison showed it.
            spare = max(0.0, ss - tax[i] - spend)
            basis[i] = (basis[i] + spare) / (1 + h["inflation"])
            for k in range(4):
                state[k][i] = (state[k][i] - w[k] + (spare if k == 0 else 0)) * (1 + r[i])
        last_tax = tax
        taxes_paid.append(tax)
    totals.append([sum(s) for s in zip(*state)])
    return totals, short_at, taxes_paid


def nearest_rank(values, p):
    ordered = sorted(values)
    return ordered[max(0, math.ceil(p * len(ordered)) - 1)]


def draws(h, runs, seed):
    _, _, mu, sigma = portfolio(h)
    rng = random.Random(seed)
    years = h["endAge"] - h["currentAge"]
    table = [[math.exp(rng.gauss(mu, sigma)) - 1 for _ in range(runs)] for _ in range(years)]
    return table.__getitem__


# ---------------------------------------------------------------------------
# Social Security, from SSA's published formula.

def bend_points(awi, eligibility_year):
    """180 and 1,085 dollars in 1979, moved with the wage index of two years before."""
    ratio = awi[eligibility_year - 2] / awi[1977]
    return round(180 * ratio), round(1085 * ratio)


def full_retirement_months(birth):
    if birth <= 1937:
        return 65 * 12
    if birth <= 1942:
        return 65 * 12 + 2 * (birth - 1937)
    if birth <= 1954:
        return 66 * 12
    return min(67 * 12, 66 * 12 + 2 * (birth - 1954))


def claim_share(months, full):
    early = full - months
    if early <= 0:
        return 1 + min(-early, 70 * 12 - full) * 2 / 300
    return 1 - min(early, 36) * 5 / 900 - max(0, early - 36) * 5 / 1200


def spouse_share(months, full):
    early = max(0, full - months)
    return 0.5 * (1 - min(early, 36) * 25 / 3600 - max(0, early - 36) * 5 / 1200)


def social_security(awi, birth, earnings, claim_age, index_year):
    """AIME, the full benefit and the benefit at the claiming age, in dollars a month."""
    indexed = sorted((cents * (awi[index_year] / awi[y] if y < index_year else 1) for y, cents in earnings.items()), reverse=True)
    aime = math.floor(sum(indexed[:35]) / 420)
    first, second = bend_points(awi, index_year + 2)
    pia = 0.9 * min(aime, first) + 0.32 * max(0, min(aime, second) - first) + 0.15 * max(0, aime - second)
    pia = math.floor(pia * 10 + 1e-6) / 10
    # Ten years of work earn the 40 credits a benefit needs.
    paid = pia * claim_share(claim_age * 12, full_retirement_months(birth)) if sum(c > 0 for c in earnings.values()) >= 10 else 0
    return aime, pia, math.floor(paid + 1e-6)


# ---------------------------------------------------------------------------
# Twelve made-up households. Dollars here; the hub takes cents.

STOCKS = {"name": "Stocks", "realReturn": 0.05, "volatility": 0.17}
BONDS = {"name": "Bonds", "realReturn": 0.015, "volatility": 0.06}
CASH = {"name": "Cash", "realReturn": 0.0, "volatility": 0.01}


def mix(stocks, bonds, cash=0.0):
    return [dict(c, weight=w) for c, w in ((STOCKS, stocks), (BONDS, bonds), (CASH, cash)) if w]


def money(taxable=0, traditional=0, roth=0, hsa=0):
    return {"taxableCents": taxable * 100, "traditionalCents": traditional * 100, "rothCents": roth * 100, "hsaCents": hsa * 100}


def household(name, now, retire, balances, savings, spending, ss=None, end=95, status="single", assets=None, basis=None, **more):
    h = {
        "name": name, "currentAge": now, "retirementAge": retire, "endAge": end, "filingStatus": status, "taxYear": 2026,
        "balances": balances, "annualSavings": savings, "retirementSpendingCents": spending * 100,
        "assetClasses": assets or mix(0.7, 0.3), "inflation": 0.025, **more,
    }
    if ss:
        h["socialSecurity"] = {"annualBenefitCents": ss[0] * 100, "startAge": ss[1]}
    if basis is not None:
        h["taxableBasisCents"] = basis * 100
    return h


HOUSEHOLDS = [
    household("Steady saver, 35 to 65", 35, 65, money(20_000, 90_000, 25_000, 5_000), money(3_000, 16_000, 5_000, 2_000), 62_000, (28_000, 67)),
    household("Retires at 45", 32, 45, money(150_000, 120_000, 60_000, 10_000), money(45_000, 24_000, 7_000, 4_000), 48_000, (14_000, 67), assets=mix(0.9, 0.1), basis=110_000),
    household("Retires next year", 61, 62, money(180_000, 850_000, 70_000, 20_000), money(5_000, 25_000, 0, 4_000), 64_000, (30_000, 67), assets=mix(0.5, 0.4, 0.1), basis=120_000),
    household("No Social Security", 40, 60, money(60_000, 260_000, 90_000), money(10_000, 24_000, 7_000), 58_000),
    household("Everything in a taxable account", 50, 55, money(taxable=1_400_000), money(taxable=40_000), 52_000, (22_000, 67), basis=500_000),
    household("Everything pre-tax, retires at 55", 45, 55, money(traditional=900_000), money(traditional=24_000), 50_000, (24_000, 67)),
    household("Everything in Roth", 45, 62, money(roth=400_000), money(roth=20_000), 45_000, (20_000, 67)),
    household("Runs out of money", 58, 60, money(50_000, 450_000, 30_000), money(0, 10_000), 72_000, (24_000, 67)),
    household("Retired, Social Security covers spending", 70, 70, money(100_000, 200_000), money(), 34_000, (42_000, 67), basis=60_000),
    household("Couple, high spending, rising savings", 42, 60, money(300_000, 800_000, 200_000, 40_000), money(40_000, 49_000, 14_000, 8_000), 150_000, (62_000, 68), status="mfj", assets=mix(0.75, 0.2, 0.05), basis=210_000, correlation=0.3, savingsGrowth=0.01),
    household("All bonds, to age 100", 55, 66, money(80_000, 500_000, 40_000, 90_000), money(4_000, 20_000, 2_000, 4_000), 44_000, (26_000, 70), end=100, assets=mix(0, 1.0)),
    household("Social Security starts while working", 60, 68, money(40_000, 380_000, 20_000), money(2_000, 18_000), 55_000, (24_000, 64)),
]


def check(job):
    index, runs = job
    h = HOUSEHOLDS[index]
    hub = Hub()
    mean, vol, mu, _ = portfolio(h)
    theirs = hub.call("projectRetirement", h)
    median = math.exp(mu) - 1
    totals, short, taxes = simulate(hub, h, lambda _: [mean], 0.4)
    ours = [t[0] for t in totals]
    hub_totals = [row["startTotalCents"] for row in theirs["rows"]] + [theirs["endBalanceCents"]]
    gap = max((abs(a - b) for a, b in zip(ours, hub_totals)), default=0) / 100
    tax_gap = max(abs(t[0] - row["taxCents"]) for t, row in zip(taxes, theirs["rows"])) / 100
    sim, sim_short, _ = simulate(hub, h, draws(h, runs, 100 + index), 100)
    chance = sum(s is None for s in sim_short) / runs
    many = hub.call("simulateRetirement", h, {"runs": runs, "seed": 7})
    shown = hub.call("simulateRetirement", h)
    mid = len(sim) // 2
    bands = {f"p{p}": (nearest_rank(sim[mid], p / 100) / 100, many["bands"][mid][f"p{p}Cents"] / 100) for p in (10, 50, 90)}
    early = hub.call("earliestRetirementAge", h)
    # Our chance at the hub's earliest age and the year before it: the first must pass 90%, the second must not.
    around = []
    for age in ([early["age"] - 1, early["age"]] if early["age"] else [75]):
        if age >= h["currentAge"]:
            _, s, _ = simulate(hub, dict(h, retirementAge=age), draws(h, max(1000, runs // 4), 500 + index), 100)
            around.append((age, sum(x is None for x in s) / len(s)))
    hub.close()
    return {
        "name": h["name"], "rows": (len(ours), len(hub_totals)), "gap": gap, "tax_gap": tax_gap,
        "retire": (ours[max(0, h["retirementAge"] - h["currentAge"])] / 100, theirs["balanceAtRetirementCents"] / 100),
        "end": (ours[-1] / 100, theirs["endBalanceCents"] / 100), "short": (short[0], theirs["depletedAtAge"]),
        "chance": (chance, many["successProbability"], shown["successProbability"]), "bands": bands,
        "portfolio": (mean, vol, median, theirs["portfolio"]), "early": early["age"], "around": around,
    }


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--runs", type=int, default=10_000, help="simulated lives per household, in both programs")
    ap.add_argument("--json", action="store_true")
    ap.add_argument("--households", action="store_true", help="print the 12 households as JSON and stop")
    args = ap.parse_args()
    if args.households:
        json.dump(HOUSEHOLDS, sys.stdout)
        return
    with ProcessPoolExecutor(os.cpu_count()) as pool:
        results = list(pool.map(check, [(i, args.runs) for i in range(len(HOUSEHOLDS))]))
    if args.json:
        json.dump(results, sys.stdout, indent=1)
        return
    bad = []
    print("| Household | At retirement: check / hub | At the end: check / hub | Runs short at: check / hub | Largest gap in any year |")
    print("|---|---|---|---|---|")
    for r in results:
        print(f"| {r['name']} | ${r['retire'][0]:,.0f} / ${r['retire'][1]:,.0f} | ${r['end'][0]:,.0f} / ${r['end'][1]:,.0f} | {r['short'][0] or 'never'} / {r['short'][1] or 'never'} | ${r['gap']:,.2f} |")
        if r["gap"] > 1 or r["short"][0] != r["short"][1] or r["rows"][0] != r["rows"][1]:
            bad.append(f"{r['name']}: deterministic")
    print("\n| Household | Chance: check | hub, same number of runs | hub as shown (1,000 runs) | Median halfway: check / hub | p10 halfway | p90 halfway | Earliest age at 90% (hub) | Check's chance around it |")
    print("|---|---|---|---|---|---|---|---|---|")
    for r in results:
        c, b = r["chance"], r["bands"]
        two = lambda k: f"${b[k][0]:,.0f} / ${b[k][1]:,.0f}"
        print(f"| {r['name']} | {c[0]:.1%} | {c[1]:.1%} | {c[2]:.1%} | {two('p50')} | {two('p10')} | {two('p90')} | {r['early'] or 'none by 75'} | {', '.join(f'{a}: {s:.1%}' for a, s in r['around'])} |")
        if abs(c[0] - c[1]) > 0.02:
            bad.append(f"{r['name']}: simulation")
    social_security_table(bad)
    print("\n" + ("Outside the limits: " + "; ".join(bad) if bad else "Everything is inside the limits."))
    sys.exit(1 if bad else 0)


def social_security_table(bad):
    with open(os.path.join(ROOT, "packages/core/test/fixtures/ssa-examples.json")) as f:
        ssa = json.load(f)
    hub = Hub()
    # The wage index is data, not logic, so it comes from the hub; SSA's worked examples check it.
    hub_awi = {int(y): v for y, v in hub.call("AWI").items()}
    print("\n| Social Security | Average monthly earnings: check / hub / SSA | Full benefit: check / hub / SSA | At the claiming age: check / hub / SSA |")
    print("|---|---|---|---|")
    latest = max(hub_awi)
    for key in ("caseA", "caseB"):
        case = ssa[key]
        earnings = {int(y): c for y, c in case["earnings"].items()}
        theirs = hub.call("estimateSocialSecurity", {
            "birthYear": case["birthYear"], "earnings": [{"year": y, "cents": c * 100} for y, c in earnings.items()],
            "stopWorkingAge": case["claimAge"], "claimAge": case["claimAge"], "thisYear": 2027,
        })
        for label, index in (("indexed as the hub does", latest), ("indexed as SSA does", case["indexedToYear"])):
            aime, pia, monthly = social_security(hub_awi, case["birthYear"], earnings, case["claimAge"], index)
            if label == "indexed as SSA does" and key == "caseB":
                # SSA then adds each year's cost-of-living increase, from the year the person turns 62.
                for cola in case["colasPercent2022to2026"]:
                    pia = math.floor(pia * (1 + cola / 100) * 10 + 1e-6) / 10
                monthly = math.floor(pia + 1e-6)
            same = label == "indexed as the hub does"
            print(f"| {key[-1]}, {label} | {aime:,} / {theirs['aimeCents'] / 100:,.0f} / {case['aime']:,} | {pia:,.2f} / {theirs['piaMonthlyCents'] / 100:,.2f} / {case['pia']:,.2f} | {monthly:,} / {theirs['monthlyCents'] / 100:,.2f} / {case['monthlyBenefit']:,} |")
            if same and abs(monthly - theirs["monthlyCents"] / 100) > 1:
                bad.append(f"Social Security {key}")
            if not same and abs(monthly - case["monthlyBenefit"]) > 1:
                bad.append(f"Social Security {key}: this script against SSA")
    record = {y: 30_000 + 2_500 * (y - 2017) for y in range(2017, 2026)}
    made_up = [
        ("Born 1995, stops at 45, claims at 62", 1995, 45, 62), ("Born 1995, stops at 65, claims at 67", 1995, 65, 67),
        ("Born 1995, stops at 62, claims at 70", 1995, 62, 70), ("Born 1958, stops at 67 with nine years of work, claims at 66", 1958, 67, 66),
        ("Born 1959, stops at 67 with nine years of work, claims at 67", 1959, 67, 67), ("Born 1971, stops at 70, claims at 70", 1971, 70, 70),
    ]
    for name, birth, stop, claim in made_up:
        theirs = hub.call("estimateSocialSecurity", {
            "birthYear": birth, "earnings": [{"year": y, "cents": c * 100} for y, c in record.items()],
            "stopWorkingAge": stop, "claimAge": claim, "thisYear": 2026,
        })
        earnings = record | {y: record[2025] for y in range(2026, birth + stop)}
        aime, pia, monthly = social_security(hub_awi, birth, earnings, claim, latest)
        print(f"| {name} | {aime:,} / {theirs['aimeCents'] / 100:,.0f} | {pia:,.2f} / {theirs['piaMonthlyCents'] / 100:,.2f} | {monthly:,} / {theirs['monthlyCents'] / 100:,.2f} |")
        if abs(monthly - theirs["monthlyCents"] / 100) > 1:
            bad.append(f"Social Security, {name}")
    ex = ssa["rules"]["spouseExample"]
    ours = ex["workerPia"] * spouse_share(67 * 12 - ex["monthsEarly"], 67 * 12)
    theirs = ex["workerPia"] * hub.call("spousalFactor", 67 * 12 - ex["monthsEarly"], 67 * 12)
    print(f"\nA spouse claiming {ex['monthsEarly']} months early on a full benefit of ${ex['workerPia']:,}: check ${ours:,.2f}, hub ${theirs:,.2f}, SSA ${ex['benefit']:,}.")
    if abs(ours - theirs) > 1 or abs(theirs - ex["benefit"]) > 1:
        bad.append("Spousal benefit")
    worst = max(abs(spouse_share(m, f) - hub.call("spousalFactor", m, f)) + abs(claim_share(m, f) - hub.call("claimFactor", m, f)) for f in (792, 800, 804) for m in range(744, 841))
    print(f"Every claiming month from 62 to 70, for three full retirement ages: largest difference in the share paid is {worst:.6f}.")
    if worst > 1e-6:
        bad.append("Claiming shares")
    hub.close()


if __name__ == "__main__":
    main()
