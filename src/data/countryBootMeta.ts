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
import {
  type GameCountry,
  resolveGameCountry,
  SHARED_COUNTRIES,
  SHARED_COUNTRY_TUPLES,
} from "../../shared/countries";

export interface CountryBootLocaleTokens {
  readonly short: string;
  readonly badgeDatasetName: string;
  readonly badgeQualifier: string;
  readonly taglineAdjective: string;
  readonly taglineLocation: string;
}

export interface CountryBootRarityExample {
  readonly name: string;
  readonly fallbackCount: number;
}

interface CountryBootMeta {
  readonly nameCount: number;
  readonly constraints: readonly ConstraintId[];
  readonly constraintSet: ReadonlySet<string>;
  readonly prefetch: boolean;
  readonly flag: string;
  readonly inputDir: "rtl" | "ltr";
  readonly inputLang: string;
  readonly rarityExamples: readonly [
    CountryBootRarityExample,
    CountryBootRarityExample,
    CountryBootRarityExample,
  ];
  readonly bootCopy: Readonly<Record<UiLocale, CountryBootLocaleTokens>>;
}

type RarityExampleTuple = readonly [
  commonName: string,
  commonCount: number,
  greatName: string,
  greatCount: number,
  ultraName: string,
  ultraCount: number,
  inputLang: string,
];

const RARITY_EXAMPLE_TUPLES: Readonly<Record<GameCountry, RarityExampleTuple>> = {
  IL: ["דוד", 97354, "עתליה", 615, "מתושלח", 5, "he"],
  US: ["James", 5274520, "Calliope", 6098, "Methuselah", 5, "en"],
  GB: ["Jack", 216053, "Zephyr", 434, "Zyren", 3, "en"],
  FR: ["Marie", 2256975, "Anne-France", 1000, "Émée", 5, "fr"],
  CA: ["William", 68025, "Zephyr", 351, "Aabir", 5, "en"],
  IE: ["John", 73225, "Croíadh", 211, "Abigeál", 3, "en"],
  CH: ["Maria", 73705, "Angèle", 426, "Ambjörn", 4, "de"],
  AT: ["Michael", 41763, "Cäcilia", 207, "Agustín", 2, "de"],
};

type BootMetaTuple = readonly [
  nameCount: number,
  flag: string,
  heAdj: string,
  agency: string,
  enQual: string,
  enDataset?: string,
  enLoc?: string,
  heShort?: string,
  enShort?: string,
  heQual?: string,
  heLoc?: string,
];

const HE_NAMES_PREFIX = "מאגר השמות ה";
const EN_NAMES_SUFFIX = " Names Dataset";
const UK_AGENCIES = "(ONS · NRS · NISRA)";

const BOOT_META_TUPLES: Readonly<Record<GameCountry, BootMetaTuple>> = {
  IL: [
    19_734,
    "🇮🇱",
    "ישראלי",
    "מאגר הלמ״ס המלא",
    "Israeli",
    "Full Israeli CBS Dataset",
    "",
    undefined,
    "Israel",
    "ישראליים",
    "במדינה",
  ],
  US: [
    105_937,
    "🇺🇸",
    "אמריקאי באנגלית",
    `${HE_NAMES_PREFIX}אמריקאי (SSA)`,
    "US",
    `US SSA${EN_NAMES_SUFFIX}`,
    "",
    "ארה״ב",
    "USA",
  ],
  GB: [
    39_749,
    "🇬🇧",
    "בריטי",
    UK_AGENCIES,
    "UK",
    `UK${EN_NAMES_SUFFIX} ${UK_AGENCIES}`,
    " in the UK",
  ],
  FR: [43_456, "🇫🇷", "צרפתי", "INSEE", "French"],
  CA: [18_992, "🇨🇦", "קנדי", "Statistics Canada", "Canadian"],
  IE: [6_047, "🇮🇪", "אירי", "CSO", "Irish"],
  CH: [64_925, "🇨🇭", "שווייצרי", "BFS", "Swiss"],
  AT: [23_848, "🇦🇹", "אוסטרי", "Statistik Austria", "Austrian"],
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
      heAdj,
      agency,
      enQual,
      explicitEnDataset,
      enLoc,
      explicitHeShort,
      explicitEnShort,
      heQual,
      heLoc,
    ] = BOOT_META_TUPLES[code];
    const [, tzHe, tzEn] = SHARED_COUNTRY_TUPLES[code];
    const heShort = explicitHeShort ?? tzHe;
    const enShort = explicitEnShort ?? tzEn;
    const constraints =
      code === "IL"
        ? IL_ACTIVE_CONSTRAINT_IDS
        : code === "IE" || code === "CH" || code === "AT"
          ? IE_ACTIVE_CONSTRAINT_IDS
          : US_ACTIVE_CONSTRAINT_IDS;
    const heDataset = explicitEnDataset
      ? agency.startsWith("(")
        ? `${HE_NAMES_PREFIX}${heAdj} ${agency}`
        : agency
      : `${HE_NAMES_PREFIX}${heAdj} (${agency})`;
    const enDataset =
      explicitEnDataset ??
      `${agency.includes(enShort) ? agency : `${enShort} ${agency}`}${EN_NAMES_SUFFIX}`;
    const inHe = `ב${heShort}`;
    const [commonName, commonCount, greatName, greatCount, ultraName, ultraCount, inputLang] =
      RARITY_EXAMPLE_TUPLES[code];
    const inputDir = code === "IL" ? "rtl" : "ltr";
    const rarityExamples: readonly [
      CountryBootRarityExample,
      CountryBootRarityExample,
      CountryBootRarityExample,
    ] = freeze([
      freeze({ name: commonName, fallbackCount: commonCount }),
      freeze({ name: greatName, fallbackCount: greatCount }),
      freeze({ name: ultraName, fallbackCount: ultraCount }),
    ]);
    cached = {
      nameCount,
      constraints,
      constraintSet: new Set<string>(constraints),
      prefetch: SHARED_COUNTRIES[code].idlePrefetchEligible,
      flag,
      inputDir,
      inputLang,
      rarityExamples,
      bootCopy: freeze({
        he: makeBootCopy(heShort, heDataset, heQual ?? inHe, heAdj, heLoc ?? inHe),
        en: makeBootCopy(enShort, enDataset, enQual, enQual, enLoc ?? ` in ${enShort}`),
      }),
    };
    bootMetaCache.set(code, cached);
  }
  return cached;
}
