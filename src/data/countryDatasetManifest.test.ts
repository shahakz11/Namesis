import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  BINARY_NAMES_HEADER_BYTES,
  BINARY_NAMES_MAGIC,
  BINARY_NAMES_VERSION,
  decodeFrontCodedBinaryNames,
  decodeFrontCodedBinaryTable,
  encodeFrontCodedBinary,
} from "@/data/binaryNamesCodec";
import {
  COUNTRY_DATASET_LIST,
  COUNTRY_DATASET_MANIFEST,
  computeDatasetCacheMaxEntries,
  computeInsightsCacheMaxEntries,
  computeLazyAssetsCacheMaxEntries,
  DATASET_CACHE_VERSION,
  deriveCountryInsightsAttributionKeys,
  INSIGHTS_CACHE_VERSION,
  SHARED_DATASET_CACHE_NAME,
  SHARED_INSIGHTS_CACHE_NAME,
} from "@/data/countryDatasetManifest";
import { unpackInsightTuple } from "@/data/nameInsights";
import {
  getNameInsightsShardKeyForNormalizer,
  NAME_INSIGHTS_SHARD_COUNTS,
} from "@/data/nameInsightsShard";
import { GAME_COUNTRIES } from "../../shared/countries";

const REPO_ROOT = resolve(import.meta.dirname, "../..");

