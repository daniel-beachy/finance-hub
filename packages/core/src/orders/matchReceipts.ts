import type { MatchCharge, MatchOrder, OrderMatch } from "./match.ts";

/**
 * Which charge a receipt is for, at any store. Pure; `refreshOrderMatches`
 * stores what it returns.
 *
 * Stricter than `matchOrders`, because a receipt may name no card and the
 * store's name may not be the bank's: the amount to the cent and the date
 * window come first, then the merchant. A receipt is tried whole, then by
 * shipment, then as several charges that add up to it. When more than one
 * answer is left it makes no guess: the charges come back as rivals, for
 * Review.
 */

export interface MatchReceipt extends MatchOrder {
  /** What was paid in all. Its items may leave out tax and shipping, so they don't have to add up to it. */
  total_cents: number;
}

export interface ReceiptMatches {
  matches: OrderMatch[];
  /** Charges a receipt fits equally well. */
  rivals: { order_id: string; transaction_id: string }[];
}

/** A charge can be dated this many days before the receipt (time zones). */
const BEFORE = 1;
/** And this many after it, or after it shipped. */
const AFTER = 7;
/** An order can take this long to be charged, or to be charged in full when it's sent in parts. */
const PARTS_AFTER = 30;
const MOST_PARTS = 5;
/** With more charges than this to choose from, some of them would add up by chance. */
const MOST_CANDIDATES = 12;
const REFUND_BEFORE = 2;
const REFUND_AFTER = 14;
/** Without the merchant's name to go by, the card and the date have to be close. */
const UNNAMED_AFTER = 3;

const dayNumber = (d: string): number => Math.round(Date.parse(`${d}T00:00:00Z`) / 86_400_000);

/** Words many merchants share, which say nothing about which one it is. */
const COMMON = new Set("AND THE STORE STORES SHOP MARKET STREET CAFE COFFEE RESTAURANT KITCHEN COMPANY GROUP ONLINE SERVICES SERVICE HOTEL CENTER GOODS HOME HOUSE FOOD FOODS WITH FROM INTERNATIONAL AMERICA PAYMENT PURCHASE".split(" "));
const words = (key: string) => key.split(" ").filter((w) => w.length >= 4 && !/^\d+$/.test(w) && !COMMON.has(w));

/** 2 the same merchant, 1 it shares a telling word, 0 nothing in common. */
export function merchantLikeness(charge: string | null, receipt: string): 0 | 1 | 2 {
  if (!charge) return 0;
  if (charge === receipt || charge.startsWith(`${receipt} `) || (charge.length >= 4 && receipt.startsWith(`${charge} `))) return 2;
  const known = new Set(words(receipt));
  return words(charge).some((w) => known.has(w)) ? 1 : 0;
}

/** One amount a receipt expects to see on a card. */
interface Claim {
  receipt: MatchReceipt;
  kind: "charge" | "refund";
  amount: number;
  item_ids: string[];
  from: number;
  to: number;
}

interface Answer {
  claim: Claim;
  /** Each way to explain it: one charge, or several that add up. */
  options: MatchCharge[][];
  confidence: "exact" | "likely";
}

/** The parts an order was sent in, when its items say so and add up to what was paid. */
function shipments(r: MatchReceipt): Claim[] {
  if (r.items.reduce((n, i) => n + i.total_cents, 0) !== r.total_cents) return [];
  const by = new Map<string, MatchOrder["items"]>();
  for (const i of r.items) {
    const key = `${i.shipment}|${i.shipped_on ?? ""}`;
    by.set(key, [...(by.get(key) ?? []), i]);
  }
  if (by.size < 2) return [];
  return [...by.values()].map((items) => {
    const on = dayNumber(items[0]!.shipped_on ?? r.ordered_on);
    return { receipt: r, kind: "charge", amount: items.reduce((n, i) => n + i.total_cents, 0), item_ids: items.map((i) => i.id), from: dayNumber(r.ordered_on) - BEFORE, to: on + AFTER };
  });
}

function whole(r: MatchReceipt): Claim {
  const last = r.items.map((i) => i.shipped_on).filter((d): d is string => d !== null).sort().at(-1);
  const on = dayNumber(last && last > r.ordered_on ? last : r.ordered_on);
  return { receipt: r, kind: "charge", amount: r.total_cents, item_ids: r.items.map((i) => i.id), from: dayNumber(r.ordered_on) - BEFORE, to: on + AFTER };
}

