/**
 * Canonical ordered lists of active (non-`none`) constraint IDs per country.
 *
 * Kept in a zero-runtime-dependency leaf module outside `src/engine/constraints/`
 * so initial-bundle modules (`src/network/storage.ts`, `src/network/rulePresets.ts`)
 * can validate saved settings and bitmasks without pulling matcher logic or unisex
 * name datasets into the landing-page bundle.
 */

import type { ConstraintId } from "@/types";

export const IL_ACTIVE_CONSTRAINT_IDS: readonly ConstraintId[] = Object.freeze(
  "starts_alef,starts_yod,starts_shin,starts_mem,starts_ayin,short_3,long_5,ends_he,ends_vowel,unisex,ends_final_letter,no_repeated_letters,has_repeated_letter,no_yod_vav,contains_het_or_tet,contains_el_or_yah,starts_rare_letter".split(
    ",",
  ) as ConstraintId[],
);

export const US_ACTIVE_CONSTRAINT_IDS: readonly ConstraintId[] = Object.freeze(
  "starts_a,starts_j,starts_m,starts_s,starts_c,short_4,long_7,ends_a,ends_vowel,unisex,ends_consonant,no_repeated_letters,has_double_letter,no_e_or_a,contains_rare_letter,ends_y,starts_rare_letter".split(
    ",",
  ) as ConstraintId[],
);

/**
 * Ireland (`IE`) active constraints (16 total): excludes `unisex` because Ireland's
 * 6,051-name CSO pool has fewer than 100 unisex names, keeping every active round
 * constraint above 250 matching names.
 */
export const IE_ACTIVE_CONSTRAINT_IDS: readonly ConstraintId[] = Object.freeze(
  US_ACTIVE_CONSTRAINT_IDS.filter((id) => id !== "unisex"),
);
