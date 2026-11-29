/**
 * §3 and §3.1: the deficit ledger and its replay.
 *
 * The structural-pool predicate is stream B's (`isStructuralPoolDish` in
 * `pools.ts`); it is not imported here. `structuralPoolIds` below is a **test-local**
 * approximation on the fields §5 names, enough to distinguish a lunch star, a carb, a
 * breakfast main, a Saturday treat, a dessert and a fruit from a companion-only dish.
 * `seedLedger` and `replayLedger` take the id set as a parameter, so stream D wires
 * B's real predicate in without touching this module.
 *
 * Stream D owns `engine/test/v6/loadRecordFixture.ts`; until it exists the fixtures
 * are read here with `readFileSync` and a type assertion, as the stream brief says.
 */

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { Dish, Season } from "../../src/data/schemas.js";
import type { Ledger, Pick, RecordWeek } from "../../src/v6/types.js";
import {
  PLANNED_OCCASIONS,
  accrue,
  charge,
  chargePlanPresence,
  chargePresence,
  clampToCap,
  deficitIn,
  emptyLedger,
  presenceDays,
  presenceDeficitIn,
  presenceKey,
  reconcile,
  refund,
  replayLedger,
  seedLedger,
} from "../../src/v6/ledger.js";
import {
  countedPicksOfWeek,
  deriveOccasionSeries,
  deriveRecordStats,
  rateIn,
} from "../../src/v6/record.js";
import { loadLiveData } from "../loadLive.js";

const fixturesDir = resolve(dirname(fileURLToPath(import.meta.url)), "fixtures");

function loadFixture(name: string): RecordWeek[] {
  return JSON.parse(readFileSync(resolve(fixturesDir, `${name}.json`), "utf8")) as RecordWeek[];
}

const library: Dish[] = loadLiveData().library;
const record = loadFixture("record-8weeks");
const reconcileRecord = loadFixture("record-reconcile");
const SEASON: Season = "Monsoon";

/** The week after the record's last served week: where the cold start sits. */
const CUTOVER = "2026-08-17";

function idOf(name: string): number {
  const dish = library.find((candidate) => candidate.name.toLowerCase() === name.toLowerCase());
  if (!dish) throw new Error(`no library dish named ${name}`);
  return dish.id;
}

const FISH_TIKKA = idOf("Fish tikka");
const MANGO = idOf("Mango bowl");
const ONION_TOMATO_SALAD = idOf("Onion tomato salad");
const CHICKEN_MASALA_GRAVY = idOf("Chicken masala gravy");
const ROTI = idOf("Roti");
const BREAD_OMELETTE = idOf("Bread omelette");

/**
 * A test-local stand-in for stream B's `isStructuralPoolDish`, on the fields §5
 * names: lunch stars (HP-tagged, or Gravy dish, Keto or Complete meal at Lunch),
 * carbs (Rice, Chapati or Bread at Lunch), breakfast mains (§5.2: a Breakfast dish
 * that is not an Accompaniment and not a bare Bread or Paratha carb), desserts and
 * fruit. Saturday treats reach the set through the record: any dish the record shows
 * as a Saturday main is structural in its Saturday scope.
 */
function structuralPoolIds(dishes: readonly Dish[]): Set<number> {
  const ids = new Set<number>();
  for (const dish of dishes) {
    const star =
      dish.time === "Lunch" &&
      (dish.tags.includes("HP") ||
        dish.category === "Gravy dish" ||
        dish.category === "Keto" ||
        dish.category === "Complete meal");
    const carb =
      dish.time === "Lunch" &&
      (dish.category === "Rice" || dish.category === "Chapati" || dish.category === "Bread");
    const bareCarb =
      (dish.category === "Bread" || dish.category === "Paratha") &&
      !dish.tags.includes("complete_carb");
    const breakfastMain =
      dish.time === "Breakfast" && dish.category !== "Accompaniment" && !bareCarb;
    if (star || carb || breakfastMain || dish.category === "Dessert" || dish.category === "Fruit") {
      ids.add(dish.id);
    }
  }
  return ids;
}

const STRUCTURAL = structuralPoolIds(library);
const ELIGIBLE = new Set(
  library
    .filter(
      (dish) => dish.active === "Yes" && (dish.seasons === "All" || dish.seasons.includes(SEASON)),
    )
    .map((dish) => dish.id),
);

const stats = deriveRecordStats(record, library, SEASON);
const series = deriveOccasionSeries(record, SEASON);

function serialize(ledger: Ledger): string {
  return JSON.stringify([...ledger.deficits]);
}

