// @vitest-environment node
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { brotliDecompressSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import {
  aggregateFrRecords,
  canonicalizeFrName,
  parseInseeCsv,
} from "../../scripts/build-fr-names.mjs";
import { aggregateUkRecords, canonicalizeUkName } from "../../scripts/build-uk-names.mjs";
import {
  compressInsightsBrotli,
  deriveUnisexNames,
  packageFrontCodedBinary,
  sortLexicographically,
  verifyFrontCodedBinary,
} from "../../scripts/lib/dataset-packager.mjs";
import { createNameDatabase } from "../engine/database";
import { decodeFrontCodedBinaryNames, decodeFrontCodedBinaryTable } from "./binaryNamesCodec";
import {
  FR_NAMES_DB_COUNT,
  FR_NAMES_DB_META,
  FR_PLACEHOLDER_NAMES,
  FR_UNISEX_NAMES,
  FR_UNISEX_NAMES_COUNT,
} from "./fr/namesMeta";
import { __resetNameInsightsForTests, loadNameInsights } from "./nameInsights";
import { getNameInsightsShardIndex } from "./nameInsightsShard";
import { loadNamesTable } from "./namesLoader";
import { __resetLoadedNamesDbForTests, getLoadedNamesTable } from "./namesStore";
import {
  UK_NAMES_DB_COUNT,
  UK_NAMES_DB_META,
  UK_PLACEHOLDER_NAMES,
  UK_UNISEX_NAMES,
  UK_UNISEX_NAMES_COUNT,
} from "./uk/namesMeta";

const REPO_ROOT = resolve(__dirname, "../..");

describe("shared dataset packager (scripts/lib/dataset-packager.mjs)", () => {
  it("packages and verifies NFCB v1 binary payloads deterministically and rejects corruption", () => {
    const counts = new Map<string, number>([
      ["Chloé", 167_330],
      ["Gabriel", 410_200],
      ["Léo", 125_400],
      ["Oliver", 190_333],
      ["Élodie", 92_150],
    ]);
    const sorted = sortLexicographically(Array.from(counts.keys()));
    const { binary } = packageFrontCodedBinary(sorted, counts);

    // Must round-trip cleanly through both the Node verifier and runtime decoder
    expect(() => verifyFrontCodedBinary(binary, sorted, counts)).not.toThrow();
    const decoded = decodeFrontCodedBinaryNames(binary);
    expect(Object.keys(decoded)).toEqual(sorted);
    for (const [name, count] of counts) {
      expect(decoded[name]).toBe(count);
    }

    // Corrupting a payload byte must fail deterministic verification
    const corrupted = new Uint8Array(binary);
    corrupted[corrupted.length - 1] = (corrupted[corrupted.length - 1] ?? 0) ^ 0xff;
    expect(() => verifyFrontCodedBinary(corrupted, sorted, counts)).toThrow();
  });

  it("re-encodes the shipped USA binary dataset byte-for-byte identically", () => {
    const usaBinPath = resolve(REPO_ROOT, "src/data/usa/namesDbData.bin");
    const shippedBytes = new Uint8Array(readFileSync(usaBinPath));
    const table = decodeFrontCodedBinaryTable(shippedBytes);
    const counts = new Map<string, number>();
    const names: string[] = [];
    for (let i = 0; i < table.names.length; i++) {
      const name = table.names[i]!;
      names.push(name);
      counts.set(name, table.counts[i]!);
    }

    const { binary: repackaged } = packageFrontCodedBinary(names, counts);
    expect(repackaged.byteLength).toBe(shippedBytes.byteLength);
    expect(Buffer.compare(Buffer.from(repackaged), Buffer.from(shippedBytes))).toBe(0);
  });

  it("derives unisex names deterministically and round-trips Brotli insights", () => {
    const sorted = ["Alex", "Oliver", "Tiny"];
    const filteredCounts = new Map<string, number>([
      ["Alex", 9500],
      ["Oliver", 190120],
      ["Tiny", 400],
    ]);
    const maleCounts = new Map<string, number>([
      ["Alex", 5000],
      ["Oliver", 190000],
      ["Tiny", 200],
    ]);
    const femaleCounts = new Map<string, number>([
      ["Alex", 4500],
      ["Oliver", 120],
      ["Tiny", 200],
    ]);
    const unisex = deriveUnisexNames(sorted, filteredCounts, maleCounts, femaleCounts);
    expect(unisex).toEqual(["Alex"]);

    const insights: Record<string, number[]> = {
      Alex: [5000, 4500, 2005, 800, 1000, 3000, 3500, 2000],
      Oliver: [190000, 120, 2015, 7000, 20000, 60000, 70000, 40120],
    };
    const compressed = compressInsightsBrotli(insights);
    const parsed = JSON.parse(brotliDecompressSync(compressed).toString("utf8")) as Record<
      string,
      number[]
    >;
    expect(parsed.Alex).toEqual(insights.Alex);
    expect(parsed.Oliver).toEqual(insights.Oliver);
  });
});

describe("UK ONS dataset adapter & shipped assets (GB)", () => {
  it("filters ONS placeholder tokens and non-name rows cleanly", () => {
    expect(canonicalizeUkName("  Oliver  ")).toBe("Oliver");
    expect(canonicalizeUkName("Amelia-Rose")).toBe("Amelia-Rose");

    const agg = aggregateUkRecords([
      { name: "Baby", sex: "M", year: 2020, count: 500 },
      { name: "A", sex: "F", year: 2020, count: 10 },
      { name: "A.J.", sex: "M", year: 2020, count: 15 },
      { name: "Abdul-", sex: "M", year: 2020, count: 12 },
      { name: "Oliver", sex: "M", year: 2015, count: 6941 },
      { name: "OLIVER", sex: "M", year: 2016, count: 6623 },
      { name: "Charlie", sex: "M", year: 2015, count: 4000 },
      { name: "Charlie", sex: "F", year: 2015, count: 900 },
    ]);

    expect(agg.filteredCounts.has("Baby")).toBe(false);
    expect(agg.filteredCounts.has("A")).toBe(false);
    expect(agg.filteredCounts.has("A.J.")).toBe(false);
    expect(agg.filteredCounts.has("Abdul-")).toBe(false);
    expect(agg.excludedPlaceholders).toContain("Baby");
    expect(agg.excludedNonNames.length).toBeGreaterThanOrEqual(3);
    expect(agg.filteredCounts.get("Oliver")).toBe(13_564);
    expect(agg.unisexNames).toEqual(["Charlie"]);
  });

  it("ships valid UK ONS binary DB, OGL v3.0 metadata, unisex set, and Brotli insights", () => {
    const ukBin = new Uint8Array(readFileSync(resolve(REPO_ROOT, "src/data/uk/namesDbData.bin")));
    const decoded = decodeFrontCodedBinaryNames(ukBin);
    const names = Object.keys(decoded);

    expect(names.length).toBe(UK_NAMES_DB_COUNT);
    expect(names.length).toBeGreaterThan(30_000);
    expect(UK_NAMES_DB_META.license).toContain("OGL v3.0");
    expect(UK_NAMES_DB_META.source).toContain("Office for National Statistics");
    expect(UK_NAMES_DB_META.minCount).toBeGreaterThanOrEqual(3);
    expect(UK_PLACEHOLDER_NAMES.has("Baby")).toBe(true);
    expect(UK_UNISEX_NAMES.size).toBe(UK_UNISEX_NAMES_COUNT);
    expect(UK_UNISEX_NAMES.size).toBeGreaterThan(50);

    // Excluded placeholder must not exist in shipped binary
    expect(decoded.Baby).toBeUndefined();
    expect(decoded.Oliver).toBeGreaterThan(100_000);
    expect(decoded.Olivia).toBeGreaterThan(100_000);

    // Verify UK NameDatabase lookup
    const ukDb = createNameDatabase(decoded, { country: "GB" });
    expect(ukDb.lookup("oliver")).toEqual({
      found: true,
      canonical: "Oliver",
      count: decoded.Oliver,
      source: "local_db",
    });

    // Verify UK Brotli insights payload (4 decade buckets: 1996-1999, 2000s, 2010s, 2020-2025)
    const insightsBr = readFileSync(resolve(REPO_ROOT, "src/data/uk/nameInsightsData.json.br"));
    const insights = JSON.parse(brotliDecompressSync(insightsBr).toString("utf8")) as Record<
      string,
      number[]
    >;
    expect(insights.Oliver).toBeDefined();
    expect(insights.Oliver).toHaveLength(8);
  });
});

describe("France INSEE dataset adapter, UTF-8 NFC & diacritic matching (FR)", () => {
  it("filters INSEE placeholders (_PRENOMS_RARES, etc.) and parses both 2025 and classic CSV schemas", () => {
    expect(canonicalizeFrName("CHLOÉ")).toBe("Chloé");
    expect(canonicalizeFrName("JEAN-LUC")).toBe("Jean-Luc");
    expect(canonicalizeFrName("Chloe\u0301")).toBe("Chloé"); // NFD -> NFC

    // 2025 INSEE schema (sexe;prenom;periode;valeur;rang)
    const csv2025 = [
      "sexe;prenom;periode;valeur;rang",
      "2;CHLOÉ;2010;4200;5",
      "2;CHLOE;2010;150;120",
      "1;_PRENOMS_RARES;2010;99999;0",
      "2;CHLOÉ;XXXX;10;0",
    ].join("\n");
    const parsed2025 = parseInseeCsv(csv2025);
    expect(parsed2025).toHaveLength(4);
    expect(parsed2025[0]).toEqual({ name: "CHLOÉ", sex: "F", year: 2010, count: 4200 });
    expect(parsed2025[3]?.year).toBeNull();

    // Classic INSEE schema (sexe;preusuel;annais;nombre)
    const csvClassic = [
      "sexe;preusuel;annais;nombre",
      "1;LÉO;2020;3500",
      "1;LEO;2020;400",
      "2;_PRENOMS_RARES;2020;12000",
    ].join("\n");
    const parsedClassic = parseInseeCsv(csvClassic);
    expect(parsedClassic).toHaveLength(3);

    const agg = aggregateFrRecords([...parsed2025, ...parsedClassic]);
    expect(agg.filteredCounts.has("_PRENOMS_RARES")).toBe(false);
    expect(agg.excludedPlaceholders).toContain("_PRENOMS_RARES");
    // Diacritic variants merge deterministically under the highest-frequency canonical UTF-8 NFC form
    expect(agg.filteredCounts.get("Chloé")).toBe(4360);
    expect(agg.filteredCounts.has("Chloe")).toBe(false);
    expect(agg.filteredCounts.get("Léo")).toBe(3900);
    expect(agg.filteredCounts.has("Leo")).toBe(false);
  });

  it("ships valid France INSEE binary DB, Licence Ouverte v2.0 metadata, and supports diacritic-insensitive lookup with canonical UTF-8 display", async () => {
    const frBin = new Uint8Array(readFileSync(resolve(REPO_ROOT, "src/data/fr/namesDbData.bin")));
    const decoded = decodeFrontCodedBinaryNames(frBin);
    const names = Object.keys(decoded);

    expect(names.length).toBe(FR_NAMES_DB_COUNT);
    expect(names.length).toBeGreaterThan(35_000);
    expect(FR_NAMES_DB_META.license).toContain("Licence Ouverte v2.0");
    expect(FR_NAMES_DB_META.source).toContain("INSEE");
    expect(FR_PLACEHOLDER_NAMES.has("_PRENOMS_RARES")).toBe(true);
    expect(FR_UNISEX_NAMES.size).toBe(FR_UNISEX_NAMES_COUNT);
    expect(FR_UNISEX_NAMES.size).toBeGreaterThan(50);

    // Placeholders excluded
    expect(decoded._PRENOMS_RARES).toBeUndefined();
    expect(decoded.Chloé).toBeGreaterThan(100_000);

    // Deterministic diacritic-insensitive lookup in NameDatabase -> canonical UTF-8 NFC display
    const frDb = createNameDatabase(decoded, { country: "FR" });
    const expected = { found: true, canonical: "Chloé", count: decoded.Chloé, source: "local_db" };
    expect(frDb.lookup("Chloé")).toEqual(expected);
    expect(frDb.lookup("Chloe")).toEqual(expected);
    expect(frDb.lookup("chloe")).toEqual(expected);
    expect(frDb.lookup("CHLOÉ")).toEqual(expected);
    expect(frDb.lookup("Chloe\u0301")).toEqual(expected); // NFD decomposed acute accent

    // Verify sharded Name Insights diacritic-insensitive lookup resolves "Chloe" -> "Chloé"
    const insightsBr = readFileSync(resolve(REPO_ROOT, "src/data/fr/nameInsightsData.json.br"));
    const allFrInsights = JSON.parse(brotliDecompressSync(insightsBr).toString("utf8")) as Record<
      string,
      number[]
    >;
    expect(allFrInsights.Chloé).toBeDefined();
    expect(allFrInsights.Chloé).toHaveLength(17); // 4 header fields + 13 decades (1900s..2020-2025)

    const chloeShardIndex = getNameInsightsShardIndex("Chloe", "FR");
    expect(chloeShardIndex).toBe(getNameInsightsShardIndex("Chloé", "FR"));

    __resetNameInsightsForTests(async (shardIndex, _url, country) => {
      if (country === "FR" && shardIndex === chloeShardIndex) {
        return { Chloé: allFrInsights.Chloé! };
      }
      return {} as Record<string, readonly number[]>;
    });

    try {
      const insight = await loadNameInsights("Chloe", "FR");
      expect(insight).not.toBeNull();
      expect(insight?.name).toBe("Chloé");
      expect(insight?.total).toBe(
        (allFrInsights.Chloé?.[0] ?? 0) + (allFrInsights.Chloé?.[1] ?? 0),
      );
      expect(insight?.decades).toHaveLength(13);
    } finally {
      __resetNameInsightsForTests();
    }
  });
});

describe("lazy loader isolation for GB and FR", () => {
  it("loads GB and FR tables lazily without cross-populating other countries", async () => {
    __resetLoadedNamesDbForTests();
    expect(getLoadedNamesTable("GB")).toBeNull();
    expect(getLoadedNamesTable("FR")).toBeNull();

    const gbTable = await loadNamesTable("GB");
    expect(gbTable.names.length).toBe(UK_NAMES_DB_COUNT);
    expect(getLoadedNamesTable("GB")).toBe(gbTable);
    expect(getLoadedNamesTable("FR")).toBeNull();

    const frTable = await loadNamesTable("FR");
    expect(frTable.names.length).toBe(FR_NAMES_DB_COUNT);
    expect(getLoadedNamesTable("FR")).toBe(frTable);

    __resetLoadedNamesDbForTests();
  });
});
