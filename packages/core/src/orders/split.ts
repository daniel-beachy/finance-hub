import type { SqlDriver } from "../db/driver.ts";
import { UNCATEGORIZED } from "../seed/categories.ts";

/**
 * A split by category for a charge whose items are known (docs/PLAN.md section
 * 13, M12, F9). Only a proposal: a person or Claude accepts it, with whatever
 * categories they pick. The parts always add up to the charge to the cent.
 *
 * An item's category comes from, in this order: what the same item was filed
 * under before, the words of its department or name when they point to exactly
 * one category, or the charge's own category. Failing all three it's left open.
 */

export interface SuggestedPart {
  /** Null when nothing says what these items are: whoever splits has to pick. */
  category_id: string | null;
  category_name: string | null;
  /** Same sign as the charge. */
  amount_cents: number;
  items: string[];
}

export interface SplitItem {
  name: string;
  department: string | null;
  total_cents: number;
}

/**
 * Tax, shipping and a discount are shared out by price, up to this share of
 * the charge. A bigger gap means the list isn't what was paid for.
 */
const MOST_GAP = 0.25;

/** Words that say what an item is. Few on purpose: an item two rows claim is left alone. */
const WORDS: [category: string, words: RegExp][] = [
  ["food.groceries", /\b(grocer(y|ies)|gourmet food|produce|organic|bananas?|cereal|pasta|coffee beans|snacks?)\b/i],
  ["health.pharmacy", /\b(vitamins?|supplements?|ibuprofen|acetaminophen|bandages?|allergy|cough|first aid|pharmacy|medicine)\b/i],
  ["personal.care", /\b(beauty|personal care|shampoo|conditioner|toothpaste|toothbrush(es)?|deodorant|lotion|razors?|sunscreen)\b/i],
  ["shopping.home", /\b(kitchen|household|home|garden|bath|towels?|detergent|skillet|mugs?|cookware|bedding|sheets|trash bags|paper towels|cleaner|light bulbs?|potting mix)\b/i],
  ["housing.furnishings", /\b(furniture|sofa|mattress|bookcase|nightstand|dresser|armchair)\b/i],
  ["shopping.electronics", /\b(electronics?|computers?|laptop|usb(-c)?|charger|charging cable|headphones|earbuds|hdmi|router|ssd)\b/i],
  ["shopping.clothing", /\b(apparel|clothing|shoes|socks|shirts?|t-shirts?|jeans|jacket|sweater|dress|gloves)\b/i],
  ["personal.pets", /\b(pets?|pet supplies|dogs?|cat (food|litter|toys?)|kitten|puppy)\b/i],
  ["entertainment.media", /\b(books?|paperback|hardcover|blu-ray|vinyl)\b/i],
  ["entertainment.hobbies", /\b(toys?|board games?|puzzles?|crafts?|yarn)\b/i],
  ["health.fitness", /\b(dumbbells?|yoga|resistance bands?|kettlebells?)\b/i],
];

const only = (text: string | null): string | null => {
  if (!text) return null;
  const hits = WORDS.filter(([, words]) => words.test(text));
  return hits.length === 1 ? hits[0]![0] : null;
};

/** What an item's own words say it is, or null when they say nothing or two things. */
export const categoryFromWords = (item: Pick<SplitItem, "name" | "department">): string | null => only(item.department) ?? only(item.name);

/** Share out a whole number of cents by weight: the parts always add up to it. Weights are above zero. */
export function shareOut(total: number, weights: number[]): number[] {
  const sum = weights.reduce((n, w) => n + w, 0);
  const exact = weights.map((w) => (total * w) / sum);
  const parts = exact.map(Math.floor);
  const order = exact.map((x, i) => ({ i, rest: x - Math.floor(x) })).sort((a, b) => b.rest - a.rest || a.i - b.i);
  const left = total - parts.reduce((n, p) => n + p, 0);
  for (let k = 0; k < left; k++) parts[order[k % order.length]!.i]!++;
  return parts;
}

/**
 * The parts for a charge of `cents` (negative) that bought these items, or
 * null when there's nothing to propose: one category, an item without a price,
 * or prices too far from what was paid. Pure.
 */