describe("the cold start (§3)", () => {
  const seeded = seedLedger(stats, CUTOVER, STRUCTURAL, 1, series);

  it("backdates accrual from the dish's last as-eaten week", () => {
    // Fish tikka last ate on 2026-08-03; the one week between then and the cutover
    // (2026-08-10, whose Monday was skipped) carries 4 weekday lunch occasions.
    const rate = rateIn(stats, FISH_TIKKA, "weekdayLunch") as number;
    expect(deficitIn(seeded, FISH_TIKKA, "weekdayLunch")).toBeCloseTo(rate * 4, 10);
    expect(deficitIn(seeded, FISH_TIKKA, "weekdayLunch")).toBeLessThan(1);
  });

  it("caps the seed at one banked serving", () => {
    // Mango's fruit rate is 11/44; the 5 non-skipped days of 2026-08-10 would bank
    // 1.25 servings, which the cap holds at 1.
    const rate = rateIn(stats, MANGO, "fruit") as number;
    expect(rate * 5).toBeGreaterThan(1);
    expect(deficitIn(seeded, MANGO, "fruit")).toBe(1);
  });

  it("seeds a companion-only dish at zero", () => {
    // Onion tomato salad is a Category Accompaniment: an optional-slot dish, and §3
    // seeds only structural pools, so it starts flat however long ago it was eaten.
    expect(STRUCTURAL.has(ONION_TOMATO_SALAD)).toBe(false);
    expect(deficitIn(seeded, ONION_TOMATO_SALAD, "weekdayLunch")).toBe(0);
  });

  it("gives a dish no entry in a scope it is absent from", () => {
    expect(deficitIn(seeded, FISH_TIKKA, "weekdayBreakfast")).toBeUndefined();
    expect(deficitIn(seeded, MANGO, "weekdayLunch")).toBeUndefined();
  });

  it("seeds optional pools too under the seedOptionalPools variant", () => {
    const everything = new Set(stats.perDish.keys());
    const wide = seedLedger(stats, CUTOVER, everything, 1, series);
    expect(deficitIn(wide, ONION_TOMATO_SALAD, "weekdayLunch")).toBeGreaterThan(0);
  });

  it("caps a whole scope at one week of the pool's combined rate under the pool cap", () => {
    const pooled = seedLedger(stats, CUTOVER, STRUCTURAL, "pool", series);
    const budget =
      [...stats.perDish.keys()]
        .filter((dishId) => STRUCTURAL.has(dishId))
        .reduce((sum, dishId) => sum + (rateIn(stats, dishId, "weekdayLunch") ?? 0), 0) *
      PLANNED_OCCASIONS.weekdayLunch;
    const total = [...pooled.deficits]
      .filter(([key]) => key.endsWith(":weekdayLunch") && STRUCTURAL.has(Number(key.split(":")[0])))
      .reduce((sum, [, value]) => sum + value, 0);
    expect(total).toBeLessThanOrEqual(budget + 1e-9);
    expect(total).toBeGreaterThan(0);
  });
});

describe("accrual (§3)", () => {
  it("adds rate x planned occasions in every scope the dish is present in", () => {
    const after = accrue(emptyLedger(), stats, ELIGIBLE, PLANNED_OCCASIONS);
    const lunchRate = rateIn(stats, FISH_TIKKA, "weekdayLunch") as number;
    const saturdayRate = rateIn(stats, FISH_TIKKA, "saturday") as number;
    expect(deficitIn(after, FISH_TIKKA, "weekdayLunch")).toBeCloseTo(lunchRate * 5, 10);
    expect(deficitIn(after, FISH_TIKKA, "saturday")).toBeCloseTo(saturdayRate * 1, 10);
  });

  it("freezes an ineligible dish's deficit instead of decaying it", () => {
    const seeded = seedLedger(stats, CUTOVER, STRUCTURAL, 1, series);
    const before = deficitIn(seeded, FISH_TIKKA, "weekdayLunch") as number;
    const withoutFish = new Set(ELIGIBLE);
    withoutFish.delete(FISH_TIKKA);
    const after = accrue(seeded, stats, withoutFish, PLANNED_OCCASIONS);
    expect(deficitIn(after, FISH_TIKKA, "weekdayLunch")).toBe(before);
    // Every other dish still moved, so the freeze is the dish's and not the ledger's.
    expect(deficitIn(after, ROTI, "weekdayLunch")).toBeGreaterThan(
      deficitIn(seeded, ROTI, "weekdayLunch") as number,
    );
  });

  it("does not accrue a scope the dish is absent from", () => {
    const after = accrue(emptyLedger(), stats, ELIGIBLE, PLANNED_OCCASIONS);
    expect(deficitIn(after, MANGO, "weekdayLunch")).toBeUndefined();
  });
});

