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
import type { UiLocale } from "@/i18n";
import type { ConstraintId } from "@/types";
import { type GameCountry, resolveGameCountry, SHARED_COUNTRIES } from "../../shared/countries";

export interface CountryBootLocaleTokens {
  readonly short: string;
  readonly badgeDatasetName: string;
  readonly badgeQualifier: string;
  readonly taglineAdjective: string;
  readonly taglineLocation: string;
}

interface CountryBootMeta {
  readonly nameCount: number;
  readonly constraints: readonly ConstraintId[];
  readonly constraintSet: ReadonlySet<string>;
  readonly prefetch: boolean;
  readonly flag: string;
  readonly bootCopy: Readonly<Record<UiLocale, CountryBootLocaleTokens>>;
}

type BootCopyTuple = readonly [
  short: string,
  badgeDatasetName: string,
  badgeQualifier: string,
  taglineAdjective: string,
  taglineLocation: string,
];

type BootMetaTuple = readonly [
  nameCount: number,
  constraints: readonly ConstraintId[],
  flag: string,
  he: BootCopyTuple,
  en: BootCopyTuple,
];

const BOOT_META_TUPLES: Readonly<Record<GameCountry, BootMetaTuple>> = {
  IL: [
    19_734,
    IL_ACTIVE_CONSTRAINT_IDS,
    "🇮🇱",
    ["ישראל", "מאגר הלמ״ס המלא", "ישראליים", "ישראלי", "במדינה"],
    ["Israel", "Full Israeli CBS Dataset", "Israeli", "Israeli", ""],
  ],
  US: [
    105_940,
    US_ACTIVE_CONSTRAINT_IDS,
    "🇺🇸",
    ["ארה״ב", "מאגר השמות האמריקאי (SSA)", "בארה״ב", "אמריקאי באנגלית", "בארה״ב"],
    ["USA", "US SSA Names Dataset", "US", "US", ""],
  ],
  GB: [
    39_751,
    US_ACTIVE_CONSTRAINT_IDS,
    "🇬🇧",
    ["בריטניה", "מאגר השמות הבריטי (ONS · NRS · NISRA)", "בבריטניה", "בריטי", "בבריטניה"],
    ["UK", "UK Names Dataset (ONS · NRS · NISRA)", "UK", "UK", " in the UK"],
  ],
  FR: [
    43_459,
    US_ACTIVE_CONSTRAINT_IDS,
    "🇫🇷",
    ["צרפת", "מאגר השמות הצרפתי (INSEE)", "בצרפת", "צרפתי", "בצרפת"],
    ["France", "France INSEE Names Dataset", "French", "French", " in France"],
  ],
};

function unpackBootCopy(tuple: BootCopyTuple): CountryBootLocaleTokens {
  return Object.freeze({
    short: tuple[0],
    badgeDatasetName: tuple[1],
    badgeQualifier: tuple[2],
    taglineAdjective: tuple[3],
    taglineLocation: tuple[4],
  });
}

const bootMetaCache = new Map<GameCountry, CountryBootMeta>();

export function getCountryBootMeta(country?: GameCountry | null): CountryBootMeta {
  const code = resolveGameCountry(country);
  let cached = bootMetaCache.get(code);
  if (!cached) {
    const [nameCount, constraints, flag, heTuple, enTuple] = BOOT_META_TUPLES[code];
    const { idlePrefetchEligible } = SHARED_COUNTRIES[code];
    cached = {
      nameCount,
      constraints,
      constraintSet: new Set<string>(constraints),
      prefetch: idlePrefetchEligible,
      flag,
      bootCopy: Object.freeze({
        he: unpackBootCopy(heTuple),
        en: unpackBootCopy(enTuple),
      }),
    };
    bootMetaCache.set(code, cached);
  }
  return cached;
}
