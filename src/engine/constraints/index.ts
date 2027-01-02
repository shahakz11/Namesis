/**
 * Country-partitioned round constraints (18 IL Hebrew + 18 US English),
 * live client input hints (spoiler-free), and non-repeating constraint
 * selection across game modes.
 */

import {
  type ConstraintDefinition,
  type ConstraintId,
  type CountryCode,
  DEFAULT_COUNTRY_CODE,
  DEFAULT_UI_LOCALE,
  type LiveInputValidation,
  type RoomState,
  type UiLocale,
} from "@/types";
import { getCountryNormalizer } from "../normalize";
import { IL_RAW_CONSTRAINTS } from "./catalogIl";
import {
  AT_RAW_CONSTRAINTS,
  CA_RAW_CONSTRAINTS,
  CH_RAW_CONSTRAINTS,
  FR_RAW_CONSTRAINTS,
  GB_RAW_CONSTRAINTS,
  IE_RAW_CONSTRAINTS,
  US_RAW_CONSTRAINTS,
} from "./catalogUs";
import { defaultLocaleForCountry, materializeConstraint } from "./matchers";
import { validateLiveInputWithConstraint } from "./validation";

export { UNISEX_CANDIDATE_KEYS } from "./matchers";

/**
 * All 18 verified Israel constraints per docs/GAME_SPEC.md §4.1:
 * `none` + 10 Classic + 7 Spicy (every constraint matches >= 97 names in NAMES_DB).
 */
export const ROUND_CONSTRAINTS: readonly ConstraintDefinition[] = Object.freeze(
  IL_RAW_CONSTRAINTS.map((raw) => materializeConstraint(raw, "he")),
);

const IL_EN_ROUND_CONSTRAINTS: readonly ConstraintDefinition[] = Object.freeze(
  IL_RAW_CONSTRAINTS.map((raw) => materializeConstraint(raw, "en")),
);

/**
 * All 18 verified US English constraints:
 * `none` + 10 Classic + 7 Spicy (every constraint matches >= 100 names in the SSA dataset).
 */
export const US_ROUND_CONSTRAINTS: readonly ConstraintDefinition[] = Object.freeze(
  US_RAW_CONSTRAINTS.map((raw) => materializeConstraint(raw, "en")),
);

const US_HE_ROUND_CONSTRAINTS: readonly ConstraintDefinition[] = Object.freeze(
  US_RAW_CONSTRAINTS.map((raw) => materializeConstraint(raw, "he")),
);

interface LocalizedConstraintLookup {
  openConstraint: ConstraintDefinition;
  constraints: readonly ConstraintDefinition[];
  byId: ReadonlyMap<ConstraintId, ConstraintDefinition>;
}

interface CountryConstraintPack {
  defaultLocale: UiLocale;
  byLocale: Readonly<Record<UiLocale, LocalizedConstraintLookup>>;
  classicActiveIds: readonly ConstraintId[];
  spicyActiveIds: readonly ConstraintId[];
  allActiveIds: readonly ConstraintId[];
}

function buildLocalizedLookup(
  constraints: readonly ConstraintDefinition[],
): LocalizedConstraintLookup {
  const openConstraint = constraints[0];
  if (!openConstraint) {
    throw new Error("Constraint list must include an open constraint");
  }
  return Object.freeze({
    openConstraint,
    constraints,
    byId: new Map(constraints.map((c) => [c.id, c])),
  });
}

function buildCountryPack(
  defaultLocale: UiLocale,
  heConstraints: readonly ConstraintDefinition[],
  enConstraints: readonly ConstraintDefinition[],
): CountryConstraintPack {
  const defaultConstraints = defaultLocale === "en" ? enConstraints : heConstraints;
  return Object.freeze({
    defaultLocale,
    byLocale: Object.freeze({
      he: buildLocalizedLookup(heConstraints),
      en: buildLocalizedLookup(enConstraints),
    }),
    classicActiveIds: Object.freeze(
      defaultConstraints.filter((c) => c.tier === "classic" && c.id !== "none").map((c) => c.id),
    ),
    spicyActiveIds: Object.freeze(
      defaultConstraints.filter((c) => c.tier === "spicy").map((c) => c.id),
    ),
    allActiveIds: Object.freeze(defaultConstraints.filter((c) => c.id !== "none").map((c) => c.id)),
  });
}

