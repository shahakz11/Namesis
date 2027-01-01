/**
 * Minimal initial-bundle-safe country metadata used by the Home shell,
 * host settings sanitizer, and idle prefetch scheduler.
 *
 * Kept intentionally tiny and free of heavy UI/insights descriptors so the
 * Home entry bundle stays well below the 200 KB raw / 70 KB gzip budget.
 * `src/data/countryRegistry.ts` composes these entries into the full
 * `COUNTRY_REGISTRY` so there is a single source of truth per country.
 */

import {
  IE_ACTIVE_CONSTRAINT_IDS,
  IL_ACTIVE_CONSTRAINT_IDS,
  US_ACTIVE_CONSTRAINT_IDS,
} from "@/engine/activeConstraintIds";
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

type BootMetaTuple = readonly [
  nameCount: number,
  flag: string,
  heShort: string,
  heAdj: string,
  heAgencyOrDataset: string,
  enShort: string,
  enDataset: string,
  enQual: string,
  enLoc?: string,
  heQual?: string,
  heLoc?: string,
];

const HE_NAMES_PREFIX = "מאגר השמות ה";
const EN_NAMES_SUFFIX = " Names Dataset";
const UK_AGENCIES = "(ONS · NRS · NISRA)";
const CA_AGENCY = "Statistics Canada";

const BOOT_META_TUPLES: Readonly<Record<GameCountry, BootMetaTuple>> = {
  IL: [
    19_734,
    "🇮🇱",
    "ישראל",
    "ישראלי",
    "מאגר הלמ״ס המלא",
    "Israel",
    "Full Israeli CBS Dataset",
    "Israeli",
    "",
    "ישראליים",
    "במדינה",
  ],
  US: [
    105_937,
    "🇺🇸",
    "ארה״ב",
    "אמריקאי באנגלית",
    `${HE_NAMES_PREFIX}אמריקאי (SSA)`,
    "USA",
    `US SSA${EN_NAMES_SUFFIX}`,
    "US",
    "",
  ],
  GB: [
    39_749,
    "🇬🇧",
    "בריטניה",
    "בריטי",
    UK_AGENCIES,
    "UK",
    `UK${EN_NAMES_SUFFIX} ${UK_AGENCIES}`,
    "UK",
    " in the UK",
  ],
  FR: [
    43_456,
    "🇫🇷",
    "צרפת",
    "צרפתי",
    "(INSEE)",
    "France",
    `France INSEE${EN_NAMES_SUFFIX}`,
    "French",
  ],
  CA: [
    18_992,
    "🇨🇦",
    "קנדה",
    "קנדי",
    `(${CA_AGENCY})`,
    "Canada",
    `${CA_AGENCY}${EN_NAMES_SUFFIX}`,
    "Canadian",
  ],
  IE: [6_047, "🇮🇪", "אירלנד", "אירי", "(CSO)", "Ireland", `Ireland CSO${EN_NAMES_SUFFIX}`, "Irish"],
  CH: [
    64_925,
    "🇨🇭",
    "שווייץ",
    "שווייצרי",
    "(BFS)",
    "Switzerland",
    `Switzerland BFS${EN_NAMES_SUFFIX}`,
    "Swiss",
  ],
  AT: [
    23_848,
    "🇦🇹",
    "אוסטריה",
    "אוסטרי",
    "(Statistik Austria)",
    "Austria",
    `Austria Statistik Austria${EN_NAMES_SUFFIX}`,
    "Austrian",
  ],
};

const freeze = Object.freeze;
const bootMetaCache = new Map<GameCountry, CountryBootMeta>();

function makeBootCopy(
  short: string,
  badgeDatasetName: string,
  badgeQualifier: string,
  taglineAdjective: string,
  taglineLocation: string,
): CountryBootLocaleTokens {
  return freeze({
    short,
    badgeDatasetName,
    badgeQualifier,
    taglineAdjective,
    taglineLocation,
  });
}

export function getCountryBootMeta(country?: GameCountry | null): CountryBootMeta {
  const code = resolveGameCountry(country);
  let cached = bootMetaCache.get(code);
  if (!cached) {
    const [
      nameCount,
      flag,
      heShort,
      heAdj,
      heAgencyOrDataset,
      enShort,
      enDataset,
      enQual,
      enLoc,
      heQual,
      heLoc,
    ] = BOOT_META_TUPLES[code];
    const constraints =
      code === "IL"
        ? IL_ACTIVE_CONSTRAINT_IDS
        : code === "IE" || code === "CH" || code === "AT"
          ? IE_ACTIVE_CONSTRAINT_IDS
          : US_ACTIVE_CONSTRAINT_IDS;
    const heDataset = heAgencyOrDataset.startsWith("(")
      ? `${HE_NAMES_PREFIX}${heAdj} ${heAgencyOrDataset}`
      : heAgencyOrDataset;
    const inHe = `ב${heShort}`;
    cached = {
      nameCount,
      constraints,
      constraintSet: new Set<string>(constraints),
      prefetch: SHARED_COUNTRIES[code].idlePrefetchEligible,
      flag,
      bootCopy: freeze({
        he: makeBootCopy(heShort, heDataset, heQual ?? inHe, heAdj, heLoc ?? inHe),
        en: makeBootCopy(enShort, enDataset, enQual, enQual, enLoc ?? ` in ${enShort}`),
      }),
    };
    bootMetaCache.set(code, cached);
  }
  return cached;
}