describe("shared country dataset manifest, binary codec, and declarative insights", () => {
  it("declares complete, unique manifest entries for every country in GAME_COUNTRIES with existing source files", () => {
    expect(Object.keys(COUNTRY_DATASET_MANIFEST).sort()).toEqual([...GAME_COUNTRIES].sort());
    expect(COUNTRY_DATASET_LIST).toHaveLength(GAME_COUNTRIES.length);

    const slugs = new Set<string>();
    const chunkNames = new Set<string>();
    const virtualIds = new Set<string>();

    for (const entry of COUNTRY_DATASET_LIST) {
      expect(slugs.has(entry.slug)).toBe(false);
      slugs.add(entry.slug);
      expect(chunkNames.has(entry.chunkName)).toBe(false);
      chunkNames.add(entry.chunkName);
      expect(virtualIds.has(entry.virtualModuleId)).toBe(false);
      virtualIds.add(entry.virtualModuleId);

      expect(existsSync(resolve(REPO_ROOT, entry.sourceFilePath))).toBe(true);
      expect(existsSync(resolve(REPO_ROOT, entry.insights.sourceFilePath))).toBe(true);
      expect(entry.insights.compression).toBe("br");
      expect(entry.insights.sourceFilePath.endsWith(".json.br")).toBe(true);
      expect(NAME_INSIGHTS_SHARD_COUNTS[entry.code]).toBe(entry.insights.shardCount);
    }

    expect(SHARED_DATASET_CACHE_NAME).toBe(`namesis-names-db-${DATASET_CACHE_VERSION}`);
    expect(SHARED_DATASET_CACHE_NAME).toBe("namesis-names-db-v3");
    expect(SHARED_INSIGHTS_CACHE_NAME).toBe(`namesis-name-insights-${INSIGHTS_CACHE_VERSION}`);
    expect(SHARED_INSIGHTS_CACHE_NAME).toBe("namesis-name-insights-v2");
    expect(computeDatasetCacheMaxEntries(COUNTRY_DATASET_LIST)).toBe(
      COUNTRY_DATASET_LIST.length * 2,
    );
    const totalShards = COUNTRY_DATASET_LIST.reduce(
      (sum, entry) => sum + entry.insights.shardCount,
      0,
    );
    expect(totalShards).toBeLessThan(550);
    expect(computeInsightsCacheMaxEntries(COUNTRY_DATASET_LIST)).toBe(totalShards);
    expect(computeLazyAssetsCacheMaxEntries(COUNTRY_DATASET_LIST)).toBe(
      128 + COUNTRY_DATASET_LIST.length * 8,
    );
  });

  it("derives deterministic insights attribution i18n keys from country slugs", () => {
    expect(deriveCountryInsightsAttributionKeys("il")).toEqual({
      sourceNameKey: "iIlS",
      shortNameKey: "iIlN",
      shareTriviaKey: "iShIl",
      totalBadgeKey: "iTIl",
    });
    expect(deriveCountryInsightsAttributionKeys("us")).toEqual({
      sourceNameKey: "iUsS",
      shortNameKey: "iUsN",
      shareTriviaKey: "iShUs",
      totalBadgeKey: "iTUs",
    });
    expect(deriveCountryInsightsAttributionKeys("ca")).toEqual({
      sourceNameKey: "iCaS",
      shortNameKey: "iCaN",
      shareTriviaKey: "iShCa",
      totalBadgeKey: "iTCa",
    });
  });

  it("preserves NFCB v1 wire format in binaryNamesCodec.ts without regenerating .bin payloads", () => {
    expect(BINARY_NAMES_MAGIC).toEqual([0x4e, 0x46, 0x43, 0x42]);
    expect(BINARY_NAMES_VERSION).toBe(1);
    expect(BINARY_NAMES_HEADER_BYTES).toBe(9);

    const encoded = encodeFrontCodedBinary({
      n: "0Alice\n1melia\n0דוד\n0דן",
      c: [120, 45, 97354, 1500],
    });
    expect(Array.from(encoded.subarray(0, 4))).toEqual([0x4e, 0x46, 0x43, 0x42]);
    expect(encoded[4]).toBe(1);

    const table = decodeFrontCodedBinaryTable(encoded);
    expect(table.names).toEqual(["Alice", "Amelia", "דוד", "דן"]);
    expect(Array.from(table.counts)).toEqual([120, 45, 97354, 1500]);

    const record = decodeFrontCodedBinaryNames(encoded);
    expect(record).toEqual({ Alice: 120, Amelia: 45, דוד: 97354, דן: 1500 });
  });

  it("selects shard key normalization from manifest strategy without applying Hebrew final-letter folding to Latin countries", () => {
    // Hebrew strategy folds final letters (ן -> נ) and hyphens -> spaces
    expect(getNameInsightsShardKeyForNormalizer("בן-דוד", "hebrew")).toBe("בנ דוד");
    expect(getNameInsightsShardKeyForNormalizer("בנ דוד", "hebrew")).toBe("בנ דוד");

    // Latin strategy folds diacritics/case/separators and never applies Hebrew final-letter folding
    expect(getNameInsightsShardKeyForNormalizer("Renée-Anne", "latin")).toBe("reneeanne");
    expect(getNameInsightsShardKeyForNormalizer("בן", "latin")).toBe("בן");
  });

  it("unpacks both sectors and decades-only tuple schemas declaratively from manifest decade specs", () => {
    const sectorsInsight = unpackInsightTuple(
      "דוד",
      [100, 20, 90, 15, 10, 5, 1995, 12, 50, 70],
      {
        tupleLayout: "sectors",
        decadeSpecs: [
          { fixedLabel: "1990s", fixedShortLabel: "1990s", startYear: 1990, endYear: 1999 },
          { fixedLabel: "2000s", fixedShortLabel: "2000s", startYear: 2000, endYear: 2009 },
        ],
      },
      "IL",
    );
    expect(sectorsInsight.total).toBe(120);
    expect(sectorsInsight.gender).toEqual({ male: 100, female: 20 });
    expect(sectorsInsight.sectors).toEqual({ jewish: 90, muslim: 15, christian: 10, druze: 5 });
    expect(sectorsInsight.peakYear).toBe(1995);
    expect(sectorsInsight.peakYearCount).toBe(12);
    expect(sectorsInsight.decades.map((d) => d.count)).toEqual([50, 70]);

    const decadesOnlyInsight = unpackInsightTuple("Oliver", [250, 5, 2015, 40, 80, 100, 75], {
      tupleLayout: "decades-only",
      decadeSpecs: [
        { fixedLabel: "2000s", fixedShortLabel: "2000s", startYear: 2000, endYear: 2009 },
        { fixedLabel: "2010s", fixedShortLabel: "2010s", startYear: 2010, endYear: 2019 },
        { fixedLabel: "2020s", fixedShortLabel: "2020s", startYear: 2020, endYear: 2025 },
      ],
    });
    expect(decadesOnlyInsight.total).toBe(255);
    expect(decadesOnlyInsight.gender).toEqual({ male: 250, female: 5 });
    expect(decadesOnlyInsight.sectors).toBeUndefined();
    expect(decadesOnlyInsight.peakYear).toBe(2015);
    expect(decadesOnlyInsight.peakYearCount).toBe(40);
    expect(decadesOnlyInsight.decades.map((d) => d.count)).toEqual([80, 100, 75]);
  });
});
