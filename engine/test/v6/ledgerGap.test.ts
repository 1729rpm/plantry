/**
 * §3.1's gap clamp, on the household's own record.
 *
 * `fixtures/record-gap-2026-11-30.json` is the prod record export (16 record weeks,
 * 2026-06-08 to 2026-10-19) that 2026-11-30 was generated from after generation sat
 * paused for the five weeks 2026-10-26 to 2026-11-23, none of which carries a
 * `currentWeek` row. Replayed without the clamp, those five weeks banked several
 * servings for every staple (Boiled eggs about 9 at weekday breakfast, Roti about 14
 * and Fish tikka about 5.6 at weekday lunch), enough to clear §3's repeat guard (a
 * second same-week placement needs a deficit above 1) again and again: Boiled eggs
 * led all five weekday breakfasts and Fish tikka four of five weekday lunches.
 *
 * With the clamp the gap banks at most one serving per ledger, so the week reads as an
 * ordinary week: each dish leads at most the placements its own weekly rate earns.
 */

import { describe, expect, it } from "vitest";
import type { Dish } from "../../src/data/schemas.js";
import { deriveCutoverWeek, generateWeekV6, isStructuralPoolDish } from "../../src/v6/index.js";
import { replayLedger } from "../../src/v6/ledger.js";
import { seasonOfWeek } from "../../src/v6/record.js";
import { loadRecordFixture } from "./loadRecordFixture.js";
import { loadLiveData } from "../loadLive.js";

const live = loadLiveData();
const library: Dish[] = live.library;
const record = loadRecordFixture("record-gap-2026-11-30", library);

const WEEK_START = "2026-11-30";
/** The favorite the household had pinned when 2026-11-30 was generated. */
const FAVORITES = [273];

function idOf(name: string): number {
  const dish = library.find((candidate) => candidate.name.toLowerCase() === name.toLowerCase());
  if (!dish) throw new Error(`fixture dish not found: ${name}`);
  return dish.id;
}

function countBy(ids: readonly number[]): Map<number, number> {
  const counts = new Map<number, number>();
  for (const id of ids) counts.set(id, (counts.get(id) ?? 0) + 1);
  return counts;
}

describe("a five-week pause before 2026-11-30 (§3.1 gap clamp)", () => {
  const season = seasonOfWeek(WEEK_START);

  it("is a real gap: the record stops five weeks before the generating week", () => {
    expect(season).toBe("Winter");
    expect(record[record.length - 1].weekStart).toBe("2026-10-19");
  });

  it("replays to a ledger that banks at most one serving anywhere", () => {
    const ledger = replayLedger({
      record,
      library,
      season,
      cutoverWeek: deriveCutoverWeek(record, WEEK_START),
      structuralDishIds: new Set(library.filter(isStructuralPoolDish).map((dish) => dish.id)),
      weekStart: WEEK_START,
    });
    for (const [key, value] of ledger.deficits) {
      expect(value, key).toBeLessThanOrEqual(1);
    }
  });

  it("generates a varied week: no weekday lunch star or breakfast main more than twice", () => {
    const week = generateWeekV6({
      weekStart: WEEK_START,
      season,
      library,
      record,
      favoriteDishIds: FAVORITES,
      nutrition: { ingredients: live.ingredients, catalog: live.catalog },
    });

    const stars = week.diagnostics.lunchLeads
      .filter((lead) => lead.scope === "weekdayLunch")
      .map((lead) => lead.dishId);
    expect(stars).toHaveLength(5);
    for (const [dishId, count] of countBy(stars)) {
      expect(count, `lunch star ${dishId}`).toBeLessThanOrEqual(2);
    }

    const breakfastMains = week.days
      .flatMap((day) => day.slots.filter((slot) => slot.meal === "Breakfast"))
      .map((slot) => slot.dishes[0]?.id)
      .filter((id): id is number => id !== undefined);
    expect(breakfastMains).toHaveLength(5);
    for (const [dishId, count] of countBy(breakfastMains)) {
      expect(count, `breakfast main ${dishId}`).toBeLessThanOrEqual(2);
    }

    // The two staples the unclamped replay let run away.
    expect(countBy(stars).get(idOf("Fish tikka")) ?? 0).toBeLessThanOrEqual(2);
    expect(countBy(breakfastMains).get(idOf("Boiled eggs")) ?? 0).toBeLessThanOrEqual(2);
  });
});
