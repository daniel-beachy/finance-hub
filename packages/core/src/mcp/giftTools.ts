import { refreshAlerts } from "../alerts.ts";
import { localDate } from "../deps.ts";
import { InvalidInput } from "../errors.ts";
import { type GiftInput, type GiftMatchInput, listGifts, MATCH_STATUSES, saveGift, updateGiftMatch } from "../gifts.ts";
import type { ToolDef } from "./tools.ts";

/** Gifts to charity and the employer match on each (docs/PLAN.md section 13, F12). */

const text = (description: string) => ({ type: "string", description });
const orNull = (s: Record<string, unknown>) => ({ ...s, type: [s.type, "null"] });
const cents = (description: string) => ({ type: "integer", description });
const day = (description: string) => ({ type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$", description });
const object = (properties: Record<string, Record<string, unknown>>, required: string[] = []) => ({ type: "object", properties, required, additionalProperties: false });

type Args = Record<string, unknown>;
/** The fields given, checked: text stays text, and a whole number sent as text is taken as one. */
function take(a: Args, texts: string[], numbers: string[], nullable: string[]): Args {
  const out: Args = {};
  for (const k of [...texts, ...numbers]) {
    let v = a[k];
    if (v === undefined) continue;
    if (v === null) {
      if (!nullable.includes(k)) throw new InvalidInput(`${k} can't be empty`);
    } else if (numbers.includes(k)) {
      if (typeof v === "string" && /^-?\d{1,15}$/.test(v.trim())) v = Number(v);
      if (!Number.isInteger(v)) throw new InvalidInput(`${k} must be a whole number of cents`);
    } else if (typeof v !== "string") throw new InvalidInput(`${k} must be text`);
    out[k] = v;
  }
  return out;
}

export const GIFT_TOOLS: ToolDef[] = [
  {
    name: "gifts",
    description:
      "Gifts to charity in a year: charity, amount, receipt, the charge, and the employer match (match_status none, to_request, requested, paid, declined). proposed lists charges filed under Charity that aren't a gift here yet: add each with save_gift and its transaction_id, or recategorize it if it isn't a gift. possible_charges means more than one charge fits a gift, so ask which. receipt_needed marks a gift of $250 or more with no receipt attached. totals has what was given and matched. deduction is the year's limit for people who take the standard deduction, for cash gifts, and how much is used; null when the year's figures aren't on file. A match is the employer's money, never the user's income, spending or deduction. Cents.",
    inputSchema: object({ year: { type: "integer", description: "Defaults to this year" } }),
    readOnly: true,
    run: async (ctx, a) => listGifts(ctx.read, localDate(ctx.deps.now()), { year: take(a, [], ["year"], []).year as number | undefined }),
  },
  {
    name: "save_gift",
    description:
      "Add a gift to charity, or change one by id. With only transaction_id, the charity, date, amount and person come from that charge. A gift entered without a charge finds it when it posts (same amount within 10 days). document_id attaches a receipt already in documents. remove true takes a gift off the list. A new gift starts with a match to request when this person's employer matched earlier gifts. Returns gift_id, and batch_id for undo.",
    inputSchema: object({
      id: text("Gift to change; leave out to add one"),
      person_name: text("Who gave it"),
      charity: text("The charity's name"),
      date: day("The day it was given"),
      amount_cents: cents("What was given, in cents"),
      ein: orNull(text("The charity's tax id, like 12-3456789")),
      transaction_id: orNull(text("The charge it was paid with")),
      document_id: orNull(text("Its receipt, from documents")),
      note: orNull(text("Note")),
      remove: { type: "boolean", description: "true to take it off the list" },
    }),
    readOnly: false,
    async run(ctx, a) {
      const input = take(a, ["id", "person_name", "charity", "date", "ein", "transaction_id", "document_id", "note"], ["amount_cents"], ["ein", "transaction_id", "document_id", "note"]) as GiftInput;
      const r = await saveGift(ctx.deps, { ...input, remove: a.remove === true || a.remove === "true" }, { actor: "claude" });
      await refreshAlerts(ctx.deps);
      return r;
    },
  },
  {
    name: "update_gift_match",
    description:
      "Move the employer match on a gift to another stage, or fill in its amount and dates: status none (the employer doesn't match it), to_request (still to ask for), requested, paid, declined. requested and paid take today's date when none is given. due_on is the employer's last day to ask. The match shows in Needs you while it waits to be requested, and again if it isn't paid 90 days after. Never guess match_cents. Returns batch_id for undo.",
    inputSchema: object(
      {
        id: text("The gift's id"),
        status: { type: "string", enum: [...MATCH_STATUSES] },
        match_cents: orNull(cents("What the employer gives, in cents")),
        requested_on: orNull(day("The day it was requested")),
        paid_on: orNull(day("The day it was paid")),
        due_on: orNull(day("The employer's last day to ask")),
      },
      ["id"],
    ),
    readOnly: false,
    async run(ctx, a) {
      const input = take(a, ["id", "status", "requested_on", "paid_on", "due_on"], ["match_cents"], ["match_cents", "requested_on", "paid_on", "due_on"]);
      if (!input.id) throw new InvalidInput("id is required");
      const r = await updateGiftMatch(ctx.deps, input as unknown as GiftMatchInput, { actor: "claude" });
      await refreshAlerts(ctx.deps);
      return r;
    },
  },
];
