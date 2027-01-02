/**
 * Lightweight per-country rarity examples and script metadata shared by
 * the lazy-loaded Home rarity strip and `countryRegistry.ts`.
 *
 * Kept separate from `countryBootMeta.ts` so the precached `types` / initial
 * Home shell bundle does not pay for rarity example strings on returning visits.
 */

import { type GameCountry, resolveGameCountry } from "../../shared/countries";

export interface CountryRarityExample {
  readonly name: string;
  readonly fallbackCount: number;
}

interface CountryRarityExampleSet {
  readonly inputDir: "rtl" | "ltr";
  readonly inputLang: string;
  readonly rarityExamples: readonly [
    CountryRarityExample,
    CountryRarityExample,
    CountryRarityExample,
  ];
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

const freeze = Object.freeze;
const rarityExamplesCache = new Map<GameCountry, CountryRarityExampleSet>();

export function getCountryRarityExamples(country?: GameCountry | null): CountryRarityExampleSet {
  const code = resolveGameCountry(country);
  let cached = rarityExamplesCache.get(code);
  if (!cached) {
    const [commonName, commonCount, greatName, greatCount, ultraName, ultraCount, inputLang] =
      RARITY_EXAMPLE_TUPLES[code];
    const rarityExamples: readonly [
      CountryRarityExample,
      CountryRarityExample,
      CountryRarityExample,
    ] = freeze([
      freeze({ name: commonName, fallbackCount: commonCount }),
      freeze({ name: greatName, fallbackCount: greatCount }),
      freeze({ name: ultraName, fallbackCount: ultraCount }),
    ]);
    cached = freeze({
      inputDir: code === "IL" ? "rtl" : "ltr",
      inputLang,
      rarityExamples,
    });
    rarityExamplesCache.set(code, cached);
  }
  return cached;
}
