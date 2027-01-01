/**
 * Minimal initial-bundle-safe country metadata used by the Home shell,
 * host settings sanitizer, and idle prefetch scheduler.
 *
 * Kept intentionally tiny and free of heavy UI/insights descriptors so the
 * Home entry bundle stays well below the 200 KB raw / 70 KB gzip budget.
 * `src/data/countryRegistry.ts` composes these entries into the full
 * `COUNTRY_REGISTRY` so there is a single source of truth per country.
 */

import { IL_ACTIVE_CONSTRAINT_IDS, US_ACTIVE_CONSTRAINT_IDS } from "@/engine/activeConstraintIds";
import type { TranslationKey } from "@/i18n";
import type { ConstraintId } from "@/types";
import { type GameCountry, resolveGameCountry, SHARED_COUNTRIES } from "../../shared/countries";

interface CountryBootMeta {
  readonly nameCount: number;
  readonly constraints: readonly ConstraintId[];
  readonly constraintSet: ReadonlySet<string>;
  readonly prefetch: boolean;
  readonly flag: string;
  readonly shortKey: TranslationKey;
  readonly badgeKey: TranslationKey;
  readonly taglineKey: TranslationKey;
}

type BootMetaTuple = readonly [
  nameCount: number,
  constraints: readonly ConstraintId[],
  flag: string,
];

const BOOT_META_TUPLES: Readonly<Record<GameCountry, BootMetaTuple>> = {
  IL: [19_734, IL_ACTIVE_CONSTRAINT_IDS, "🇮🇱"],
  US: [105_940, US_ACTIVE_CONSTRAINT_IDS, "🇺🇸"],
  GB: [39_385, US_ACTIVE_CONSTRAINT_IDS, "🇬🇧"],
  FR: [43_459, US_ACTIVE_CONSTRAINT_IDS, "🇫🇷"],
};

const bootMetaCache = new Map<GameCountry, CountryBootMeta>();

export function getCountryBootMeta(country?: GameCountry | null): CountryBootMeta {
  const code = resolveGameCountry(country);
  let cached = bootMetaCache.get(code);
  if (!cached) {
    const [nameCount, constraints, flag] = BOOT_META_TUPLES[code];
    const { slug, idlePrefetchEligible } = SHARED_COUNTRIES[code];
    cached = {
      nameCount,
      constraints,
      constraintSet: new Set<string>(constraints),
      prefetch: idlePrefetchEligible,
      flag,
      shortKey: `country.${slug}.short`,
      badgeKey: `country.${slug}.homeBadge`,
      taglineKey: `country.${slug}.homeTagline`,
    };
    bootMetaCache.set(code, cached);
  }
  return cached;
}