describe("charge and refund (§3)", () => {
  it("takes one serving out and puts one back, without mutating the input", () => {
    const start = accrue(emptyLedger(), stats, ELIGIBLE, PLANNED_OCCASIONS);
    const before = deficitIn(start, FISH_TIKKA, "weekdayLunch") as number;
    const charged = charge(start, FISH_TIKKA, "weekdayLunch");
    expect(deficitIn(charged, FISH_TIKKA, "weekdayLunch")).toBeCloseTo(before - 1, 10);
    expect(deficitIn(start, FISH_TIKKA, "weekdayLunch")).toBe(before);
    expect(deficitIn(refund(charged, FISH_TIKKA, "weekdayLunch"), FISH_TIKKA, "weekdayLunch")).toBe(
      before,
    );
  });

  it("charges a dish that had no ledger in the scope down to minus one", () => {
    expect(deficitIn(charge(emptyLedger(), 42, "saturday"), 42, "saturday")).toBe(-1);
  });

  it("charges only the scope the dish was placed in", () => {
    const charged = charge(emptyLedger(), FISH_TIKKA, "saturday");
    expect(deficitIn(charged, FISH_TIKKA, "weekdayLunch")).toBeUndefined();
  });
});

describe("reconciliation (§3)", () => {
  const week = reconcileRecord.find((row) => row.weekStart === "2026-08-17") as RecordWeek;

  it("charges a swap-in the plan did not contain", () => {
    // The plan led Monday lunch with fish tikka; the household ate a chicken gravy.
    const after = reconcile(emptyLedger(), week, library, SEASON);
    expect(deficitIn(after, CHICKEN_MASALA_GRAVY, "weekdayLunch")).toBe(-1);
  });

  it("leaves a placed-then-swapped-out dish charged, with no refund", () => {
    // The engine charged fish tikka when it placed it. Reconciliation must not give
    // that serving back: the placement consumed its turn (§3, no refund).
    const placed = charge(emptyLedger(), FISH_TIKKA, "weekdayLunch");
    const after = reconcile(placed, week, library, SEASON);
    expect(deficitIn(after, FISH_TIKKA, "weekdayLunch")).toBe(-1);
  });

  it("does not charge a dish the plan already contained", () => {
    const after = reconcile(emptyLedger(), week, library, SEASON);
    expect(deficitIn(after, ROTI, "weekdayLunch")).toBeUndefined();
    expect(deficitIn(after, BREAD_OMELETTE, "weekdayBreakfast")).toBeUndefined();
    expect(deficitIn(after, MANGO, "fruit")).toBeUndefined();
  });

  it("does not charge twice for a dish the household moved to another weekday", () => {
    // The week of 2026-09-07 moved every plate between Monday and Wednesday. Matching
    // on the exact (day, meal, dish) triple would charge all eight servings again.
    const moved = reconcileRecord.find((row) => row.weekStart === "2026-09-07") as RecordWeek;
    expect(reconcile(emptyLedger(), moved, library, SEASON).deficits.size).toBe(0);
  });

  it("does not charge an as-eaten row on a skipped day", () => {
    const skipped: RecordWeek = {
      weekStart: "2026-08-17",
      picks: [{ day: "Tue", meal: "lunch", dishId: CHICKEN_MASALA_GRAVY }],
      skippedDays: ["Tue"],
      generatedPlan: [],
    };
    expect(reconcile(emptyLedger(), skipped, library, SEASON).deficits.size).toBe(0);
  });

  it("charges every as-eaten row of a week that carries no plan", () => {
    const planless: RecordWeek = { ...week, generatedPlan: null };
    const after = reconcile(emptyLedger(), planless, library, SEASON);
    expect(deficitIn(after, ROTI, "weekdayLunch")).toBe(-1);
    expect(deficitIn(after, CHICKEN_MASALA_GRAVY, "weekdayLunch")).toBe(-1);
  });
});

