import { beforeEach, describe, expect, it } from "vitest";
import {
  benefitAlerts,
  type CoreDeps,
  classifyDocument,
  type DocumentStore,
  deriveBenefits,
  importDocument,
  listAlerts,
  listFindings,
  listBenefits,
  readEnrollment,
  readSpd,
  recordBenefitUse,
  refreshAlerts,
  saveBenefit,
  undo,
} from "../src/index.ts";
import { makeDeps } from "./helpers.ts";

// Every name, employer and number here is made up.

describe("a new plan year", () => {
  const me = "owner-1";
  const spouse = "owner-2";

  it("switches over on January 1 in local time, with nothing imported", async () => {
    const { deps } = await makeDeps(undefined);
    deps.documents = memoryStore();
    let clock = "2026-11-20T20:00:00Z";
    deps.now = () => new Date(clock);
    await deps.db.run("INSERT INTO owners (id, name) VALUES (?, ?)", [spouse, "Jordan Sample"]);
    await importDocument(deps, { name: "spd.pdf", bytes: pdf(SPD) });
    const thisYear = ENROLLMENT.replaceAll("01/01/2027", "01/01/2026").replace("11/16/2026", "11/16/2025");
    // Next year's enrollment drops Jordan from vision.
    const nextYear = ENROLLMENT.replace(/  Jordan B Sample {2,}Yes\n  Effective Date: 01\/01\/2027\n/, "");
    expect(nextYear).not.toBe(ENROLLMENT);
    await importDocument(deps, { name: "2026.pdf", bytes: pdf(thisYear) });
    await importDocument(deps, { name: "2027.pdf", bytes: pdf(nextYear) });
    const glasses = async (day: string) => (await listBenefits(deps.db, day, { person: spouse })).filter((b) => b.name === "Glasses and contacts" && b.status === "active").length;
    await refreshAlerts(deps);
    expect(await glasses("2026-12-10")).toBe(1);
    // Late on December 31 in the west it's already January in UTC.
    const zone = process.env.TZ;
    process.env.TZ = "America/Los_Angeles";
    try {
      clock = "2027-01-01T03:00:00Z";
      await refreshAlerts(deps);
      expect(await glasses("2026-12-31")).toBe(1);
      clock = "2027-01-01T12:00:00Z";
      await refreshAlerts(deps);
      expect(await glasses("2027-02-01")).toBe(0);
      expect((await listBenefits(deps.db, "2027-02-01", { person: me })).some((b) => b.name === "Glasses and contacts")).toBe(true);
    } finally {
      if (zone === undefined) delete process.env.TZ;
      else process.env.TZ = zone;
    }
  });
});

/** Pieces of a corporate Summary Plan Description, the way `pdftotext -layout` prints them. */
const SPD = `Contoso Widgets 2026 Summary Plan Description
Vision
How the plan works
Contoso Widgets Corporation (hereinafter, “Employer”) has selected EyeMed Vision Care, LLC (“EyeMed”) as your vision
benefits administrator.
BENEFIT                                                                       IN-NETWORK                        OUT-OF-NETWORK
Exam With Dilation as Necessary                                               $10 copay                          Up to $40
Exam $10 copay Up to $40
MATERIAL ALLOWANCE (DECLINING BALANCE)                                       $300 Allowance                         Up to $200
Frame, Lens, and Lens Options                                       $0 copay; 20% off balance over                      N/A
EYE SURGERY
LASIK or PRK from U.S. Laser Network                                          $800 Allowance                     Up to $800
\f
Dental
Delta Dental of Washington administers the plan.
Two prophylaxes are covered in each calendar year. Services include cleaning, removal of plaque.
\f
Health care FSA
For the 2026 calendar year, you may carry over up to $640 in unused General Purpose or Limited Purpose Healthcare
FSA funds to the next year. You have 90 days from the end of the year to file claims for expenses.
`;

const ENROLLMENT = `          Benefit Summary Generated On 11/16/2026 At 04:05:45 CST

Name                          Alex Q Sample
Dependents - 1

Name               Relationship                Gender     Date of Birth
Jordan B Sample    Spouse/Domestic Partner     Female     01/01/1990
Future as of 01/01/2027

 Vision - EyeMed
                                                                       Semi-
  Alex Q Sample                                                            Yes
  Effective Date: 01/01/2027
  Jordan B Sample                                                          Yes
  Effective Date: 01/01/2027

Dental - Dental Plus Plan - Delta Dental
                                                                       Semi-
Alex Q Sample                                                             Yes
Jordan B Sample                                                           Yes

 Flexible Spending Accounts (healthcare) - Limited Purpose
 Flexible Spending Account
                                                                             $125.00
                                                                               Semi-
                                                                            Monthly
  Effective Date                                                           01/01/2027

 Flexible Spending Account (dependent care) - Coverage Waived
`;

