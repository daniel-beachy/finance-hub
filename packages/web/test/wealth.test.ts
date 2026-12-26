import { describe, expect, it } from "vitest";
import { amountText, parseDollars } from "../src/components/wealth.tsx";

describe("the balance editor", () => {
  it("keeps an overdrawn balance negative when it's saved unchanged", () => {
    expect(amountText(-5_000)).toBe("-50.00");
    expect(parseDollars(amountText(-5_000))).toBe(-5_000);
    expect(parseDollars(amountText(123_456))).toBe(123_456);
  });

  it("shows what's owed on a loan or card without a sign", () => {
    expect(amountText(-5_000, true)).toBe("50.00");
  });
});