const GB_ROUND_CONSTRAINTS: readonly ConstraintDefinition[] = Object.freeze(
  GB_RAW_CONSTRAINTS.map((raw) => materializeConstraint(raw, "en")),
);

const GB_HE_ROUND_CONSTRAINTS: readonly ConstraintDefinition[] = Object.freeze(
  GB_RAW_CONSTRAINTS.map((raw) => materializeConstraint(raw, "he")),
);

const FR_ROUND_CONSTRAINTS: readonly ConstraintDefinition[] = Object.freeze(
  FR_RAW_CONSTRAINTS.map((raw) => materializeConstraint(raw, "en")),
);

const FR_HE_ROUND_CONSTRAINTS: readonly ConstraintDefinition[] = Object.freeze(
  FR_RAW_CONSTRAINTS.map((raw) => materializeConstraint(raw, "he")),
);

const CA_ROUND_CONSTRAINTS: readonly ConstraintDefinition[] = Object.freeze(
  CA_RAW_CONSTRAINTS.map((raw) => materializeConstraint(raw, "en")),
);

const CA_HE_ROUND_CONSTRAINTS: readonly ConstraintDefinition[] = Object.freeze(
  CA_RAW_CONSTRAINTS.map((raw) => materializeConstraint(raw, "he")),
);

const IE_ROUND_CONSTRAINTS: readonly ConstraintDefinition[] = Object.freeze(
  IE_RAW_CONSTRAINTS.map((raw) => materializeConstraint(raw, "en")),
);

const IE_HE_ROUND_CONSTRAINTS: readonly ConstraintDefinition[] = Object.freeze(
  IE_RAW_CONSTRAINTS.map((raw) => materializeConstraint(raw, "he")),
);

const CH_ROUND_CONSTRAINTS: readonly ConstraintDefinition[] = Object.freeze(
  CH_RAW_CONSTRAINTS.map((raw) => materializeConstraint(raw, "en")),
);

const CH_HE_ROUND_CONSTRAINTS: readonly ConstraintDefinition[] = Object.freeze(
  CH_RAW_CONSTRAINTS.map((raw) => materializeConstraint(raw, "he")),
);

const AT_ROUND_CONSTRAINTS: readonly ConstraintDefinition[] = Object.freeze(
  AT_RAW_CONSTRAINTS.map((raw) => materializeConstraint(raw, "en")),
);

const AT_HE_ROUND_CONSTRAINTS: readonly ConstraintDefinition[] = Object.freeze(
  AT_RAW_CONSTRAINTS.map((raw) => materializeConstraint(raw, "he")),
);

const COUNTRY_PACKS: Readonly<Record<CountryCode, CountryConstraintPack>> = Object.freeze({
  IL: buildCountryPack("he", ROUND_CONSTRAINTS, IL_EN_ROUND_CONSTRAINTS),
  US: buildCountryPack("en", US_HE_ROUND_CONSTRAINTS, US_ROUND_CONSTRAINTS),
  GB: buildCountryPack("en", GB_HE_ROUND_CONSTRAINTS, GB_ROUND_CONSTRAINTS),
  FR: buildCountryPack("en", FR_HE_ROUND_CONSTRAINTS, FR_ROUND_CONSTRAINTS),
  CA: buildCountryPack("en", CA_HE_ROUND_CONSTRAINTS, CA_ROUND_CONSTRAINTS),
  IE: buildCountryPack("en", IE_HE_ROUND_CONSTRAINTS, IE_ROUND_CONSTRAINTS),
  CH: buildCountryPack("en", CH_HE_ROUND_CONSTRAINTS, CH_ROUND_CONSTRAINTS),
  AT: buildCountryPack("en", AT_HE_ROUND_CONSTRAINTS, AT_ROUND_CONSTRAINTS),
});

function getCountryPack(country: CountryCode = DEFAULT_COUNTRY_CODE): CountryConstraintPack {
  return COUNTRY_PACKS[country] ?? COUNTRY_PACKS[DEFAULT_COUNTRY_CODE];
}

function getLocalizedLookup(
  country: CountryCode = DEFAULT_COUNTRY_CODE,
  locale?: UiLocale,
): LocalizedConstraintLookup {
  const pack = getCountryPack(country);
  const resolvedLocale = locale ?? pack.defaultLocale;
  return pack.byLocale[resolvedLocale] ?? pack.byLocale[pack.defaultLocale];
}