describe("the replay (§3.1)", () => {
  const full = [...record, ...reconcileRecord];

  it("is byte-identical across two calls with the same inputs", () => {
    const args = {
      record: full,
      library,
      season: SEASON,
      cutoverWeek: CUTOVER,
      structuralDishIds: STRUCTURAL,
      weekStart: "2026-09-14",
    };
    expect(serialize(replayLedger(args))).toBe(serialize(replayLedger({ ...args })));
  });

  it("does not depend on the order the record weeks arrive in", () => {
    const args = {
      library,
      season: SEASON,
      cutoverWeek: CUTOVER,
      structuralDishIds: STRUCTURAL,
      weekStart: "2026-09-14",
    };
    expect(serialize(replayLedger({ ...args, record: full }))).toBe(
      serialize(replayLedger({ ...args, record: [...full].reverse() })),
    );
  });

  it("charges the placements the engine made and the swap-ins the household added", () => {
    const ledger = replayLedger({
      record: full,
      library,
      season: SEASON,
      cutoverWeek: CUTOVER,
      structuralDishIds: STRUCTURAL,
      weekStart: "2026-08-24",
    });
    // The week of 2026-08-17 placed fish tikka and the household swapped it for a
    // chicken gravy: one charge each, and no refund for the swap-away. The
    // counterfactual carries an empty row for that week, so it accrues the same
    // uncapped amount (a week with no row would be clamped by §3.1) and charges nothing.
    const emptyRow: RecordWeek = {
      weekStart: CUTOVER,
      picks: [],
      skippedDays: [],
      generatedPlan: [],
    };
    const noWeek = replayLedger({
      record: [...record, emptyRow],
      library,
      season: SEASON,
      cutoverWeek: CUTOVER,
      structuralDishIds: STRUCTURAL,
      weekStart: "2026-08-24",
    });
    const fishDelta =
      (deficitIn(noWeek, FISH_TIKKA, "weekdayLunch") as number) -
      (deficitIn(ledger, FISH_TIKKA, "weekdayLunch") as number);
    expect(fishDelta).toBeCloseTo(1, 10);
    expect(deficitIn(ledger, CHICKEN_MASALA_GRAVY, "weekdayLunch")).toBeCloseTo(
      (deficitIn(noWeek, CHICKEN_MASALA_GRAVY, "weekdayLunch") as number) - 1,
      10,
    );
  });

  it("accrues, then clamps to the cold-start cap, for a week with no record row", () => {
    // The record has no row for 2026-08-24, so that week must add exactly one week of
    // accrual, charge nothing, and then hold every ledger to one banked serving.
    const base = {
      record: full,
      library,
      season: SEASON,
      cutoverWeek: CUTOVER,
      structuralDishIds: STRUCTURAL,
    };
    const throughGap = replayLedger({ ...base, weekStart: "2026-08-24" });
    const pastGap = replayLedger({ ...base, weekStart: "2026-08-31" });
    const statsBeforeGap = deriveRecordStats(
      full.filter((week) => week.weekStart < "2026-08-24"),
      library,
      SEASON,
    );
    const accrued = accrue(throughGap, statsBeforeGap, ELIGIBLE, PLANNED_OCCASIONS);
    // The clamp bites on this record: without it some ledger banks more than one.
    expect(Math.max(...accrued.deficits.values())).toBeGreaterThan(1);
    expect(serialize(pastGap)).toBe(serialize(clampToCap(accrued, 1)));
  });

  describe("a multi-week pause in generation (§3.1 gap clamp)", () => {
    // The last record row is 2026-09-07; 2026-09-14 and 09-21 have no row, and the
    // generating week 2026-09-28 is still Monsoon, so the replay walks two gap weeks
    // in one season.
    const base = {
      record: full,
      library,
      season: SEASON,
      cutoverWeek: CUTOVER,
      structuralDishIds: STRUCTURAL,
    };
    const GAP_WEEKS = 2;
    const beforeGap = replayLedger({ ...base, weekStart: "2026-09-14" });
    const afterGap = replayLedger({ ...base, weekStart: "2026-09-28" });
    // No record row lands during the gap, so every gap week accrues against one stats.
    const statsInGap = deriveRecordStats(full, library, SEASON);
    let unclamped = beforeGap;
    for (let index = 0; index < GAP_WEEKS; index += 1) {
      unclamped = accrue(unclamped, statsInGap, ELIGIBLE, PLANNED_OCCASIONS);
    }

    it("banks at most one serving in every dish ledger and every presence ledger", () => {
      // Without the clamp a staple banks several servings over the pause.
      expect(deficitIn(unclamped, ROTI, "weekdayLunch")).toBeGreaterThan(2);
      for (const [key, value] of afterGap.deficits) {
        expect(value, key).toBeLessThanOrEqual(1);
      }
      expect(deficitIn(afterGap, ROTI, "weekdayLunch")).toBe(1);
      for (const scope of ["weekdayLunch", "saturday"] as const) {
        expect(afterGap.deficits.has(presenceKey(scope))).toBe(true);
        expect(presenceDeficitIn(afterGap, scope)).toBeLessThanOrEqual(1);
      }
      // A presence ledger is clamped exactly as a dish ledger is.
      expect(presenceDeficitIn(unclamped, "weekdayLunch")).toBeGreaterThan(1);
      expect(presenceDeficitIn(afterGap, "weekdayLunch")).toBe(1);
    });

    it("leaves a negative deficit to recover by its full accrual", () => {
      // A dish the household over-ate before the pause rises by every gap week's
      // accrual: the clamp only ever brings a value down to the cap.
      const recovering = [...beforeGap.deficits].filter(
        ([key, value]) => value < 0 && (unclamped.deficits.get(key) as number) <= 1,
      );
      const rising = recovering.filter(
        ([key, value]) => (unclamped.deficits.get(key) as number) > value,
      );
      expect(rising.length).toBeGreaterThan(0);
      for (const [key] of recovering) {
        expect(afterGap.deficits.get(key), key).toBe(unclamped.deficits.get(key));
      }
    });

    it("clamps at a numeric coldStartCap variant, and at one serving under the pool variant", () => {
      for (const cap of [0.5, 2]) {
        const capped = replayLedger({
          ...base,
          weekStart: "2026-09-28",
          variant: { coldStartCap: cap },
        });
        const values = [...capped.deficits.values()];
        expect(Math.max(...values)).toBe(cap);
      }
      const pool = replayLedger({
        ...base,
        weekStart: "2026-09-28",
        variant: { coldStartCap: "pool" },
      });
      expect(Math.max(...pool.deficits.values())).toBe(1);
    });
  });

  it("leaves a week with a record row uncapped", () => {
    // The week of 2026-08-17 has a row: it accrues uncapped, is charged by its plan
    // and its presence, and is reconciled, exactly as before any gap rule. A
    // high-rate staple banks more than one serving after accrual and keeps it.
    const week = full.find((row) => row.weekStart === CUTOVER) as RecordWeek;
    const seeded = seedLedger(stats, CUTOVER, STRUCTURAL, 1, series);
    const accrued = accrue(seeded, stats, ELIGIBLE, PLANNED_OCCASIONS);
    expect(deficitIn(accrued, ROTI, "weekdayLunch")).toBeGreaterThan(1);
    let expected = accrued;
    for (const entry of countedPicksOfWeek(week, "planned", library, SEASON, false)) {
      expected = charge(expected, entry.pick.dishId, entry.scope);
    }
    expected = chargePlanPresence(expected, week, library, SEASON);
    expected = reconcile(expected, week, library, SEASON);
    const replayed = replayLedger({
      record: full,
      library,
      season: SEASON,
      cutoverWeek: CUTOVER,
      structuralDishIds: STRUCTURAL,
      weekStart: "2026-08-24",
    });
    expect(serialize(replayed)).toBe(serialize(expected));
  });

  it("stops before the generating week, leaving its accrual to the caller", () => {
    const base = {
      record,
      library,
      season: SEASON,
      cutoverWeek: CUTOVER,
      structuralDishIds: STRUCTURAL,
    };
    // With no record week at or after the cutover, replaying up to the cutover week
    // itself is exactly the seed.
    const atCutover = replayLedger({ ...base, weekStart: CUTOVER });
    const seeded = seedLedger(stats, CUTOVER, STRUCTURAL, 1, series);
    expect(serialize(atCutover)).toBe(serialize(seeded));
  });

  it("holds rates at the cutover record under the frozenRates variant", () => {
    const base = {
      record: full,
      library,
      season: SEASON,
      cutoverWeek: CUTOVER,
      structuralDishIds: STRUCTURAL,
      weekStart: "2026-09-14",
    };
    const frozen = replayLedger({ ...base, variant: { frozenRates: true } });
    const live = replayLedger(base);
    expect(serialize(frozen)).not.toBe(serialize(live));
    // Frozen rates never see the swap-ins of the weeks after cutover, so a dish the
    // household added after cutover accrues in the live run and not in the frozen one.
    expect(deficitIn(frozen, CHICKEN_MASALA_GRAVY, "weekdayLunch")).toBeLessThan(
      deficitIn(live, CHICKEN_MASALA_GRAVY, "weekdayLunch") as number,
    );
  });

  it("honours the coldStartCap variant", () => {
    const base = {
      record,
      library,
      season: SEASON,
      cutoverWeek: CUTOVER,
      structuralDishIds: STRUCTURAL,
      weekStart: CUTOVER,
    };
    expect(deficitIn(replayLedger(base), MANGO, "fruit")).toBe(1);
    expect(deficitIn(replayLedger({ ...base, variant: { coldStartCap: 2 } }), MANGO, "fruit")).toBe(
      (rateIn(stats, MANGO, "fruit") as number) * 5,
    );
    expect(deficitIn(replayLedger({ ...base, variant: { coldStartCap: 0 } }), MANGO, "fruit")).toBe(
      0,
    );
  });

  it("honours the seedOptionalPools variant", () => {
    const base = {
      record,
      library,
      season: SEASON,
      cutoverWeek: CUTOVER,
      structuralDishIds: STRUCTURAL,
      weekStart: CUTOVER,
    };
    expect(deficitIn(replayLedger(base), ONION_TOMATO_SALAD, "weekdayLunch")).toBe(0);
    expect(
      deficitIn(
        replayLedger({ ...base, variant: { seedOptionalPools: true } }),
        ONION_TOMATO_SALAD,
        "weekdayLunch",
      ),
    ).toBeGreaterThan(0);
  });

  it("honours the sinceFirstEaten rate variant", () => {
    // `full` carries a row for the cutover week, so its accrual is not clamped and the
    // two rate formulas' accruals stay visible.
    const base = {
      record: full,
      library,
      season: SEASON,
      cutoverWeek: CUTOVER,
      structuralDishIds: STRUCTURAL,
      weekStart: "2026-08-24",
    };
    const specified = replayLedger(base);
    const variant = replayLedger({ ...base, variant: { rateFormula: "sinceFirstEaten" } });
    expect(serialize(specified)).not.toBe(serialize(variant));
    // Fish tikka's first weekday lunch is a week into the record, so the shorter
    // denominator raises its rate and therefore its accrual.
    expect(deficitIn(variant, FISH_TIKKA, "weekdayLunch")).toBeGreaterThan(
      deficitIn(specified, FISH_TIKKA, "weekdayLunch") as number,
    );
  });
});

