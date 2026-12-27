import { afterEach, describe, expect, it } from "vitest";
import { NAMES_DB } from "@/data/namesDb";
import {
  __resetLoadedNamesDbForTests,
  getLoadedNamesDb,
  loadNamesDb,
  registerLoadedNamesDb,
} from "@/data/namesMeta";
import { decodeFrontCodedNames, encodeFrontCodedNames } from "@/data/usa/frontCode";
import rawUsaNamesPayload from "@/data/usa/namesDbData.json";
import {
  SSA_PLACEHOLDER_NAMES,
  USA_NAMES_DB_COUNT,
  USA_NAMES_DB_META,
  USA_UNISEX_NAMES,
  USA_UNISEX_NAMES_COUNT,
} from "@/data/usa/namesMeta";
import {
  aggregateSsaRecords,
  encodeFrontCoded,
  SSA_PLACEHOLDER_LIST,
} from "../../../scripts/build-usa-names.mjs";

describe("USA SSA front-coded dataset & codec", () => {
  afterEach(() => {
    __resetLoadedNamesDbForTests("US");
    registerLoadedNamesDb("IL", NAMES_DB);
  });

  it("round-trips synthetic name maps with exact fidelity and alphabetical sorting", () => {
    const sample: Record<string, number> = {
      Zoe: 145000,
      Aaron: 610000,
      Aaliyah: 112000,
      Aaban: 120,
      Aabid: 16,
      Mary: 4140000,
    };

    const encoded = encodeFrontCodedNames(sample);
    expect(encoded.n.split("\n")).toEqual(["0Aaban", "3id", "2liyah", "2ron", "0Mary", "0Zoe"]);
    expect(encoded.c).toEqual([120, 16, 112000, 610000, 4140000, 145000]);

    const decoded = decodeFrontCodedNames(encoded);
    expect(Object.isFrozen(decoded)).toBe(true);
    expect(decoded).toEqual(sample);
  });

  it("rejects malformed front-coded payloads", () => {
    expect(() => decodeFrontCodedNames({ n: "", c: [10] })).toThrow(/mismatch/i);
    expect(() => decodeFrontCodedNames({ n: "0Mary", c: [] })).toThrow(/Missing or invalid count/i);
    expect(() => decodeFrontCodedNames({ n: "5Mary", c: [10] })).toThrow(/invalid prefix length/i);
    expect(() => decodeFrontCodedNames({ n: "Mary", c: [10] })).toThrow(/invalid prefix length/i);
    expect(() => decodeFrontCodedNames({ n: "0Mary", c: [0] })).toThrow(
      /Missing or invalid count/i,
    );
  });

  it("decodes the full bundled 105,957-name SSA 1880-2025 dataset cleanly with placeholders excluded and rare names preserved", () => {
    const decoded = decodeFrontCodedNames(rawUsaNamesPayload);
    expect(Object.isFrozen(decoded)).toBe(true);

    const keys = Object.keys(decoded);
    expect(keys.length).toBe(USA_NAMES_DB_COUNT);
    expect(keys.length).toBe(105957);
    expect(USA_NAMES_DB_META.count).toBe(USA_NAMES_DB_COUNT);
    expect(USA_NAMES_DB_META.yearRange).toBe("1880-2025");
    expect(USA_NAMES_DB_META.source).toContain("Social Security Administration");
    expect(USA_NAMES_DB_META.license).toContain("17 U.S.C. 105");

    // All 9 SSA placeholder tokens must be excluded
    expect(SSA_PLACEHOLDER_NAMES.size).toBe(9);
    for (const placeholder of SSA_PLACEHOLDER_NAMES) {
      expect(decoded[placeholder]).toBeUndefined();
    }

    // Rare names (count < 10) must NOT be pruned
    let minCount = Infinity;
    let maxCount = 0;
    let rareCountBelowTen = 0;
    for (const name of keys) {
      const count = decoded[name]!;
      expect(Number.isInteger(count) && count >= 5).toBe(true);
      if (count < minCount) minCount = count;
      if (count > maxCount) maxCount = count;
      if (count < 10) rareCountBelowTen += 1;
    }

    expect(minCount).toBe(USA_NAMES_DB_META.minCount);
    expect(maxCount).toBe(USA_NAMES_DB_META.maxCount);
    expect(minCount).toBe(5);
    expect(rareCountBelowTen).toBeGreaterThan(10000);

    // Well-known US names have realistic cumulative 1880-2025 SSA counts
    expect(decoded.James).toBeGreaterThan(5_000_000);
    expect(decoded.Mary).toBeGreaterThan(4_000_000);
    expect(decoded.Olivia).toBeGreaterThan(500_000);
    expect(decoded.Liam).toBeGreaterThan(300_000);

    // Re-encoding the decoded dataset must reproduce the bundled payload byte-for-byte
    const reEncoded = encodeFrontCodedNames(decoded);
    expect(reEncoded.n).toBe(rawUsaNamesPayload.n);
    expect(reEncoded.c).toEqual(rawUsaNamesPayload.c);
  });

  it("contains only valid USA dataset entries in USA_UNISEX_NAMES", () => {
    const decoded = decodeFrontCodedNames(rawUsaNamesPayload);
    expect(USA_UNISEX_NAMES.size).toBe(USA_UNISEX_NAMES_COUNT);
    expect(USA_NAMES_DB_META.unisexCount).toBe(USA_UNISEX_NAMES_COUNT);
    expect(USA_UNISEX_NAMES.size).toBeGreaterThanOrEqual(100);

    for (const name of USA_UNISEX_NAMES) {
      expect(decoded[name]).toBeGreaterThan(0);
    }
    expect(USA_UNISEX_NAMES.has("Jordan")).toBe(true);
    expect(USA_UNISEX_NAMES.has("Taylor")).toBe(true);
  });

  it("aggregates male/female SSA rows, excludes all 9 placeholders, and produces deterministic front-coded output", () => {
    const yobEntries = [
      {
        year: 1880,
        fileName: "yob1880.txt",
        content: [
          "Mary,F,7065",
          "Mary,M,27",
          "Jordan,M,25",
          "Jordan,F,5",
          "Unknown,M,100",
          "Baby,F,50",
          "Infant,M,10",
          "Unnamed,F,7",
          "Notnamed,M,5",
          "Babyboy,M,12",
          "Babygirl,F,13",
          "Male,M,20",
          "Female,F,21",
          "Aaban,M,5",
        ].join("\n"),
      },
      {
        year: 2025,
        fileName: "yob2025.txt",
        content: ["Mary,F,2000", "Jordan,F,6000", "Jordan,M,6000", "Aabid,M,6"].join("\n"),
      },
    ];

    const result = aggregateSsaRecords(yobEntries);
    expect(result.excludedPlaceholders).toEqual([...SSA_PLACEHOLDER_LIST]);
    expect(result.stats.rawNameCount).toBe(13);
    expect(result.stats.count).toBe(4);
    expect(result.filteredCounts.get("Mary")).toBe(9092);
    expect(result.filteredCounts.get("Jordan")).toBe(12030);
    expect(result.filteredCounts.get("Aaban")).toBe(5);
    expect(result.filteredCounts.get("Aabid")).toBe(6);
    expect(result.unisexNames).toEqual(["Jordan"]);

    const encoded = encodeFrontCoded(result.sortedNames, result.filteredCounts);
    const decoded = decodeFrontCodedNames(encoded);
    expect(decoded).toEqual({
      Aaban: 5,
      Aabid: 6,
      Jordan: 12030,
      Mary: 9092,
    });
  });

  it("loads and caches IL and US datasets independently via country-keyed loadNamesDb()", async () => {
    __resetLoadedNamesDbForTests();
    expect(getLoadedNamesDb("IL")).toBeNull();
    expect(getLoadedNamesDb("US")).toBeNull();

    const ilDb = await loadNamesDb("IL");
    expect(getLoadedNamesDb("IL")).toBe(ilDb);
    expect(getLoadedNamesDb()).toBe(ilDb);
    expect(getLoadedNamesDb("US")).toBeNull();
    expect(ilDb["דוד"]).toBeGreaterThan(80000);

    const [usDb1, usDb2] = await Promise.all([loadNamesDb("US"), loadNamesDb("US")]);
    expect(usDb1).toBe(usDb2);
    expect(getLoadedNamesDb("US")).toBe(usDb1);
    expect(Object.isFrozen(usDb1)).toBe(true);
    expect(Object.keys(usDb1).length).toBe(USA_NAMES_DB_COUNT);
    expect(usDb1.Mary).toBeGreaterThan(4_000_000);
  });
});
