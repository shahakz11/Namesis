// @vitest-environment node
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { brotliDecompressSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import {
  aggregateAtRecords,
  canonicalizeAtName,
  parseStatistikAustriaCsv,
} from "../../scripts/build-at-names.mjs";
import {
  aggregateChRecords,
  canonicalizeChName,
  parseBfsCsv,
} from "../../scripts/build-ch-names.mjs";
import {
  createLatinHygieneValidator,
  foldLatinForKey,
} from "../../scripts/lib/dataset-packager.mjs";
import { getAllActiveConstraintIds, matchesConstraint } from "../engine/constraints";
import { createNameDatabase } from "../engine/database";
import { getCountryNormalizer } from "../engine/normalize";
import {
  AT_NAMES_DB_COUNT,
  AT_NAMES_DB_META,
  AT_PLACEHOLDER_NAMES,
  AT_UNISEX_NAMES,
  AT_UNISEX_NAMES_COUNT,
} from "./at/namesMeta";
import { decodeFrontCodedBinaryNames } from "./binaryNamesCodec";
import {
  CH_NAMES_DB_COUNT,
  CH_NAMES_DB_META,
  CH_PLACEHOLDER_NAMES,
  CH_UNISEX_NAMES,
  CH_UNISEX_NAMES_COUNT,
} from "./ch/namesMeta";
import { __resetNameInsightsForTests, loadNameInsights } from "./nameInsights";
import { getNameInsightsShardIndex } from "./nameInsightsShard";
import { loadNamesTable } from "./namesLoader";
import { __resetLoadedNamesDbForTests, getLoadedNamesTable } from "./namesStore";

const REPO_ROOT = resolve(__dirname, "../..");

describe("Switzerland BFS dataset adapter & shipped assets (CH)", () => {
  it("parses BFS UTF-8 CSVs, filters placeholders/non-names, merges diacritic variants, and aggregates 12 decades", () => {
    expect(canonicalizeChName("JÜRGEN")).toBe("Jürgen");
    expect(canonicalizeChName("HÉLÈNE")).toBe("Hélène");
    expect(canonicalizeChName("JEAN-LUC")).toBe("Jean-Luc");
    expect(canonicalizeChName("Ju\u0308rgen")).toBe("Jürgen"); // NFD -> NFC
    expect(canonicalizeChName("A.")).toBe("");
    expect(canonicalizeChName("Iii")).toBe("");
    expect(canonicalizeChName("A J")).toBe("");
    expect(foldLatinForKey("Irmak")).toBe("irmak");
    expect(foldLatinForKey("Pınar")).toBe("pinar");

    const sampleMaleCsv = [
      '"TIME_PERIOD","firstname","YEAROFBIRTH","VALUE","OBS_STATUS"',
      '"2025","Jurgen","1955","200","A"',
      '"2025","Jürgen","1965","1200","A"',
      '"2025","Unbekannt","2020","10","A"',
      '"2025","Baby","2022","5","A"',
      '"2025","III","2021","3","A"',
      '"2025","Daniel","1980","3000","A"',
    ].join("\n");

    const sampleFemaleCsv = [
      '"TIME_PERIOD","firstname","YEAROFBIRTH","VALUE","OBS_STATUS"',
      '"2025","Hedwig","1915","15","A"',
      '"2025","Maria","2024","2500","A"',
    ].join("\n");

    const maleRecords = parseBfsCsv(sampleMaleCsv, "M");
    const femaleRecords = parseBfsCsv(sampleFemaleCsv, "F");
    expect(maleRecords).toHaveLength(6);
    expect(femaleRecords).toHaveLength(2);

    const agg = aggregateChRecords([...maleRecords, ...femaleRecords]);
    expect(agg.filteredCounts.has("Unbekannt")).toBe(false);
    expect(agg.filteredCounts.has("Baby")).toBe(false);
    expect(agg.filteredCounts.has("Iii")).toBe(false);
    expect(agg.excludedPlaceholders).toContain("Unbekannt");
    expect(agg.excludedPlaceholders).toContain("Baby");
    expect(agg.filteredCounts.get("Jürgen")).toBe(1400);
    expect(agg.filteredCounts.has("Jurgen")).toBe(false);
    // 16 integers: [male, female, peakYear, peakCount, ...12 decades]
    expect(agg.insights.Jürgen).toHaveLength(16);
    expect(agg.insights.Jürgen?.slice(0, 4)).toEqual([1400, 0, 1965, 1200]);
    expect(agg.insights.Hedwig?.[4]).toBe(15); // 1915-1919 bucket
    expect(agg.insights.Maria?.[15]).toBe(2500); // 2020-2025 bucket
  });

  it("ships valid Switzerland binary DB, Swiss OGD terms_by metadata, diacritic/ß/dotless-i lookup, and 12-decade insights", async () => {
    const chBin = new Uint8Array(readFileSync(resolve(REPO_ROOT, "src/data/ch/namesDbData.bin")));
    const decoded = decodeFrontCodedBinaryNames(chBin);
    const names = Object.keys(decoded);

    expect(names.length).toBe(CH_NAMES_DB_COUNT);
    expect(names.length).toBeGreaterThan(60_000);
    expect(CH_NAMES_DB_META.license).toContain("terms_by");
    expect(CH_NAMES_DB_META.source).toContain("BFS");
    expect(CH_PLACEHOLDER_NAMES.has("Unbekannt")).toBe(true);
    expect(CH_UNISEX_NAMES.size).toBe(CH_UNISEX_NAMES_COUNT);

    expect(decoded.Unbekannt).toBeUndefined();
    expect(decoded.Baby).toBeUndefined();
    expect(decoded.Maria).toBeGreaterThan(70_000);

    const validateCh = createLatinHygieneValidator({ extraPlaceholders: CH_PLACEHOLDER_NAMES });
    for (const name of names) {
      expect(validateCh(name).valid, `CH bundled name failed hygiene: "${name}"`).toBe(true);
    }

    // Normalizer handles umlauts, ß, and Turkish dotless ı
    const chNorm = getCountryNormalizer("CH");
    expect(chNorm.toDedupeKey("Jürgen")).toBe("jurgen");
    expect(chNorm.toDedupeKey("Weiß")).toBe("weiss");
    expect(chNorm.toDedupeKey("Pınar")).toBe("pinar");

    const chDb = createNameDatabase(decoded, { country: "CH" });
    const expectedJurgen = {
      found: true,
      canonical: "Jürgen",
      count: decoded.Jürgen,
      source: "local_db",
    };
    expect(chDb.lookup("Jürgen")).toEqual(expectedJurgen);
    expect(chDb.lookup("Jurgen")).toEqual(expectedJurgen);
    expect(chDb.lookup("JÜRGEN")).toEqual(expectedJurgen);
    expect(chDb.lookup("Ju\u0308rgen")).toEqual(expectedJurgen);

    // Every active CH constraint matches >= 100 names
    for (const id of getAllActiveConstraintIds("CH")) {
      let matchCount = 0;
      for (const name of names) {
        if (matchesConstraint(name, id, "CH")) {
          matchCount += 1;
        }
      }
      expect(matchCount, `CH constraint "${id}" has too few matches`).toBeGreaterThanOrEqual(100);
    }

    // Verify sharded Name Insights (12 decades: 1915-1919..2020-2025)
    const insightsBr = readFileSync(resolve(REPO_ROOT, "src/data/ch/nameInsightsData.json.br"));
    const allChInsights = JSON.parse(brotliDecompressSync(insightsBr).toString("utf8")) as Record<
      string,
      number[]
    >;
    expect(allChInsights.Maria).toHaveLength(16);
    expect(allChInsights.Jürgen).toHaveLength(16);

    __resetNameInsightsForTests();
    const shardIdx = getNameInsightsShardIndex("Jürgen", "CH", 64);
    expect(shardIdx).toBe(getNameInsightsShardIndex("Jurgen", "CH", 64));
    const loaded = await loadNameInsights("Jurgen", "CH");
    expect(loaded).not.toBeNull();
    expect(loaded?.country).toBe("CH");
    expect(loaded?.decades).toHaveLength(12);

    // Loader round-trip via virtual:names-db-ch
    __resetLoadedNamesDbForTests();
    const table = await loadNamesTable("CH");
    expect(table.names.length).toBe(CH_NAMES_DB_COUNT);
    expect(getLoadedNamesTable("CH")).toBe(table);
  });
});

describe("Austria Statistik Austria dataset adapter & shipped assets (AT)", () => {
  it("parses semicolon CSV, applies optional ODS original-spelling enrichment, filters placeholders, and aggregates 5 decades", () => {
    expect(canonicalizeAtName("JÜRGEN")).toBe("Jürgen");
    expect(canonicalizeAtName("HANS-JÖRG")).toBe("Hans-Jörg");
    expect(canonicalizeAtName("A.")).toBe("");
    expect(canonicalizeAtName("Iii")).toBe("");

    const sampleCsv = [
      "C-JAHR-0;C-WOHNBEZIRK-0;C-GESCHLECHT-0;F-VORNAME_NORMALISIERT;F-ANZAHL_LGEB",
      "1985;101;1;Rene;120",
      "1995;101;1;Rene;300",
      "2022;101;2;Zoe;250",
      "2022;101;2;Mädchen;4",
      "2022;101;1;Boy;2",
      "2022;101;1;Lukas;1500",
    ].join("\n");

    const parsed = parseStatistikAustriaCsv(sampleCsv);
    expect(parsed).toHaveLength(6);

    const odsEnrichment = new Map<string, string>([
      ["rene", "René"],
      ["zoe", "Zoé"],
    ]);
    const agg = aggregateAtRecords(parsed, odsEnrichment);
    expect(agg.filteredCounts.has("Mädchen")).toBe(false);
    expect(agg.filteredCounts.has("Boy")).toBe(false);
    expect(agg.excludedPlaceholders).toContain("Mädchen");
    expect(agg.excludedPlaceholders).toContain("Boy");
    expect(agg.enrichedSpellings).toBe(2);
    expect(agg.filteredCounts.get("René")).toBe(420);
    expect(agg.filteredCounts.get("Zoé")).toBe(250);
    // 9 integers: [male, female, peakYear, peakCount, ...5 decades]
    expect(agg.insights.René).toEqual([420, 0, 1995, 300, 120, 300, 0, 0, 0]);
    expect(agg.insights.Lukas).toEqual([1500, 0, 2022, 1500, 0, 0, 0, 0, 1500]);
  });

  it("ships valid Austria binary DB, CC BY 4.0 metadata, ODS-enriched diacritic lookup, and 5-decade insights", async () => {
    const atBin = new Uint8Array(readFileSync(resolve(REPO_ROOT, "src/data/at/namesDbData.bin")));
    const decoded = decodeFrontCodedBinaryNames(atBin);
    const names = Object.keys(decoded);

    expect(names.length).toBe(AT_NAMES_DB_COUNT);
    expect(names.length).toBeGreaterThan(20_000);
    expect(AT_NAMES_DB_META.license).toContain("CC BY 4.0");
    expect(AT_NAMES_DB_META.source).toContain("Statistik Austria");
    expect(AT_PLACEHOLDER_NAMES.has("Unbekannt")).toBe(true);
    expect(AT_UNISEX_NAMES.size).toBe(AT_UNISEX_NAMES_COUNT);

    expect(decoded.Unbekannt).toBeUndefined();
    expect(decoded.Mädchen).toBeUndefined();
    expect(decoded.Michael).toBeGreaterThan(40_000);
    expect(decoded.René).toBeGreaterThan(8_000); // ODS-enriched original spelling

    const validateAt = createLatinHygieneValidator({ extraPlaceholders: AT_PLACEHOLDER_NAMES });
    for (const name of names) {
      expect(validateAt(name).valid, `AT bundled name failed hygiene: "${name}"`).toBe(true);
    }

    const atDb = createNameDatabase(decoded, { country: "AT" });
    const expectedRene = {
      found: true,
      canonical: "René",
      count: decoded.René,
      source: "local_db",
    };
    expect(atDb.lookup("René")).toEqual(expectedRene);
    expect(atDb.lookup("Rene")).toEqual(expectedRene);
    expect(atDb.lookup("RENÉ")).toEqual(expectedRene);

    const expectedJurgen = {
      found: true,
      canonical: "Jürgen",
      count: decoded.Jürgen,
      source: "local_db",
    };
    expect(atDb.lookup("Jürgen")).toEqual(expectedJurgen);
    expect(atDb.lookup("Jurgen")).toEqual(expectedJurgen);

    // Every active AT constraint matches >= 100 names
    for (const id of getAllActiveConstraintIds("AT")) {
      let matchCount = 0;
      for (const name of names) {
        if (matchesConstraint(name, id, "AT")) {
          matchCount += 1;
        }
      }
      expect(matchCount, `AT constraint "${id}" has too few matches`).toBeGreaterThanOrEqual(100);
    }

    // Verify sharded Name Insights (5 decades: 1984-1989, 1990s, 2000s, 2010s, 2020-2025)
    const insightsBr = readFileSync(resolve(REPO_ROOT, "src/data/at/nameInsightsData.json.br"));
    const allAtInsights = JSON.parse(brotliDecompressSync(insightsBr).toString("utf8")) as Record<
      string,
      number[]
    >;
    expect(allAtInsights.Michael).toHaveLength(9);
    expect(allAtInsights.René).toHaveLength(9);

    __resetNameInsightsForTests();
    const shardIdx = getNameInsightsShardIndex("René", "AT", 16);
    expect(shardIdx).toBe(getNameInsightsShardIndex("Rene", "AT", 16));
    const loaded = await loadNameInsights("Rene", "AT");
    expect(loaded).not.toBeNull();
    expect(loaded?.country).toBe("AT");
    expect(loaded?.decades).toHaveLength(5);

    // Loader round-trip via virtual:names-db-at
    __resetLoadedNamesDbForTests();
    const table = await loadNamesTable("AT");
    expect(table.names.length).toBe(AT_NAMES_DB_COUNT);
    expect(getLoadedNamesTable("AT")).toBe(table);
  });
});