/**
 * The invariant: **a replayed week is replayed in its own season**, not in the
 * generating week's.
 *
 * §3 says an out-of-season dish neither accrues nor decays ("their deficit freezes
 * until they return") and §2.2 scopes fruit rates by the season the week falls in. A
 * replay that spans a season boundary and reads one season for every week banks
 * servings for dishes that were out of season the whole time.
 */
describe("a replay that crosses a season boundary (§2.2, §3)", () => {
  const BANANA = idOf("Banana bowl");
  const DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;

  const fruitWeek = (weekStart: string, dishId: number): RecordWeek => {
    const picks = DAYS.map((day) => ({ day, meal: "fruit" as const, dishId }));
    // The plan is exactly what was eaten, so every charge here is a placement charge
    // and reconciliation adds nothing: what is left is the accrual under test.
    return { weekStart, picks, skippedDays: [], generatedPlan: [...picks] };
  };

  // Mango is a Summer and Monsoon fruit; banana is all-season. The record runs three
  // Monsoon weeks of mango, then (after a two-week gap) one Winter week of banana,
  // then two more gap weeks. The generating week, 2026-10-26, is in Winter.
  const crossing: RecordWeek[] = [
    fruitWeek("2026-08-31", MANGO),
    fruitWeek("2026-09-07", MANGO),
    fruitWeek("2026-09-14", MANGO),
    fruitWeek("2026-10-05", BANANA),
  ];
  // These cases measure the per-week season, not §3.1's gap clamp, and most of their
  // weeks are gap weeks. A numeric `coldStartCap` is also the gap clamp, so a high
  // one lifts the clamp out of the way and leaves every accrual visible. The seed is
  // untouched by it: mango's last bowl falls in the week before the cutover, and
  // banana has no row before it.
  const NO_CLAMP = { coldStartCap: 100 };
  const base = {
    record: crossing,
    library,
    season: "Winter" as Season,
    cutoverWeek: "2026-09-07",
    structuralDishIds: STRUCTURAL,
    variant: NO_CLAMP,
  };

  it("freezes a Monsoon-only fruit across the Winter weeks", () => {
    const atWinterStart = replayLedger({ ...base, season: "Winter", weekStart: "2026-10-05" });
    const atGeneratingWeek = replayLedger({ ...base, weekStart: "2026-10-26" });

    // Mango accrued through the two Monsoon weeks that carried rows (each accrual
    // cancelled by its own six placement charges) and through the two Monsoon gap
    // weeks that carried none, at a rate of one bowl per fruit occasion: 2 x 6.
    expect(deficitIn(atWinterStart, MANGO, "fruit")).toBeCloseTo(12, 10);
    // Then three Winter weeks passed and it moved by exactly nothing.
    expect(deficitIn(atGeneratingWeek, MANGO, "fruit")).toBe(
      deficitIn(atWinterStart, MANGO, "fruit"),
    );
  });

  it("accrues an all-season fruit only over the weeks whose season it has a rate in", () => {
    const atWinterStart = replayLedger({ ...base, weekStart: "2026-10-05" });
    const atGeneratingWeek = replayLedger({ ...base, weekStart: "2026-10-26" });

    // Banana has no Monsoon row, so it is absent from the Monsoon fruit scope and has
    // no ledger at all while the Monsoon weeks replay.
    expect(deficitIn(atWinterStart, BANANA, "fruit")).toBeUndefined();
    // Its Winter week charges six placements, and the two Winter gap weeks that
    // follow accrue six each at its Winter rate of one per occasion.
    expect(deficitIn(atGeneratingWeek, BANANA, "fruit")).toBeCloseTo(6, 10);
  });

  it("keeps the per-week season under the frozenRates variant too", () => {
    // "Frozen" fixes the record, not the season: mango must still sit out the Winter
    // weeks, and its frozen rate comes from the one Monsoon week before the cutover.
    const frozen = replayLedger({
      ...base,
      weekStart: "2026-10-26",
      variant: { ...NO_CLAMP, frozenRates: true },
    });
    const frozenAtWinterStart = replayLedger({
      ...base,
      weekStart: "2026-10-05",
      variant: { ...NO_CLAMP, frozenRates: true },
    });
    expect(deficitIn(frozen, MANGO, "fruit")).toBe(deficitIn(frozenAtWinterStart, MANGO, "fruit"));
    expect(deficitIn(frozen, MANGO, "fruit")).toBeCloseTo(12, 10);
  });

  it("does not bank a Summer dish's accrual over the Winter weeks it sat out", () => {
    // The other polarity, and the one that banks servings: a Winter record replayed
    // toward a Summer generating week. Mango is eligible in Summer, so reading the
    // generating week's season for every replayed week would let it accrue through
    // six Winter weeks it was out of season for. It ate six bowls in the cutover week
    // and has been frozen at that charge ever since.
    const winterRecord = [fruitWeek("2027-01-04", MANGO), fruitWeek("2027-01-11", MANGO)];
    const ledger = replayLedger({
      record: winterRecord,
      library,
      season: "Summer",
      cutoverWeek: "2027-01-11",
      structuralDishIds: STRUCTURAL,
      weekStart: "2027-03-01",
    });
    expect(deficitIn(ledger, MANGO, "fruit")).toBeCloseTo(-6, 10);
  });

  it("refuses a season that is not the generating week's", () => {
    expect(() => replayLedger({ ...base, season: "Monsoon", weekStart: "2026-10-26" })).toThrow(
      /not the season of the generating week/,
    );
  });
});