function memoryStore(): DocumentStore {
  const files = new Map<string, Uint8Array>();
  return {
    async pages(bytes) {
      return new TextDecoder().decode(bytes).replace(/^%PDF-1\.4\n/, "").split("\f");
    },
    async save(rel, bytes) {
      files.set(rel, bytes);
      return rel;
    },
    async read(rel) {
      return files.get(rel)!;
    },
  };
}
const pdf = (text: string) => new TextEncoder().encode(`%PDF-1.4\n${text}`);

describe("benefit plan documents", () => {
  it("reads vision, dental and FSA terms from an SPD", () => {
    expect(readSpd(SPD)).toMatchObject({
      type: "spd",
      plan_year: 2026,
      employer: "Contoso Widgets",
      vision: { provider: "EyeMed", materials_cents: 30000, materials_out_of_network_cents: 20000, exams_per_year: 1, exam_out_of_network_cents: 4000, surgery_cents: 80000 },
      dental: { provider: "Delta Dental", cleanings_per_year: 2 },
      fsa: { carryover_cents: 64000, claim_days: 90 },
    });
  });

  it("reads who is on which plan, and the FSA election", () => {
    const e = readEnrollment(ENROLLMENT);
    expect(e.plan_year).toBe(2027);
    expect(e.enrollment).toMatchObject({
      employee: "Alex Q Sample",
      dependents: [{ name: "Jordan B Sample", relationship: "Spouse/Domestic Partner" }],
      fsa: [{ name: "Limited-purpose FSA", limited_purpose: true, per_paycheck_cents: 12500, paychecks_per_year: 24, annual_cents: 300000, effective: "2027-01-01" }],
    });
    expect(e.enrollment!.plans.map((p) => [p.type, p.provider, p.members])).toEqual([
      ["vision", "EyeMed", ["Alex Q Sample", "Jordan B Sample"]],
      ["dental", "Delta Dental", ["Alex Q Sample", "Jordan B Sample"]],
    ]);
  });

  it("files a benefits booklet as benefits", () => {
    const c = classifyDocument("CONTOSO WIDGETS\nBENEFITS\nSUMMARY\nEffective January 1, 2027\nWe are pleased to offer you medical coverage", "booklet.pdf");
    expect(c?.kind).toBe("benefits");
  });
});

