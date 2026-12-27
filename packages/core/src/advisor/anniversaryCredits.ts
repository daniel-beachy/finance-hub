import { describeCredit, detectBenefits } from "./benefits.ts";
import type { Detector } from "./types.ts";

/** Card credits and other benefits whose year starts on an anniversary, not January 1. */
export const anniversaryCreditsDetector: Detector = {
  name: "anniversary_credits",
  detect: (db, today) => detectBenefits(db, today, (b) => !!b.resets_on, describeCredit),
};