// ---------------------------------------------------------------------------
// §3.2 presence ledgers
// ---------------------------------------------------------------------------

describe("§3.2 presence ledgers", () => {
  const threeItemLunch = (day: "Mon" | "Tue" | "Wed" | "Thu" | "Fri"): Pick[] => [
    { day, meal: "lunch", dishId: FISH_TIKKA },
    { day, meal: "lunch", dishId: ROTI },
    { day, meal: "lunch", dishId: ONION_TOMATO_SALAD },
  ];
  const twoItemLunch = (day: "Mon" | "Tue" | "Wed" | "Thu" | "Fri"): Pick[] => [
    { day, meal: "lunch", dishId: FISH_TIKKA },
    { day, meal: "lunch", dishId: ROTI },
  ];

  it("reads presence off the plate, in both scopes", () => {
    const picks = [
      ...threeItemLunch("Mon"),
      ...twoItemLunch("Tue"),
      { day: "Sat" as const, meal: "lunch" as const, dishId: FISH_TIKKA },
      { day: "Sat" as const, meal: "lunch" as const, dishId: ROTI },
      { day: "Sat" as const, meal: "lunch" as const, dishId: ONION_TOMATO_SALAD },
    ];
    expect([...presenceDays(picks, "weekdayLunch", library)]).toEqual(["Mon"]);
    expect([...presenceDays(picks, "saturday", library)]).toEqual(["Sat"]);
  });

  it("seeds both presence ledgers at zero, never backdated", () => {
    const stats = deriveRecordStats(record, library, SEASON);
    const ledger = seedLedger(stats, CUTOVER, structuralPoolIds(library), 1);
    expect(presenceDeficitIn(ledger, "weekdayLunch")).toBe(0);
    expect(presenceDeficitIn(ledger, "saturday")).toBe(0);
  });

  it("accrues each presence ledger at its record rate times the scope's planned occasions", () => {
    const stats = deriveRecordStats(record, library, SEASON);
    const eligible = new Set(library.map((dish) => dish.id));
    const after = accrue(emptyLedger(), stats, eligible, PLANNED_OCCASIONS);
    expect(presenceDeficitIn(after, "weekdayLunch")).toBeCloseTo(
      (stats.presenceRate.weekdayLunch ?? 0) * PLANNED_OCCASIONS.weekdayLunch,
      10,
    );
    expect(presenceDeficitIn(after, "saturday")).toBeCloseTo(
      (stats.presenceRate.saturday ?? 0) * PLANNED_OCCASIONS.saturday,
      10,
    );
  });

  it("charges one per planned occasion that carried the element, and never refunds a removed one", () => {
    const week: RecordWeek = {
      weekStart: "2026-08-17",
      // The plan carried a third item on Monday and Tuesday; the household ate the
      // Monday one and stripped the Tuesday one. §3.2 keeps both charges.
      generatedPlan: [...threeItemLunch("Mon"), ...threeItemLunch("Tue")],
      picks: [...threeItemLunch("Mon"), ...twoItemLunch("Tue")],
      skippedDays: [],
    };
    const planCharged = chargePlanPresence(emptyLedger(), week, library, SEASON);
    expect(presenceDeficitIn(planCharged, "weekdayLunch")).toBe(-2);
    const reconciled = reconcile(planCharged, week, library, SEASON);
    expect(presenceDeficitIn(reconciled, "weekdayLunch")).toBe(-2);
  });

  it("charges a hand-added element at reconciliation", () => {
    const week: RecordWeek = {
      weekStart: "2026-08-17",
      generatedPlan: twoItemLunch("Mon"),
      picks: threeItemLunch("Mon"),
      skippedDays: [],
    };
    const planCharged = chargePlanPresence(emptyLedger(), week, library, SEASON);
    expect(presenceDeficitIn(planCharged, "weekdayLunch")).toBe(0);
    const reconciled = reconcile(planCharged, week, library, SEASON);
    expect(presenceDeficitIn(reconciled, "weekdayLunch")).toBe(-1);
  });

  it("replays the presence ledgers with the dish ledgers, and never collides with a dish key", () => {
    const stats = deriveRecordStats(record, library, SEASON);
    const replayed = replayLedger({
      record,
      library,
      season: SEASON,
      cutoverWeek: CUTOVER,
      structuralDishIds: structuralPoolIds(library),
      weekStart: "2026-08-24",
    });
    // One accrual of the cutover week, nothing charged: no record week sits at or
    // after the cutover, so §3.1 accrues and then clamps to the cold-start cap.
    const accrual = (stats.presenceRate.weekdayLunch ?? 0) * PLANNED_OCCASIONS.weekdayLunch;
    expect(accrual).toBeGreaterThan(1);
    expect(presenceDeficitIn(replayed, "weekdayLunch")).toBe(1);
    expect(replayed.deficits.has(presenceKey("weekdayLunch"))).toBe(true);
    // Adversarial: nothing in the library can produce the reserved key, because a
    // dish key's first segment is always a decimal id.
    for (const key of replayed.deficits.keys()) {
      if (key.startsWith("presence:")) continue;
      expect(Number.isNaN(Number(key.slice(0, key.lastIndexOf(":"))))).toBe(false);
    }
  });

  it("puts the reserved keys first in one fixed order, whatever order they were written in (§10)", () => {
    let a = charge(emptyLedger(), FISH_TIKKA, "weekdayLunch");
    a = chargePresence(a, "saturday");
    a = chargePresence(a, "weekdayLunch");
    let b = chargePresence(emptyLedger(), "weekdayLunch");
    b = chargePresence(b, "saturday");
    b = charge(b, FISH_TIKKA, "weekdayLunch");
    expect([...a.deficits.keys()]).toEqual([
      "presence:weekdayLunch",
      "presence:saturday",
      `${FISH_TIKKA}:weekdayLunch`,
    ]);
    expect(JSON.stringify([...a.deficits])).toBe(JSON.stringify([...b.deficits]));
  });
});