describe("benefits", () => {
  let deps: CoreDeps;
  const me = "owner-1";
  const spouse = "owner-2";
  beforeEach(async () => {
    ({ deps } = await makeDeps(undefined));
    deps.documents = memoryStore();
    await deps.db.run("INSERT INTO owners (id, name) VALUES (?, ?)", [spouse, "Jordan Sample"]);
    await importDocument(deps, { name: "spd.pdf", bytes: pdf(SPD) });
    await importDocument(deps, { name: "enrollment.pdf", bytes: pdf(ENROLLMENT) });
  });

  const find = async (person: string, name: string, today = "2026-12-10") =>
    (await listBenefits(deps.db, today, { person })).find((b) => b.name === name)!;

  it("fills benefits for everyone covered from the documents", async () => {
    const all = await listBenefits(deps.db, "2026-12-10");
    expect(all.map((b) => `${b.person} ${b.name}`).sort()).toEqual(
      [
        `${me} 2027 FSA money`,
        `${me} Cleanings`,
        `${me} Eye exam`,
        `${me} Glasses and contacts`,
        `${me} LASIK or PRK`,
        `${spouse} Cleanings`,
        `${spouse} Eye exam`,
        `${spouse} Glasses and contacts`,
        `${spouse} LASIK or PRK`,
      ].sort(),
    );
    const glasses = await find(spouse, "Glasses and contacts");
    expect(glasses).toMatchObject({ plan: "EyeMed vision", amount_cents: 30000, left_cents: 30000, at_risk_cents: 30000, period_end: "2026-12-31", days_left: 21, status: "active" });
    expect(glasses.person_name).toBe("Jordan");
    const fsa = await find(me, "2027 FSA money");
    expect(fsa).toMatchObject({ status: "upcoming", amount_cents: 300000, carryover_cents: 64000, period_start: "2027-01-01" });
    expect((await find(me, "2027 FSA money", "2027-06-01")).claims_by).toBe("2028-03-30");
  });

  it("warns about three months out and again in the last three weeks", async () => {
    expect(await benefitAlerts(deps.db, "2026-09-29")).toHaveLength(0);
    const notice = await benefitAlerts(deps.db, "2026-09-30");
    expect(notice).toHaveLength(4);
    expect(notice.every((a) => a.data.stage === "notice")).toBe(true);
    const final = await benefitAlerts(deps.db, "2026-12-10");
    expect(final.every((a) => a.data.stage === "final")).toBe(true);
    const vision = final.find((a) => a.data.person === spouse && a.data.plan === "EyeMed vision")!;
    expect(vision.message).toBe(
      "Last call: Jordan's EyeMed vision: the whole $300 glasses and contacts allowance and the eye exam are still unused, and it resets on Dec 31 (21 days).",
    );
    // Importing the documents already raised this year's (the clock reads Nov 10), as findings in place of the alerts.
    expect((await listAlerts(deps.db)).filter((a) => a.kind === "benefit")).toHaveLength(0);
    expect((await listFindings(deps.db, "2026-11-10")).map((f) => f.key).sort()).toEqual(notice.map((a) => a.key.replace(/:notice$/, "")).sort());
  });

  it("counts uses, clears the alert when nothing is left to lose, and undoes", async () => {
    const glasses = await find(me, "Glasses and contacts");
    const exam = await find(me, "Eye exam");
    await recordBenefitUse(deps, { benefit_id: glasses.id, used_on: "2026-11-05", amount_cents: 12000, note: "Frames" });
    expect(await find(me, "Glasses and contacts")).toMatchObject({ used_cents: 12000, left_cents: 18000, at_risk_cents: 18000 });
    const partial = (await benefitAlerts(deps.db, "2026-12-10")).find((a) => a.data.person === me && a.data.plan === "EyeMed vision")!;
    expect(partial.message).toContain("$180 of the $300 glasses and contacts allowance and the eye exam are still unused");

    await recordBenefitUse(deps, { benefit_id: glasses.id, used_on: "2026-11-06", amount_cents: 18000 });
    const r = await recordBenefitUse(deps, { benefit_id: exam.id, used_on: "2026-11-06" });
    expect((await find(me, "Eye exam")).left_visits).toBe(0);
    const isMine = (a: { data: Record<string, unknown> }) => a.data.person === me && a.data.plan === "EyeMed vision";
    expect((await benefitAlerts(deps.db, "2026-12-10")).some(isMine)).toBe(false);

    await undo(deps, r.batch_id!);
    expect((await find(me, "Eye exam")).left_visits).toBe(1);
    expect((await benefitAlerts(deps.db, "2026-12-10")).some(isMine)).toBe(true);
  });

  it("caps what's left out of network at the plan's lower out-of-network amount", async () => {
    await deps.db.run("UPDATE benefits SET out_of_network_cents = 20000 WHERE name = 'Glasses and contacts'");
    const glasses = await find(me, "Glasses and contacts");
    const left = async () => {
      const b = await find(me, "Glasses and contacts");
      return [b.left_cents, b.left_out_of_network_cents];
    };
    // $300 in network, $200 out of network, one allowance.
    expect(await left()).toEqual([30000, 20000]);
    // In network only: $120 used of $300, and of the $200 that would apply out of network.
    const inside = await recordBenefitUse(deps, { benefit_id: glasses.id, used_on: "2026-11-05", amount_cents: 12000 });
    expect(await left()).toEqual([18000, 8000]);
    // Both: one purchase out of network caps the whole year at $200.
    const outside = await recordBenefitUse(deps, { benefit_id: glasses.id, used_on: "2026-11-06", amount_cents: 5000, out_of_network: true });
    expect(await left()).toEqual([3000, 3000]);
    // Out of network only.
    await undo(deps, inside.batch_id!);
    expect(await left()).toEqual([15000, 15000]);
    await undo(deps, outside.batch_id!);
    // More used in network than the lower amount: nothing is left out of network, and never less than zero.
    await recordBenefitUse(deps, { benefit_id: glasses.id, used_on: "2026-11-07", amount_cents: 25000 });
    expect(await left()).toEqual([5000, 0]);
  });

  it("starts a calendar-year allowance over in January", async () => {
    const glasses = await find(me, "Glasses and contacts");
    await recordBenefitUse(deps, { benefit_id: glasses.id, used_on: "2026-11-05", amount_cents: 30000 });
    expect((await find(me, "Glasses and contacts", "2026-12-10")).left_cents).toBe(0);
    expect((await find(me, "Glasses and contacts", "2027-01-02")).left_cents).toBe(30000);
  });

  it("says 'is' for one visit left", async () => {
    const cleanings = await find(me, "Cleanings");
    await recordBenefitUse(deps, { benefit_id: cleanings.id, used_on: "2026-05-12" });
    const dental = (await benefitAlerts(deps.db, "2026-12-10")).find((a) => a.data.person === me && a.data.plan === "Delta Dental")!;
    expect(dental.message).toContain("1 of 2 cleanings is still unused");
  });

  it("refuses a money use without an amount", async () => {
    const glasses = await find(me, "Glasses and contacts");
    await expect(recordBenefitUse(deps, { benefit_id: glasses.id, used_on: "2026-11-05" })).rejects.toThrow(/amount_cents/);
  });

  it("leaves a benefit someone edited alone when the documents are read again", async () => {
    const glasses = await find(me, "Glasses and contacts");
    await saveBenefit(deps, { id: glasses.id, amount_cents: 35000 });
    await deriveBenefits(deps);
    expect(await find(me, "Glasses and contacts")).toMatchObject({ amount_cents: 35000, source: "user" });
    expect((await find(spouse, "Glasses and contacts")).amount_cents).toBe(30000);
  });
});