function refunds(r: MatchReceipt): Claim[] {
  return r.refunds.map((refund) => {
    // A receipt rarely says which item came back; the amount does when one item cost exactly that.
    const same = r.items.filter((i) => i.total_cents === refund.amount_cents);
    const items = refund.amount_cents === r.total_cents ? r.items : same.length === 1 ? same : [];
    const on = dayNumber(refund.refunded_on);
    return { receipt: r, kind: "refund", amount: refund.amount_cents, item_ids: items.map((i) => i.id), from: on - REFUND_BEFORE, to: on + REFUND_AFTER };
  });
}

/** Every set of 2 to MOST_PARTS charges that adds up to the amount. Stops at two: one answer is an answer, two are a question. */
function sumsTo(amount: number, charges: MatchCharge[]): MatchCharge[][] {
  const out: MatchCharge[][] = [];
  const walk = (at: number, left: number, picked: MatchCharge[]) => {
    if (left === 0 && picked.length > 1) out.push(picked);
    if (left <= 0 || picked.length === MOST_PARTS) return;
    for (let i = at; i < charges.length && out.length < 2; i++) walk(i + 1, left - Math.abs(charges[i]!.amount_cents), [...picked, charges[i]!]);
  };
  walk(0, amount, []);
  return out;
}

export function matchReceipts(charges: MatchCharge[], receipts: MatchReceipt[], links: { order_id: string; transaction_id: string }[] = []): ReceiptMatches {
  const byId = new Map(charges.map((c) => [c.id, c]));
  const out: OrderMatch[] = [];
  const used = new Set<string>();
  const settled = new Set<Claim>();
  const sorted = [...receipts].sort((a, b) => a.ordered_on.localeCompare(b.ordered_on) || a.id.localeCompare(b.id));
  const dated = charges.map((c) => ({ c, day: dayNumber(c.date) })).sort((a, b) => a.day - b.day || a.c.id.localeCompare(b.c.id));

  const claims = new Map(sorted.map((r) => [r.id, { whole: whole(r), parts: shipments(r), refunds: refunds(r), linked: false }]));
  // What a person said comes first, and the matcher adds no charge of its own to that receipt.
  for (const link of links) {
    const charge = byId.get(link.transaction_id);
    const own = claims.get(link.order_id);
    if (!charge || !own || used.has(charge.id)) continue;
    used.add(charge.id);
    const size = Math.abs(charge.amount_cents);
    const kind = charge.amount_cents > 0 ? "refund" : "charge";
    const claim = (kind === "refund" ? own.refunds : [own.whole, ...own.parts]).find((c) => c.amount === size && !settled.has(c));
    if (claim) settled.add(claim);
    if (kind === "charge") own.linked = true;
    out.push({ transaction_id: charge.id, order_id: link.order_id, kind, confidence: "exact", item_ids: claim?.item_ids ?? (kind === "charge" ? own.whole.item_ids : []) });
  }

  /** Free charges in the claim's window at its merchant: the same name if any has it, else a similar one. */
  const near = (claim: Claim, to = claim.to): { list: MatchCharge[]; sure: boolean } => {
    const fits = dated
      .filter(({ c, day }) => !used.has(c.id) && c.amount_cents > 0 === (claim.kind === "refund") && day >= claim.from && day <= to && !(claim.receipt.card_mask && c.card_mask && c.card_mask !== claim.receipt.card_mask))
      .map(({ c }) => ({ c, like: merchantLikeness(c.merchant_key, claim.receipt.merchant_key) }));
    const best = fits.filter((f) => f.like === 2);
    if (best.length) return { list: best.map((f) => f.c), sure: true };
    return { list: fits.filter((f) => f.like === 1).map((f) => f.c), sure: false };
  };
  const single = (claim: Claim, late = false): Answer | null => {
    const { list, sure } = near(claim, late ? claim.from + BEFORE + PARTS_AFTER : claim.to);
    if (late && !sure) return null;
    const options = list.filter((c) => Math.abs(c.amount_cents) === claim.amount).map((c) => [c]);
    // A similar name counts in full only on the card the receipt names.
    const onCard = options.every(([c]) => claim.receipt.card_mask !== null && c!.card_mask === claim.receipt.card_mask);
    return options.length ? { claim, options, confidence: !late && (sure || onCard) ? "exact" : "likely" } : null;
  };

  /** What each receipt still expects, and the charges that could be it. */
  const answers = (): Answer[] => {
    const list: Answer[] = [];
    for (const r of sorted) {
      const own = claims.get(r.id)!;
      for (const claim of own.refunds) {
        const a = settled.has(claim) ? null : single(claim);
        if (a) list.push(a);
      }
      if (own.linked || settled.has(own.whole) || r.total_cents <= 0) continue;
      const started = own.parts.some((p) => settled.has(p));
      const all = started ? null : single(own.whole);
      if (all) {
        list.push(all);
        continue;
      }
      const parts = own.parts.flatMap((p) => (settled.has(p) ? [] : (single(p) ?? [])));
      if (parts.length || started) {
        list.push(...parts);
        continue;
      }
      const { list: at, sure } = near(own.whole, own.whole.from + BEFORE + PARTS_AFTER);
      const pieces = at.filter((c) => -c.amount_cents < r.total_cents);
      if (!sure || pieces.length > MOST_CANDIDATES) continue;
      const options = sumsTo(r.total_cents, pieces);
      // Nothing in the first week and no parts: one charge weeks later is likely an order that shipped late.
      const late = options.length ? null : single(own.whole, true);
      if (options.length) list.push({ claim: own.whole, options, confidence: "exact" });
      else if (late) list.push(late);
    }
    return list;
  };

  const take = (a: Answer) => {
    settled.add(a.claim);
    for (const c of a.options[0]!) {
      used.add(c.id);
      out.push({ transaction_id: c.id, order_id: a.claim.receipt.id, kind: a.claim.kind, confidence: a.confidence, item_ids: a.claim.item_ids });
    }
  };
  // Each answer can settle another, so it runs until nothing changes. All of a
  // round's answers are found before any is taken, so the order never matters.
  let open = answers();
  for (;;) {
    const wanted = new Map<string, Set<Claim>>();
    for (const a of open) for (const c of a.options.flat()) wanted.set(c.id, (wanted.get(c.id) ?? new Set()).add(a.claim));
    const clear = open.filter((a) => a.options.length === 1 && a.options[0]!.every((c) => wanted.get(c.id)!.size === 1));
    if (!clear.length) break;
    clear.forEach(take);
    open = answers();
  }
  const rivals = new Map<string, { order_id: string; transaction_id: string }>();
  for (const a of open) for (const c of a.options.flat()) rivals.set(`${a.claim.receipt.id}|${c.id}`, { order_id: a.claim.receipt.id, transaction_id: c.id });

  // Last, a name that matches nothing: the card the receipt names, the amount
  // and the day are enough to say it's likely, when only one pair fits.
  const asked = new Set(open.map((a) => a.claim.receipt.id));
  const unnamed = sorted.flatMap((r) => {
    const { whole: claim, parts, linked } = claims.get(r.id)!;
    if (!r.card_mask || linked || asked.has(r.id) || settled.has(claim) || parts.some((p) => settled.has(p)) || r.total_cents <= 0) return [];
    const on = dayNumber(r.ordered_on);
    return dated.filter(({ c, day }) => !used.has(c.id) && -c.amount_cents === r.total_cents && c.card_mask === r.card_mask && day >= on - BEFORE && day <= on + UNNAMED_AFTER).map(({ c }) => ({ claim, c }));
  });
  const wantedByRival = new Set([...rivals.values()].map((r) => r.transaction_id));
  for (const u of unnamed) {
    if (wantedByRival.has(u.c.id) || unnamed.some((o) => o !== u && (o.claim === u.claim || o.c === u.c))) continue;
    take({ claim: u.claim, options: [[u.c]], confidence: "likely" });
  }

  const order = (a: { transaction_id: string; order_id: string }, b: { transaction_id: string; order_id: string }) => a.transaction_id.localeCompare(b.transaction_id) || a.order_id.localeCompare(b.order_id);
  return { matches: out.sort(order), rivals: [...rivals.values()].sort(order) };
}
