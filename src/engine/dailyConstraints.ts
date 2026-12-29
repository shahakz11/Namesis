/**
 * Daily Challenge deterministic constraint sequence generator.
 *
 * Kept in its own leaf module so `src/engine/daily.ts` date/countdown helpers
 * can be imported by the Home screen without pulling `src/engine/constraints.ts`
 * into the initial landing bundle.
 */

import { type ConstraintId, type CountryCode, DEFAULT_COUNTRY_CODE } from "@/types";
import { selectNextConstraint } from "./constraints";
import { createDailyRng, DAILY_ROUNDS_COUNT } from "./dailyDate";
import { createRoomState } from "./room";

/**
 * Generates the exact 5 deterministic, non-repeating round constraints for a given `YYYY-MM-DD` date key and country.
 * Round 1 is the classic warm-up (`none`), followed by 4 unique constraints chosen via `selectNextConstraint`.
 */
export function generateDailyConstraints(
  dateKey: string,
  country: CountryCode = DEFAULT_COUNTRY_CODE,
): readonly ConstraintId[] {
  const rng = createDailyRng(dateKey, country);
  const room = createRoomState("DAILY", {
    roundsCount: DAILY_ROUNDS_COUNT,
    constraintMode: "classic",
    country,
  });
  const sequence: ConstraintId[] = [];

  for (let roundNum = 1; roundNum <= DAILY_ROUNDS_COUNT; roundNum += 1) {
    const next = selectNextConstraint(room, roundNum, rng, country);
    sequence.push(next);
    if (next !== "none" && !room.usedConstraints.includes(next)) {
      room.usedConstraints = [...room.usedConstraints, next];
    }
  }

  return sequence;
}
