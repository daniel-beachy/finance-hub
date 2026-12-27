import { describe, expect, it } from "vitest";
import { type Draft, draftFrom, ruleFrom } from "../src/components/rules.tsx";

const draft = (patch: Partial<Draft> = {}): Draft => ({ ...draftFrom({ merchant_key: "BLUE DOOR PIZZA" }, "food.restaurants"), ...patch });

describe("the rule form", () => {
  it("refuses an amount it can't read instead of dropping the limit", () => {
    for (const text of ["20 dollars", "-5", "abc", "1.2.3"]) {
      expect(ruleFrom(draft({ max: text }), {}).problems.max).toMatch(/amount/);
      expect(ruleFrom(draft({ min: text }), {}).problems.min).toMatch(/amount/);
    }
  });

  it("reads amounts, and takes blank as no limit", () => {
    expect(ruleFrom(draft({ min: "$5", max: "1,020.50" }), {})).toEqual({
      problems: {},
      body: { match: { merchant_key: "BLUE DOOR PIZZA", amount_min_cents: 500, amount_max_cents: 102_050 }, category_id: "food.restaurants", priority: 100 },
    });
    const blank = ruleFrom(draft({ min: " ", max: "" }), {});
    expect(blank.problems).toEqual({});
    expect(blank.body.match).toEqual({ merchant_key: "BLUE DOOR PIZZA" });
  });

  it("sends no priority when it's blank, and refuses one it can't read", () => {
    expect("priority" in ruleFrom(draft({ priority: "" }), {}).body).toBe(false);
    expect(ruleFrom(draft({ priority: "0" }), {}).body.priority).toBe(0);
    for (const text of ["first", "1.5", "-1"]) expect(ruleFrom(draft({ priority: text }), {}).problems.priority).toMatch(/whole number/);
  });
});
