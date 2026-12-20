/**
 * Which order explains which charge. Pure; `refreshOrderMatches` stores what
 * it returns.
 *
 * A store charges a card when a shipment leaves, so a charge is tried against
 * each order's shipments, then everything it shipped in a day, then the whole
 * order, then single items. An `exact` match adds up to the cent, on the card
 * the order names, around the shipping date, with no equally good rival. Each
 * item explains one charge. A wrong answer is worse than none, so when two
 * orders fit equally well neither is claimed as exact, and a charge on a card
 * the store's orders never used is never matched (someone else's account).
 */

export interface MatchCharge {
  id: string;
  /** When the purchase was made, if the bank says, else when it posted. */
  date: string;
  /** Signed cents: negative is a charge, positive a refund. */
  amount_cents: number;
  card_mask: string | null;
  merchant_key: string | null;
}

export interface MatchOrder {
  id: string;
  merchant_key: string;
  kind: "retail" | "digital";
  ordered_on: string;
  card_mask: string | null;
  gift_card: boolean;
  items: { id: string; name: string; total_cents: number; shipped_on: string | null; shipment: number }[];
  refunds: { id: string; refunded_on: string; amount_cents: number }[];
}

export interface OrderMatch {
  transaction_id: string;
  order_id: string;
  kind: "charge" | "refund";
  confidence: "exact" | "likely";
  item_ids: string[];
}

/** A charge can be dated this many days before the order date (time zones) or after the last shipment. */
const BEFORE_ORDER = 1;
const AFTER_SHIPMENT = 5;
/** With a gift card in the mix the amount proves less, so the date has to be close. */
const LIKELY_DAYS = 2;
const REFUND_BEFORE = 2;
const REFUND_AFTER = 10;

const dayNumber = (d: string): number => Math.round(Date.parse(`${d}T00:00:00Z`) / 86_400_000);

interface Group {
  order: MatchOrder;
  /** 0 a shipment, 1 a day, 2 the whole order, 3 one item. */
  rank: number;
  items: MatchOrder["items"];
  total: number;
  on: number;
}

function groupsOf(order: MatchOrder): Group[] {
  const out: Group[] = [];
  const seen = new Set<string>();
  const add = (rank: number, items: MatchOrder["items"]) => {
    const key = items.map((i) => i.id).sort().join("|");
    if (!items.length || seen.has(key)) return;
    seen.add(key);
    const shipped = items.map((i) => i.shipped_on).filter((d): d is string => d !== null).sort();
    out.push({ order, rank, items, total: items.reduce((n, i) => n + i.total_cents, 0), on: dayNumber(shipped[0] ?? order.ordered_on) });
  };
  const by = (key: (i: MatchOrder["items"][number]) => string | number) => {
    const m = new Map<string | number, MatchOrder["items"]>();
    for (const i of order.items) m.set(key(i), [...(m.get(key(i)) ?? []), i]);
    return m.values();
  };
  for (const items of by((i) => i.shipment)) add(0, items);
  for (const items of by((i) => i.shipped_on ?? "")) add(1, items);
  add(2, order.items);
  for (const item of order.items) add(3, [item]);
  return out.filter((g) => g.total > 0);
}

/** The cards each store's orders name. A charge on any other card came from someone else's account. */
function cardsOf(orders: MatchOrder[]): Map<string, Set<string>> {
  const cards = new Map<string, Set<string>>();
  for (const o of orders) {
    const set = cards.get(o.merchant_key) ?? new Set();
    if (o.card_mask) set.add(o.card_mask);
    cards.set(o.merchant_key, set);
  }
  return cards;
}

const sameStore = (charge: MatchCharge, order: MatchOrder): boolean =>
  charge.merchant_key === order.merchant_key || (charge.merchant_key?.startsWith(`${order.merchant_key} `) ?? false);