export function getConstraintsForCountry(
  country: CountryCode = DEFAULT_COUNTRY_CODE,
  locale?: UiLocale,
): readonly ConstraintDefinition[] {
  return getLocalizedLookup(country, locale).constraints;
}

export function getClassicActiveConstraintIds(
  country: CountryCode = DEFAULT_COUNTRY_CODE,
): readonly ConstraintId[] {
  return getCountryPack(country).classicActiveIds;
}

export function getSpicyActiveConstraintIds(
  country: CountryCode = DEFAULT_COUNTRY_CODE,
): readonly ConstraintId[] {
  return getCountryPack(country).spicyActiveIds;
}

export function getAllActiveConstraintIds(
  country: CountryCode = DEFAULT_COUNTRY_CODE,
): readonly ConstraintId[] {
  return getCountryPack(country).allActiveIds;
}

export function normalizeCustomConstraintPool(
  pool?: readonly ConstraintId[],
  country: CountryCode = DEFAULT_COUNTRY_CODE,
): ConstraintId[] {
  if (!Array.isArray(pool) || pool.length === 0) return [];
  const activeSet = new Set<ConstraintId>(getAllActiveConstraintIds(country));
  const seen = new Set<ConstraintId>();
  const normalized: ConstraintId[] = [];
  for (const id of pool) {
    if (activeSet.has(id) && !seen.has(id)) {
      seen.add(id);
      normalized.push(id);
    }
  }
  return normalized;
}

type CountrySwitchPoolReconciliationKind =
  "unchanged" | "all_preserved" | "partial_adjusted" | "fallback_all";

interface CountrySwitchPoolReconciliation {
  nextPool: ConstraintId[];
  kind: CountrySwitchPoolReconciliationKind;
  keptCount: number;
  droppedCount: number;
  totalNextCount: number;
}

/**
 * Reconciles a room's custom constraint pool when switching between countries:
 * - Full-pool (or empty/unset) selections stay full-pool for `nextCountry`.
 * - Partial custom subsets preserve overlapping rules; if country-specific rules
 *   were dropped, reports `"partial_adjusted"` (or `"fallback_all"` if zero
 *   overlapping rules remain).
 */
export function reconcileCustomConstraintPoolForCountrySwitch(
  previousPool: readonly ConstraintId[] | undefined,
  prevCountry: CountryCode,
  nextCountry: CountryCode,
): CountrySwitchPoolReconciliation {
  const nextAllIds = getAllActiveConstraintIds(nextCountry);
  if (prevCountry === nextCountry) {
    const normalized = normalizeCustomConstraintPool(previousPool, nextCountry);
    return {
      nextPool: normalized,
      kind: "unchanged",
      keptCount: normalized.length,
      droppedCount: 0,
      totalNextCount: nextAllIds.length,
    };
  }

  const prevAllIds = getAllActiveConstraintIds(prevCountry);
  const prevNormalized = normalizeCustomConstraintPool(previousPool, prevCountry);

  if (prevNormalized.length === 0 || prevNormalized.length === prevAllIds.length) {
    return {
      nextPool: [...nextAllIds],
      kind: "all_preserved",
      keptCount: nextAllIds.length,
      droppedCount: 0,
      totalNextCount: nextAllIds.length,
    };
  }

  const remappedPool = normalizeCustomConstraintPool(prevNormalized, nextCountry);
  const droppedCount = prevNormalized.length - remappedPool.length;
  if (remappedPool.length === 0) {
    return {
      nextPool: [...nextAllIds],
      kind: "fallback_all",
      keptCount: 0,
      droppedCount,
      totalNextCount: nextAllIds.length,
    };
  }

  return {
    nextPool: remappedPool,
    kind: droppedCount > 0 ? "partial_adjusted" : "unchanged",
    keptCount: remappedPool.length,
    droppedCount,
    totalNextCount: nextAllIds.length,
  };
}

export function getConstraintById(
  id: ConstraintId,
  country: CountryCode = DEFAULT_COUNTRY_CODE,
  locale?: UiLocale,
): ConstraintDefinition {
  const lookup = getLocalizedLookup(country, locale);
  return lookup.byId.get(id) ?? lookup.openConstraint;
}

