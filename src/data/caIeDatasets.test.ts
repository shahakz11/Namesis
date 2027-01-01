// @vitest-environment node
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { brotliDecompressSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import {
  aggregateCaRecords,
  canonicalizeCaName,
  parseStatCanCsv,
  parseStatCanCsvBuffer,
} from "../../scripts/build-ca-names.mjs";
import {
  aggregateIeRecords,
  canonicalizeIeName,
  parseCsoPxStatCsv,
} from "../../scripts/build-ie-names.mjs";
import { createLatinHygieneValidator } from "../../scripts/lib/dataset-packager.mjs";
import { getAllActiveConstraintIds, matchesConstraint } from "../engine/constraints";
import { createNameDatabase } from "../engine/database";
import { decodeFrontCodedBinaryNames } from "./binaryNamesCodec";
import {
  CA_NAMES_DB_COUNT,
  CA_NAMES_DB_META,
  CA_PLACEHOLDER_NAMES,
  CA_UNISEX_NAMES,
  CA_UNISEX_NAMES_COUNT,
} from "./ca/namesMeta";
import {
  IE_NAMES_DB_COUNT,
  IE_NAMES_DB_META,
  IE_PLACEHOLDER_NAMES,
  IE_UNISEX_NAMES,
  IE_UNISEX_NAMES_COUNT,
} from "./ie/namesMeta";
import { __resetNameInsightsForTests, loadNameInsights } from "./nameInsights";
import { getNameInsightsShardIndex } from "./nameInsightsShard";
import { loadNamesTable } from "./namesLoader";
import { __resetLoadedNamesDbForTests, getLoadedNamesTable } from "./namesStore";

const REPO_ROOT = resolve(__dirname, "../..");

describe("Canada Statistics Canada dataset adapter & shipped assets (CA)", () => {
  it("parses Statistics Canada CSV/Buffer, filters non-Frequency rows and placeholders, and aggregates 4 decades", () => {
    expect(canonicalizeCaName("CHLOÉ")).toBe("Chloé");
    expect(canonicalizeCaName("JEAN-FRANCOIS")).toBe("Jean-Francois");
    expect(canonicalizeCaName("D'ARCY")).toBe("D'Arcy");
    expect(canonicalizeCaName("Chloe\u0301")).toBe("Chloé"); // NFD -> NFC
    expect(canonicalizeCaName("A.")).toBe("");
    expect(canonicalizeCaName("Olivierxxxxxxxxxxxxx")).toBe("");
    expect(canonicalizeCaName("Iii")).toBe("");
    expect(canonicalizeCaName("A J")).toBe("");
    expect(canonicalizeCaName("Aj")).toBe("Aj");

    const sampleCsv = [
      '"REF_DATE","GEO","DGUID","Sex at birth","First name at birth","Indicator","UOM","UOM_ID","SCALAR_FACTOR","SCALAR_ID","VECTOR","COORDINATE","VALUE","STATUS","SYMBOL","TERMINATED","DECIMALS"',
      '"1995","Canada","2021A000011124","Female","CHLOE","Frequency","Number","223","units","0","v1","1.1","1200","","","","0"',
      '"1995","Canada","2021A000011124","Female","CHLOE","Rank","Number","223","units","0","v2","1.2","12","","","","0"',
      '"2010","Canada","2021A000011124","Female","CHLOÉ","Frequency","Number","223","units","0","v3","1.3","1800","","","","0"',
      '"2022","Canada","2021A000011124","Male","BABY","Frequency","Number","223","units","0","v4","1.4","50","","","","0"',
      '"2022","Canada","2021A000011124","Male","TWIN","Frequency","Number","223","units","0","v5","1.5","6","","","","0"',
      '"2022","Canada","2021A000011124","Male","III","Frequency","Number","223","units","0","v6","1.6","5","","","","0"',
      '"2022","Canada","2021A000011124","Male","OLIVIERXXXXXXXXXXXXX","Frequency","Number","223","units","0","v7","1.7","5","","","","0"',
      '"2022","Canada","2021A000011124","Male","WILLIAM","Frequency","Number","223","units","0","v8","1.8","2100","","","","0"',
    ].join("\n");

    const parsedFromText = parseStatCanCsv(sampleCsv);
    const parsedFromBuffer = parseStatCanCsvBuffer(Buffer.from(sampleCsv, "utf8"));
    expect(parsedFromText).toEqual(parsedFromBuffer);
    expect(parsedFromText).toHaveLength(7); // Rank row skipped

    const agg = aggregateCaRecords(parsedFromText);
    expect(agg.filteredCounts.has("Baby")).toBe(false);
    expect(agg.filteredCounts.has("Twin")).toBe(false);
    expect(agg.filteredCounts.has("Iii")).toBe(false);
    expect(agg.filteredCounts.has("Olivierxxxxxxxxxxxxx")).toBe(false);
    expect(agg.excludedPlaceholders).toContain("Baby");
    expect(agg.excludedPlaceholders).toContain("Twin");
    expect(agg.excludedNonNames).toContain("III");
    expect(agg.excludedNonNames).toContain("OLIVIERXXXXXXXXXXXXX");
    expect(agg.filteredCounts.get("Chloé")).toBe(3000);
    expect(agg.filteredCounts.has("Chloe")).toBe(false);
    expect(agg.insights.Chloé).toEqual([0, 3000, 2010, 1800, 1200, 0, 1800, 0]);
    expect(agg.insights.William).toEqual([2100, 0, 2022, 2100, 0, 0, 0, 2100]);
  });

  it("ships valid Canada binary DB, Statistics Canada Open Licence metadata, diacritic-insensitive lookup, and 4-decade insights", async () => {
    const caBin = new Uint8Array(readFileSync(resolve(REPO_ROOT, "src/data/ca/namesDbData.bin")));
    const decoded = decodeFrontCodedBinaryNames(caBin);
    const names = Object.keys(decoded);

    expect(names.length).toBe(CA_NAMES_DB_COUNT);
    expect(names.length).toBeGreaterThan(15_000);
    expect(CA_NAMES_DB_META.license).toContain("Statistics Canada Open Licence");
    expect(CA_NAMES_DB_META.source).toContain("Statistics Canada");
    expect(CA_PLACEHOLDER_NAMES.has("Baby")).toBe(true);
    expect(CA_UNISEX_NAMES.size).toBe(CA_UNISEX_NAMES_COUNT);
    expect(CA_UNISEX_NAMES.size).toBeGreaterThan(100);

    // Placeholders & hygiene-rejected tokens excluded
    expect(decoded.Baby).toBeUndefined();
    expect(decoded.Unnamed).toBeUndefined();
    expect(decoded.Twin).toBeUndefined();
    expect(decoded.Iii).toBeUndefined();
    expect(decoded.Olivierxxxxxxxxxxxxx).toBeUndefined();
    expect(decoded.William).toBeGreaterThan(50_000);

    const validateCa = createLatinHygieneValidator({ extraPlaceholders: CA_PLACEHOLDER_NAMES });
    for (const name of names) {
      expect(validateCa(name).valid, `CA bundled name failed hygiene: "${name}"`).toBe(true);
    }

    // Deterministic diacritic-insensitive lookup for French-Canadian names ("Chloé" / "Chloe")
    const caDb = createNameDatabase(decoded, { country: "CA" });
    const expectedChloe = {
      found: true,
      canonical: "Chloe",
      count: decoded.Chloe,
      source: "local_db",
    };
    expect(caDb.lookup("Chloe")).toEqual(expectedChloe);
    expect(caDb.lookup("Chloé")).toEqual(expectedChloe);
    expect(caDb.lookup("CHLOÉ")).toEqual(expectedChloe);
    expect(caDb.lookup("Chloe\u0301")).toEqual(expectedChloe);

    const expectedEmile = {
      found: true,
      canonical: "Emile",
      count: decoded.Emile,
      source: "local_db",
    };
    expect(caDb.lookup("Émile")).toEqual(expectedEmile);
    expect(caDb.lookup("Emile")).toEqual(expectedEmile);

    // Verify sharded Name Insights lookup (4 decades: 1991-1999, 2000s, 2010s, 2020-2025)
    const insightsBr = readFileSync(resolve(REPO_ROOT, "src/data/ca/nameInsightsData.json.br"));
    const allCaInsights = JSON.parse(brotliDecompressSync(insightsBr).toString("utf8")) as Record<
      string,
      number[]
    >;
    expect(allCaInsights.Chloe).toBeDefined();
    expect(allCaInsights.Chloe).toHaveLength(8); // 4 header fields + 4 decades
    expect(Object.keys(allCaInsights).length).toBe(CA_NAMES_DB_COUNT);
    expect(allCaInsights.Twin).toBeUndefined();
    expect(allCaInsights.Iii).toBeUndefined();
    expect(allCaInsights.Olivierxxxxxxxxxxxxx).toBeUndefined();

    const chloeShardIndex = getNameInsightsShardIndex("Chloé", "CA");
    expect(chloeShardIndex).toBe(getNameInsightsShardIndex("Chloe", "CA"));

    __resetNameInsightsForTests(async (shardIndex, _url, country) => {
      if (country === "CA" && shardIndex === chloeShardIndex) {
        return { Chloe: allCaInsights.Chloe! };
      }
      return {} as Record<string, readonly number[]>;
    });

    try {
      const insight = await loadNameInsights("Chloé", "CA");
      expect(insight).not.toBeNull();
      expect(insight?.name).toBe("Chloe");
      expect(insight?.total).toBe(
        (allCaInsights.Chloe?.[0] ?? 0) + (allCaInsights.Chloe?.[1] ?? 0),
      );
      expect(insight?.decades).toHaveLength(4);
    } finally {
      __resetNameInsightsForTests();
    }
  });

  it("ensures every active CA constraint matches >= 100 names in the shipped CA dataset", () => {
    const caBin = new Uint8Array(readFileSync(resolve(REPO_ROOT, "src/data/ca/namesDbData.bin")));
    const names = Object.keys(decodeFrontCodedBinaryNames(caBin));
    const activeIds = getAllActiveConstraintIds("CA");
    expect(activeIds).toHaveLength(17);

    for (const id of activeIds) {
      const matchCount = names.filter((name) => matchesConstraint(name, id, "CA")).length;
      expect(
        matchCount,
        `CA constraint "${id}" matched only ${matchCount} names`,
      ).toBeGreaterThanOrEqual(100);
    }
  });
});

describe("Ireland CSO PxStat dataset adapter, fada lookup & constraint audit (IE)", () => {
  it("parses CSO PxStat VSA50/VSA60 CSVs, skips C02 rank rows, filters non-names, and aggregates 7 decades", () => {
    expect(canonicalizeIeName("Seán")).toBe("Seán");
    expect(canonicalizeIeName("Siobha\u0301n")).toBe("Siobhán"); // NFD -> NFC
    expect(canonicalizeIeName("Ann marie")).toBe("Ann Marie");
    expect(canonicalizeIeName("A.J.")).toBe("");
    expect(canonicalizeIeName("A J")).toBe("");
    expect(canonicalizeIeName("C J")).toBe("");
    expect(canonicalizeIeName("Aj")).toBe("Aj");
    expect(canonicalizeIeName("Cj")).toBe("Cj");
    expect(canonicalizeIeName("Li")).toBe("Li");
    expect(canonicalizeIeName("Bo")).toBe("Bo");

    const boysCsv = [
      '"STATISTIC","Statistic Label","TLIST(A1)","Year","C02512V04117","Boys Names","UNIT","VALUE"',
      '"VSA50C01","Boys Names in Ireland with 3 or More Occurrences","1968","1968","0001","Seán","Number","400"',
      '"VSA50C02","Boys Names in Ireland with 3 or More Occurrences Rank","1968","1968","0001","Seán","Number","10"',
      '"VSA50C01","Boys Names in Ireland with 3 or More Occurrences","2005","2005","0002","Sean","Number","250"',
      '"VSA50C01","Boys Names in Ireland with 3 or More Occurrences","2022","2022","0003","A.J.","Number","5"',
      '"VSA50C01","Boys Names in Ireland with 3 or More Occurrences","2022","2022","0004","A J","Number","6"',
    ].join("\n");

    const girlsCsv = [
      '"STATISTIC","Statistic Label","TLIST(A1)","Year","C02514V04120","Girls Names","UNIT","VALUE"',
      '"VSA60C01","Girls Names in Ireland with 3 or More Occurrences","1975","1975","0001","Siobhán","Number","310"',
      '"VSA60C01","Girls Names in Ireland with 3 or More Occurrences","1975","1975","0002","Baby","Number","12"',
    ].join("\n");

    const records = [...parseCsoPxStatCsv(boysCsv, "M"), ...parseCsoPxStatCsv(girlsCsv, "F")];
    expect(records).toHaveLength(6); // C02 rank row skipped

    const agg = aggregateIeRecords(records);
    expect(agg.excludedPlaceholders).toContain("Baby");
    expect(agg.excludedNonNames).toContain("A.J.");
    expect(agg.excludedNonNames).toContain("A J");
    expect(agg.filteredCounts.has("A J")).toBe(false);
    expect(agg.filteredCounts.get("Seán")).toBe(650);
    expect(agg.filteredCounts.has("Sean")).toBe(false);
    expect(agg.insights.Seán).toEqual([650, 0, 1968, 400, 400, 0, 0, 0, 250, 0, 0]);
    expect(agg.insights.Siobhán).toEqual([0, 310, 1975, 310, 0, 310, 0, 0, 0, 0, 0]);
  });

  it("ships valid Ireland binary DB, CC-BY 4.0 metadata, fada-insensitive lookup, and 7-decade insights", async () => {
    const ieBin = new Uint8Array(readFileSync(resolve(REPO_ROOT, "src/data/ie/namesDbData.bin")));
    const decoded = decodeFrontCodedBinaryNames(ieBin);
    const names = Object.keys(decoded);

    expect(names.length).toBe(IE_NAMES_DB_COUNT);
    expect(names.length).toBeGreaterThan(5_000);
    expect(IE_NAMES_DB_META.license).toContain("CC-BY 4.0");
    expect(IE_NAMES_DB_META.source).toContain("CSO");
    expect(IE_PLACEHOLDER_NAMES.has("Baby")).toBe(true);
    expect(IE_UNISEX_NAMES.size).toBe(IE_UNISEX_NAMES_COUNT);

    // Placeholders, punctuated initials, and spaced single-letter pairs excluded
    expect(decoded.Baby).toBeUndefined();
    expect(decoded["A.J."]).toBeUndefined();
    expect(decoded["A J"]).toBeUndefined();
    expect(decoded["C J"]).toBeUndefined();
    expect(decoded["J J"]).toBeUndefined();
    expect(decoded["T J"]).toBeUndefined();
    expect(decoded.Aj).toBeGreaterThan(0);
    expect(decoded.John).toBeGreaterThan(50_000);

    const validateIe = createLatinHygieneValidator({ extraPlaceholders: IE_PLACEHOLDER_NAMES });
    for (const name of names) {
      expect(validateIe(name).valid, `IE bundled name failed hygiene: "${name}"`).toBe(true);
    }

    // Deterministic diacritic-insensitive lookup for Irish fada names (both directions)
    const ieDb = createNameDatabase(decoded, { country: "IE" });

    const expectedSean = {
      found: true,
      canonical: "Sean",
      count: decoded.Sean,
      source: "local_db",
    };
    expect(ieDb.lookup("Seán")).toEqual(expectedSean);
    expect(ieDb.lookup("Sean")).toEqual(expectedSean);
    expect(ieDb.lookup("SEÁN")).toEqual(expectedSean);
    expect(ieDb.lookup("Sea\u0301n")).toEqual(expectedSean);

    const expectedSiobhan = {
      found: true,
      canonical: "Siobhan",
      count: decoded.Siobhan,
      source: "local_db",
    };
    expect(ieDb.lookup("Siobhán")).toEqual(expectedSiobhan);
    expect(ieDb.lookup("Siobhan")).toEqual(expectedSiobhan);

    // Canonical fada entry resolved from plain ASCII input
    const expectedCroiadh = {
      found: true,
      canonical: "Croíadh",
      count: decoded.Croíadh,
      source: "local_db",
    };
    expect(ieDb.lookup("Croíadh")).toEqual(expectedCroiadh);
    expect(ieDb.lookup("Croiadh")).toEqual(expectedCroiadh);

    // Verify sharded Name Insights lookup (7 decades: 1964-1969, 1970s..2020-2025)
    const insightsBr = readFileSync(resolve(REPO_ROOT, "src/data/ie/nameInsightsData.json.br"));
    const allIeInsights = JSON.parse(brotliDecompressSync(insightsBr).toString("utf8")) as Record<
      string,
      number[]
    >;
    expect(allIeInsights.Sean).toBeDefined();
    expect(allIeInsights.Sean).toHaveLength(11); // 4 header fields + 7 decades
    expect(Object.keys(allIeInsights).length).toBe(IE_NAMES_DB_COUNT);
    expect(allIeInsights["A J"]).toBeUndefined();
    expect(allIeInsights["C J"]).toBeUndefined();

    const seanShardIndex = getNameInsightsShardIndex("Seán", "IE");
    expect(seanShardIndex).toBe(getNameInsightsShardIndex("Sean", "IE"));

    __resetNameInsightsForTests(async (shardIndex, _url, country) => {
      if (country === "IE" && shardIndex === seanShardIndex) {
        return { Sean: allIeInsights.Sean! };
      }
      return {} as Record<string, readonly number[]>;
    });

    try {
      const insight = await loadNameInsights("Seán", "IE");
      expect(insight).not.toBeNull();
      expect(insight?.name).toBe("Sean");
      expect(insight?.total).toBe((allIeInsights.Sean?.[0] ?? 0) + (allIeInsights.Sean?.[1] ?? 0));
      expect(insight?.decades).toHaveLength(7);
    } finally {
      __resetNameInsightsForTests();
    }
  });

  it("excludes thin unisex constraint in IE and ensures every active IE constraint matches >= 100 names", () => {
    const ieBin = new Uint8Array(readFileSync(resolve(REPO_ROOT, "src/data/ie/namesDbData.bin")));
    const names = Object.keys(decodeFrontCodedBinaryNames(ieBin));
    const activeIds = getAllActiveConstraintIds("IE");
    expect(activeIds).toHaveLength(16);
    expect(activeIds).not.toContain("unisex");

    for (const id of activeIds) {
      const matchCount = names.filter((name) => matchesConstraint(name, id, "IE")).length;
      expect(
        matchCount,
        `IE constraint "${id}" matched only ${matchCount} names`,
      ).toBeGreaterThanOrEqual(100);
    }
  });
});

describe("lazy loader isolation for CA and IE", () => {
  it("loads CA and IE tables lazily without cross-populating other countries", async () => {
    __resetLoadedNamesDbForTests();
    expect(getLoadedNamesTable("CA")).toBeNull();
    expect(getLoadedNamesTable("IE")).toBeNull();

    const caTable = await loadNamesTable("CA");
    expect(caTable.names.length).toBe(CA_NAMES_DB_COUNT);
    expect(getLoadedNamesTable("CA")).toBe(caTable);
    expect(getLoadedNamesTable("IE")).toBeNull();

    const ieTable = await loadNamesTable("IE");
    expect(ieTable.names.length).toBe(IE_NAMES_DB_COUNT);
    expect(getLoadedNamesTable("IE")).toBe(ieTable);

    __resetLoadedNamesDbForTests();
  });
});