export function proposeSplit(cents: number, items: SplitItem[], categoryOf: (item: SplitItem) => string | null): Omit<SuggestedPart, "category_name">[] | null {
  const paid = Math.abs(cents);
  const listed = items.reduce((n, i) => n + i.total_cents, 0);
  if (items.length < 2 || !paid || items.some((i) => i.total_cents <= 0) || Math.abs(paid - listed) > paid * MOST_GAP) return null;
  const groups = new Map<string | null, SplitItem[]>();
  for (const i of items) {
    const id = categoryOf(i);
    groups.set(id, [...(groups.get(id) ?? []), i]);
  }
  if (groups.size < 2) return null;
  const list = [...groups].map(([category_id, own]) => ({ category_id, own, sum: own.reduce((n, i) => n + i.total_cents, 0) }));
  // The biggest first, and what still needs a category last.
  list.sort((a, b) => Number(a.category_id === null) - Number(b.category_id === null) || b.sum - a.sum || (a.category_id! < b.category_id! ? -1 : 1));
  const amounts = shareOut(paid, list.map((g) => g.sum));
  if (amounts.some((a) => a <= 0)) return null;
  return list.map((g, n) => ({ category_id: g.category_id, amount_cents: Math.sign(cents) * amounts[n]!, items: g.own.map((i) => i.name) }));
}

export interface SplitCandidate {
  transaction_id: string;
  amount_cents: number;
  category_id: string | null;
  items: SplitItem[];
}

const same = (name: string) => name.trim().toLowerCase();

/** What each of these items was filed under last time, when a person or Claude filed it: alone on a charge, or named in one part of a split. */
async function filedBefore(db: SqlDriver, names: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (let at = 0; at < names.length; at += 400) {
    const some = names.slice(at, at + 400);
    const rows = await db.all<{ name: string; whole: string | null; parts: string | null }>(
      `SELECT i.name,
         CASE WHEN t.is_split_parent = 0 AND t.category_source IN ('manual', 'claude') THEN t.category_id END AS whole,
         CASE WHEN t.is_split_parent = 1 THEN (SELECT json_group_array(json_object('note', p.note, 'category', p.category_id)) FROM transactions p WHERE p.parent_id = t.id AND p.removed_at IS NULL) END AS parts
       FROM order_items i JOIN order_matches om ON om.order_id = i.order_id AND om.kind = 'charge' AND om.confidence = 'exact' AND om.item_ids LIKE '%"' || i.id || '"%'
         JOIN transactions t ON t.id = om.transaction_id
       WHERE LOWER(TRIM(i.name)) IN (${some.map(() => "?").join(",")}) AND t.removed_at IS NULL
         AND (t.is_split_parent = 1 OR json_array_length(om.item_ids) = 1)
       ORDER BY t.posted_date, t.id`,
      some,
    );
    for (const r of rows) {
      const parts = r.parts ? (JSON.parse(r.parts) as { note: string | null; category: string | null }[]) : [];
      const named = parts.filter((p) => p.note?.toLowerCase().includes(same(r.name)));
      const category = r.whole ?? (named.length === 1 ? named[0]!.category : null);
      if (category && category !== UNCATEGORIZED) out.set(same(r.name), category);
    }
  }
  return out;
}

/** The split each of these charges could have, for those that bought things of more than one kind. */
export async function suggestSplits(db: SqlDriver, candidates: SplitCandidate[]): Promise<Map<string, SuggestedPart[]>> {
  const out = new Map<string, SuggestedPart[]>();
  const able = candidates.filter((c) => c.items.length > 1);
  if (!able.length) return out;
  const names = new Map((await db.all<{ id: string; name: string }>("SELECT id, name FROM categories WHERE hidden = 0")).map((c) => [c.id, c.name]));
  const before = await filedBefore(db, [...new Set(able.flatMap((c) => c.items.map((i) => same(i.name))))]);
  const known = (id: string | null | undefined) => (id && id !== UNCATEGORIZED && names.has(id) ? id : null);
  for (const c of able) {
    const parts = proposeSplit(c.amount_cents, c.items, (i) => known(before.get(same(i.name))) ?? known(categoryFromWords(i)) ?? known(c.category_id));
    if (parts) out.set(c.transaction_id, parts.map(({ category_id, ...p }) => ({ category_id, category_name: category_id && names.get(category_id)!, ...p })));
  }
  return out;
}