export function matchOrders(charges: MatchCharge[], orders: MatchOrder[]): OrderMatch[] {
  const cards = cardsOf(orders);
  /** Could this charge be on the card that paid for this order? An order paid wholly by gift card has no charge. */
  const couldPay = (c: MatchCharge, o: MatchOrder): boolean => {
    if (!c.card_mask || !sameStore(c, o)) return false;
    if (o.card_mask) return o.card_mask === c.card_mask;
    return !o.gift_card && (cards.get(o.merchant_key)?.has(c.card_mask) ?? false);
  };
  const out: OrderMatch[] = [];
  const usedItems = new Set<string>();
  const matched = new Set<string>();
  const free = (g: Group) => g.items.every((i) => !usedItems.has(i.id));

  const groups = orders.flatMap(groupsOf);
  const byTotal = new Map<number, Group[]>();
  for (const g of groups) byTotal.set(g.total, [...(byTotal.get(g.total) ?? []), g]);

  interface Option {
    charge: MatchCharge;
    group: Group;
    gap: number;
  }
  const options: Option[] = [];
  const spent = charges.filter((c) => c.amount_cents < 0);
  for (const charge of spent) {
    const date = dayNumber(charge.date);
    for (const group of byTotal.get(-charge.amount_cents) ?? []) {
      if (!couldPay(charge, group.order)) continue;
      const gap = Math.abs(date - group.on);
      if (date < dayNumber(group.order.ordered_on) - BEFORE_ORDER || date > group.on + AFTER_SHIPMENT) continue;
      options.push({ charge, group, gap });
    }
  }
  // Whole shipments before loose items, then the closest dates.
  const single = (o: Option) => (o.group.rank === 3 ? 1 : 0);
  options.sort(
    (a, b) =>
      single(a) - single(b) ||
      a.gap - b.gap ||
      a.group.rank - b.group.rank ||
      a.charge.date.localeCompare(b.charge.date) ||
      a.charge.id.localeCompare(b.charge.id) ||
      a.group.order.id.localeCompare(b.group.order.id) ||
      a.group.items[0]!.id.localeCompare(b.group.items[0]!.id),
  );
  const names = (g: Group) => g.items.map((i) => i.name).sort().join("|");
  for (const option of options) {
    const { charge, group } = option;
    if (matched.has(charge.id) || !free(group)) continue;
    const rival = options.some(
      (o) =>
        o !== option &&
        o.charge === charge &&
        free(o.group) &&
        single(o) === single(option) &&
        o.gap === option.gap &&
        // A subset of the same order, or the same thing bought twice, is no rival.
        !o.group.items.some((i) => group.items.includes(i)) &&
        names(o.group) !== names(group),
    );
    matched.add(charge.id);
    for (const i of group.items) usedItems.add(i.id);
    out.push({ transaction_id: charge.id, order_id: group.order.id, kind: "charge", confidence: rival || single(option) ? "likely" : "exact", item_ids: group.items.map((i) => i.id) });
  }

  // A gift card paid part: the charge is less than the items. Claimed, as
  // likely, only when one order fits. Each claim can settle another charge,
  // so it runs until nothing changes.
  const claimed = new Set<string>();
  const partial = groups.filter((g) => g.order.gift_card && g.order.card_mask && g.rank !== 3);
  for (let changed = true; changed; ) {
    changed = false;
    for (const charge of spent) {
      if (matched.has(charge.id)) continue;
      const date = dayNumber(charge.date);
      const fits = partial.filter((g) => !claimed.has(g.order.id) && free(g) && couldPay(charge, g.order) && g.total > -charge.amount_cents && Math.abs(date - g.on) <= LIKELY_DAYS);
      if (new Set(fits.map((g) => g.order.id)).size !== 1) continue;
      // Two unexplained charges after the same order: either could be it.
      const order = fits[0]!.order;
      const rivals = spent.filter((c) => c !== charge && !matched.has(c.id) && fits.some((g) => couldPay(c, g.order) && g.total > -c.amount_cents && Math.abs(dayNumber(c.date) - g.on) <= LIKELY_DAYS));
      if (rivals.length) continue;
      const best = [...fits].sort((a, b) => Math.abs(date - a.on) - Math.abs(date - b.on) || b.items.length - a.items.length)[0]!;
      matched.add(charge.id);
      claimed.add(order.id);
      for (const i of best.items) usedItems.add(i.id);
      out.push({ transaction_id: charge.id, order_id: order.id, kind: "charge", confidence: "likely", item_ids: best.items.map((i) => i.id) });
      changed = true;
    }
  }

  // Refunds carry their own amount and date.
  const usedRefunds = new Set<string>();
  const back = charges
    .filter((c) => c.amount_cents > 0)
    .flatMap((charge) =>
      orders.flatMap((order) =>
        !couldPay(charge, order)
          ? []
          : order.refunds.flatMap((refund) => {
              const gap = dayNumber(charge.date) - dayNumber(refund.refunded_on);
              return refund.amount_cents === charge.amount_cents && gap >= -REFUND_BEFORE && gap <= REFUND_AFTER ? [{ charge, order, refund, gap: Math.abs(gap) }] : [];
            }),
      ),
    )
    .sort((a, b) => a.gap - b.gap || a.charge.id.localeCompare(b.charge.id) || a.refund.id.localeCompare(b.refund.id));
  for (const r of back) {
    if (matched.has(r.charge.id) || usedRefunds.has(r.refund.id)) continue;
    matched.add(r.charge.id);
    usedRefunds.add(r.refund.id);
    // The export doesn't say which item came back; the amount does when one item cost exactly that.
    const same = r.order.items.filter((i) => i.total_cents === r.refund.amount_cents);
    const whole = r.order.items.reduce((n, i) => n + i.total_cents, 0) === r.refund.amount_cents;
    const items = whole ? r.order.items : same.length === 1 ? same : [];
    const products = (o: MatchOrder) => o.items.map((i) => i.name).sort().join("|");
    const rival = back.some((o) => o.charge === r.charge && o.order !== r.order && o.gap === r.gap && !usedRefunds.has(o.refund.id) && products(o.order) !== products(r.order));
    out.push({ transaction_id: r.charge.id, order_id: r.order.id, kind: "refund", confidence: rival ? "likely" : "exact", item_ids: items.map((i) => i.id) });
  }
  return out;
}