/**
 * Returns a localized constraint definition for the given `country` and `locale`
 * (defaulting `locale` to `DEFAULT_UI_LOCALE`).
 */
export function getLocalizedConstraint(
  id: ConstraintId,
  country: CountryCode = DEFAULT_COUNTRY_CODE,
  locale: UiLocale = DEFAULT_UI_LOCALE,
): ConstraintDefinition {
  return getConstraintById(id, country, locale);
}

export function matchesConstraint(
  name: string,
  constraintId: ConstraintId,
  country: CountryCode = DEFAULT_COUNTRY_CODE,
): boolean {
  const norm = getCountryNormalizer(country).normalize(name);
  return getConstraintById(constraintId, country).matcher(norm);
}

/**
 * Validates live user typing during the `input` phase.
 *
 * Feedback copy is localized independently via `locale` (defaulting to the country's
 * default locale when omitted for backward compatibility).
 */
export function validateLiveInput(
  rawInput: string,
  constraintId: ConstraintId,
  country: CountryCode = DEFAULT_COUNTRY_CODE,
  locale?: UiLocale,
): LiveInputValidation {
  const normalizer = getCountryNormalizer(country);
  const resolvedLocale: UiLocale = locale ?? defaultLocaleForCountry(normalizer.country);
  const constraint = getConstraintById(constraintId, normalizer.country, resolvedLocale);
  return validateLiveInputWithConstraint(rawInput, constraint, normalizer.country, resolvedLocale);
}

function pickFromPool(
  pool: readonly ConstraintId[],
  used: ReadonlySet<ConstraintId>,
  rng: () => number,
): ConstraintId | null {
  const available = pool.filter((id) => !used.has(id));
  if (available.length === 0) return null;
  const idx = Math.floor(rng() * available.length);
  return available[Math.min(idx, available.length - 1)] ?? available[0] ?? null;
}

/**
 * Selects the next constraint for `roundNum` (1-indexed) without repeating
 * constraints already present in `room.usedConstraints` whenever possible,
 * drawing strictly from the active country's constraint pack.
 */
export function selectNextConstraint(
  room: RoomState,
  roundNum: number,
  rng: () => number = Math.random,
  country?: CountryCode,
): ConstraintId {
  const effectiveCountry: CountryCode = country ?? room.settings.country ?? DEFAULT_COUNTRY_CODE;
  const pack = getCountryPack(effectiveCountry);
  const mode = room.settings.constraintMode;
  const used = new Set<ConstraintId>(room.usedConstraints);

  if (mode === "none") {
    return "none";
  }

  if (mode === "classic") {
    if (roundNum <= 1) {
      return "none";
    }
    return (
      pickFromPool(pack.classicActiveIds, used, rng) ??
      pickFromPool(pack.classicActiveIds, new Set(), rng) ??
      "none"
    );
  }

  if (mode === "spicy") {
    const preferSpicy = rng() < 0.7;
    const primary = preferSpicy ? pack.spicyActiveIds : pack.classicActiveIds;
    const secondary = preferSpicy ? pack.classicActiveIds : pack.spicyActiveIds;

    return (
      pickFromPool(primary, used, rng) ??
      pickFromPool(secondary, used, rng) ??
      pickFromPool(pack.allActiveIds, new Set(), rng) ??
      "none"
    );
  }

  // mode === "custom"
  const byId = pack.byLocale[pack.defaultLocale].byId;
  const rawPool = room.settings.customConstraintPool;
  const validPool: ConstraintId[] = [];
  if (Array.isArray(rawPool) && rawPool.length > 0) {
    const seen = new Set<ConstraintId>();
    for (const id of rawPool) {
      if (id !== "none" && byId.has(id) && !seen.has(id)) {
        seen.add(id);
        validPool.push(id);
      }
    }
  }

  const customId = room.settings.customConstraintId;
  if (roundNum <= 1 && customId !== "none" && byId.has(customId)) {
    return customId;
  }

  if (validPool.length > 0) {
    return (
      pickFromPool(validPool, used, rng) ??
      pickFromPool(validPool, new Set(), rng) ??
      validPool[0] ??
      "none"
    );
  }

  return (
    pickFromPool(pack.allActiveIds, used, rng) ??
    pickFromPool(pack.allActiveIds, new Set(), rng) ??
    "none"
  );
}
