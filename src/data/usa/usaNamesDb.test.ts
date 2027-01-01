import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { brotliDecompressSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { getCountryMeta, US_NAMES_DB_COUNT } from "@/data/countryMeta";
import {
  BINARY_NAMES_HEADER_BYTES,
  BINARY_NAMES_MAGIC,
  BINARY_NAMES_VERSION,
  decodeFrontCodedBinaryNames,
  decodeFrontCodedBinaryTable,
  decodeFrontCodedNames,
  decodeFrontCodedNamesTable,
  encodeFrontCodedBinary,
} from "@/data/frontCode";
import { NAMES_DB } from "@/data/namesDb";
import {
  __resetLoadedNamesDbForTests,
  getLoadedNameCount,
  getLoadedNamesDb,
  getLoadedNamesTable,
  loadNamesDb,
  loadNamesTable,
  registerLoadedNamesDb,
} from "@/data/namesMeta";
import {
  SSA_PLACEHOLDER_NAMES,
  USA_NAMES_DB_COUNT,
  USA_NAMES_DB_META,
  USA_UNISEX_NAMES,
  USA_UNISEX_NAMES_COUNT,
} from "@/data/usa/namesMeta";
import { US_CALIBRATION } from "@/engine/calibration";
import { getRarityTier } from "@/engine/scoring";
import {
  aggregateSsaRecords,
  buildUsaNameInsights,
  canonicalizeSsaName,
  encodeFrontCoded,
  encodeFrontCodedBinary as encodeFrontCodedBinaryScript,
  SSA_PLACEHOLDER_LIST,
  verifyFrontCodedBinary,
} from "../../../scripts/build-usa-names.mjs";
import { createLatinHygieneValidator } from "../../../scripts/lib/dataset-packager.mjs";

const bundledUsaBin = new Uint8Array(readFileSync(resolve(import.meta.dirname, "namesDbData.bin")));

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

    const sortedSampleNames = Object.keys(sample).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const sampleCounts = new Map<string, number>(
      sortedSampleNames.map((name) => [name, sample[name]!]),
    );
    const encoded = encodeFrontCoded(sortedSampleNames, sampleCounts);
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

  it("decodes the full bundled 105,937-name SSA 1880-2025 dataset cleanly with placeholders excluded and rare names preserved", () => {
    const decoded = decodeFrontCodedBinaryNames(bundledUsaBin);
    expect(Object.isFrozen(decoded)).toBe(true);

    const keys = Object.keys(decoded);
    expect(keys.length).toBe(USA_NAMES_DB_COUNT);
    expect(keys.length).toBe(105937);
    expect(US_NAMES_DB_COUNT).toBe(USA_NAMES_DB_COUNT);
    expect(USA_NAMES_DB_META.count).toBe(USA_NAMES_DB_COUNT);
    expect(USA_NAMES_DB_META.yearRange).toBe("1880-2025");
    expect(USA_NAMES_DB_META.source).toContain("Social Security Administration");
    expect(USA_NAMES_DB_META.license).toContain("17 U.S.C. 105");

    // All SSA + shared clerical placeholder tokens and hygiene-rejected entries must be excluded
    expect(SSA_PLACEHOLDER_NAMES.size).toBe(35);
    expect(Array.from(SSA_PLACEHOLDER_NAMES)).toEqual([...SSA_PLACEHOLDER_LIST]);
    for (const placeholder of SSA_PLACEHOLDER_NAMES) {
      expect(decoded[placeholder]).toBeUndefined();
    }
    expect(decoded.Other).toBeUndefined();
    expect(decoded.Bebe).toBeUndefined();
    expect(decoded.Ii).toBeUndefined();

    const validateUs = createLatinHygieneValidator({ extraPlaceholders: SSA_PLACEHOLDER_NAMES });
    for (const name of keys) {
      expect(validateUs(name).valid, `US bundled name failed hygiene: "${name}"`).toBe(true);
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

    // Re-encoding the decoded dataset must reproduce the bundled binary payload byte-for-byte
    const sortedDecodedNames = [...keys].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const decodedCounts = new Map<string, number>(
      sortedDecodedNames.map((name) => [name, decoded[name]!]),
    );
    const reEncodedPayload = encodeFrontCoded(sortedDecodedNames, decodedCounts);
    const reEncodedBin = encodeFrontCodedBinary(reEncodedPayload);
    expect(reEncodedBin.byteLength).toBe(bundledUsaBin.byteLength);
    expect(Buffer.from(reEncodedBin).equals(Buffer.from(bundledUsaBin))).toBe(true);
  });

  it("contains only valid USA dataset entries in USA_UNISEX_NAMES", () => {
    const decoded = decodeFrontCodedBinaryNames(bundledUsaBin);
    expect(USA_UNISEX_NAMES.size).toBe(USA_UNISEX_NAMES_COUNT);
    expect(USA_NAMES_DB_META.unisexCount).toBe(USA_UNISEX_NAMES_COUNT);
    expect(USA_UNISEX_NAMES.size).toBeGreaterThanOrEqual(100);

    for (const name of USA_UNISEX_NAMES) {
      expect(decoded[name]).toBeGreaterThan(0);
    }
    expect(USA_UNISEX_NAMES.has("Jordan")).toBe(true);
    expect(USA_UNISEX_NAMES.has("Taylor")).toBe(true);
  });

  it("excludes all SSA placeholder tokens and hygiene-rejected entries from bundled US insights and syncs US How-to-Play examples with exact SSA counts and rarity tiers", () => {
    const decoded = decodeFrontCodedBinaryNames(bundledUsaBin);
    const insightsBrPath = resolve(import.meta.dirname, "nameInsightsData.json.br");
    const insights = JSON.parse(
      brotliDecompressSync(readFileSync(insightsBrPath)).toString("utf8"),
    ) as Record<string, readonly number[]>;

    expect(Object.keys(insights).length).toBe(USA_NAMES_DB_COUNT);
    for (const placeholder of SSA_PLACEHOLDER_NAMES) {
      expect(decoded[placeholder]).toBeUndefined();
      expect(insights[placeholder]).toBeUndefined();
    }
    expect(insights.Other).toBeUndefined();
    expect(insights.Bebe).toBeUndefined();
    expect(insights.Ii).toBeUndefined();

    const usMeta = getCountryMeta("US", "en");
    expect(usMeta.defaultNameCount).toBe(USA_NAMES_DB_COUNT);
    expect(usMeta.howToPlay.examples).toHaveLength(3);

    const [commonEx, rareEx, ultraRareEx] = usMeta.howToPlay.examples;
    for (const ex of usMeta.howToPlay.examples) {
      expect(decoded[ex.name]).toBe(ex.fallbackCount);
    }

    expect(getRarityTier(commonEx!.fallbackCount, "US")).toBe("mainstream");
    expect(getRarityTier(rareEx!.fallbackCount, "US")).toBe("rare");
    expect(ultraRareEx!.fallbackCount).toBeLessThanOrEqual(US_CALIBRATION.ultraRareThreshold);
    expect(getRarityTier(ultraRareEx!.fallbackCount, "US")).toBe("legendary");
  });

  it("aggregates male/female SSA rows, excludes all placeholders and corrupted tokens consistently in DB & insights, and produces deterministic front-coded output", () => {
    expect(canonicalizeSsaName("MARY")).toBe("Mary");
    expect(canonicalizeSsaName("Ii")).toBe("");
    expect(canonicalizeSsaName("Olivierxxxxxxxxxxxxx")).toBe("");
    expect(canonicalizeSsaName("Aaron")).toBe("Aaron");

    const placeholderRows = SSA_PLACEHOLDER_LIST.map(
      (placeholder, idx) => `${placeholder},${idx % 2 === 0 ? "M" : "F"},${10 + idx}`,
    );
    const yobEntries = [
      {
        year: 1880,
        fileName: "yob1880.txt",
        content: [
          "Mary,F,7065",
          "Mary,M,27",
          "Jordan,M,25",
          "Jordan,F,5",
          "Ii,M,5",
          "Olivierxxxxxxxxxxxxx,M,5",
          ...placeholderRows,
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
    expect(result.stats.rawNameCount).toBe(SSA_PLACEHOLDER_LIST.length + 4);
    expect(result.stats.count).toBe(4);
    expect(result.filteredCounts.has("Other")).toBe(false);
    expect(result.filteredCounts.has("Bebe")).toBe(false);
    expect(result.filteredCounts.has("Ii")).toBe(false);
    expect(result.filteredCounts.has("Olivierxxxxxxxxxxxxx")).toBe(false);
    expect(result.filteredCounts.get("Mary")).toBe(9092);
    expect(result.filteredCounts.get("Jordan")).toBe(12030);
    expect(result.filteredCounts.get("Aaban")).toBe(5);
    expect(result.filteredCounts.get("Aabid")).toBe(6);
    expect(result.unisexNames).toEqual(["Jordan"]);

    const insights = buildUsaNameInsights(yobEntries);
    expect(Object.keys(insights)).toEqual(result.sortedNames);
    expect(insights.Other).toBeUndefined();
    expect(insights.Bebe).toBeUndefined();
    expect(insights.Ii).toBeUndefined();
    expect(insights.Olivierxxxxxxxxxxxxx).toBeUndefined();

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

  it("decodes front-coded payloads into frozen sorted parallel arrays with strict lexicographical validation", () => {
    const empty = decodeFrontCodedNamesTable({ n: "", c: [] });
    expect(Object.isFrozen(empty.names)).toBe(true);
    expect(empty.names).toEqual([]);
    expect(empty.counts).toBeInstanceOf(Uint32Array);
    expect(empty.counts.length).toBe(0);

    expect(() => decodeFrontCodedNamesTable({ n: "", c: [10] })).toThrow(/mismatch/i);
    expect(() => decodeFrontCodedNamesTable({ n: "0Mary", c: [] })).toThrow(
      /Missing or invalid count/i,
    );
    expect(() => decodeFrontCodedNamesTable({ n: "5Mary", c: [10] })).toThrow(
      /invalid prefix length/i,
    );
    expect(() => decodeFrontCodedNamesTable({ n: "0Mary", c: [0] })).toThrow(
      /Missing or invalid count/i,
    );
    expect(() => decodeFrontCodedNamesTable({ n: "0Mary", c: [0x1_0000_0000] })).toThrow(
      /Missing or invalid count/i,
    );
    // Duplicate and out-of-order pairs must be rejected during the single linear scan
    expect(() => decodeFrontCodedNamesTable({ n: "0Mary\n4", c: [10, 20] })).toThrow(
      /lexicographical order/i,
    );
    expect(() => decodeFrontCodedNamesTable({ n: "0Zoe\n0Aaron", c: [10, 20] })).toThrow(
      /lexicographical order/i,
    );

    const table = decodeFrontCodedBinaryTable(bundledUsaBin);
    const record = decodeFrontCodedBinaryNames(bundledUsaBin);
    const recordKeys = Object.keys(record);

    expect(Object.isFrozen(table)).toBe(true);
    expect(Object.isFrozen(table.names)).toBe(true);
    expect(table.counts).toBeInstanceOf(Uint32Array);
    expect(table.names.length).toBe(USA_NAMES_DB_COUNT);
    expect(table.counts.length).toBe(USA_NAMES_DB_COUNT);
    expect(table.names.length).toBe(recordKeys.length);

    for (let i = 0; i < table.names.length; i += 1) {
      expect(table.names[i]).toBe(recordKeys[i]);
      expect(table.counts[i]).toBe(record[recordKeys[i]!]);
    }
  });

  it("loads and caches US sorted parallel-array table via loadNamesTable without materializing a dictionary", async () => {
    __resetLoadedNamesDbForTests("US");
    expect(getLoadedNamesDb("US")).toBeNull();
    expect(getLoadedNamesTable("US")).toBeNull();
    expect(getLoadedNameCount("US", "James")).toBeUndefined();

    const [t1, t2] = await Promise.all([loadNamesTable("US"), loadNamesTable("US")]);
    expect(t1).toBe(t2);
    expect(getLoadedNamesTable("US")).toBe(t1);
    expect(getLoadedNamesDb("US")).toBeNull();

    expect(getLoadedNameCount("US", "James")).toBeGreaterThan(5_000_000);
    expect(getLoadedNameCount("US", "Notarealname")).toBeUndefined();

    // Explicit record registration takes precedence over cached table
    registerLoadedNamesDb("US", { James: 42 });
    expect(getLoadedNameCount("US", "James")).toBe(42);
    expect(getLoadedNamesTable("US")).toBeNull();
  });

  it("round-trips synthetic and empty datasets through the compact binary codec", () => {
    const emptyBytes = encodeFrontCodedBinary({ n: "", c: [] });
    expect(emptyBytes.byteLength).toBe(BINARY_NAMES_HEADER_BYTES + 1);
    expect(Array.from(emptyBytes.subarray(0, 4))).toEqual([...BINARY_NAMES_MAGIC]);
    expect(emptyBytes[4]).toBe(BINARY_NAMES_VERSION);

    const emptyTable = decodeFrontCodedBinaryTable(emptyBytes);
    expect(Object.isFrozen(emptyTable)).toBe(true);
    expect(Object.isFrozen(emptyTable.names)).toBe(true);
    expect(emptyTable.names).toEqual([]);
    expect(emptyTable.counts).toBeInstanceOf(Uint32Array);
    expect(emptyTable.counts.length).toBe(0);
    expect(decodeFrontCodedBinaryNames(emptyBytes)).toEqual({});

    const sample: Record<string, number> = {
      Aaban: 1,
      Aabid: 127,
      Aaliyah: 128,
      Aaron: 16384,
      Mary: 4_140_000,
      Zoe: 0xffffffff,
    };
    const sortedNames = Object.keys(sample).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const countsMap = new Map<string, number>(sortedNames.map((name) => [name, sample[name]!]));
    const payload = encodeFrontCoded(sortedNames, countsMap);
    const bin = encodeFrontCodedBinary(payload);
    const scriptBin = encodeFrontCodedBinaryScript(payload);

    expect(Buffer.from(bin).equals(Buffer.from(scriptBin))).toBe(true);
    expect(() => verifyFrontCodedBinary(bin, sortedNames, countsMap)).not.toThrow();

    const table = decodeFrontCodedBinaryTable(bin);
    expect(Object.isFrozen(table)).toBe(true);
    expect(Object.isFrozen(table.names)).toBe(true);
    expect(table.names).toEqual(sortedNames);
    expect(Array.from(table.counts)).toEqual(sortedNames.map((name) => sample[name]));

    const record = decodeFrontCodedBinaryNames(bin);
    expect(Object.isFrozen(record)).toBe(true);
    expect(record).toEqual(sample);
  });

  it("rejects malformed, out-of-order, truncated, and overflowing binary payloads", () => {
    const valid = encodeFrontCodedBinary({ n: "0Aaron\n0Mary", c: [10, 20] });

    // Truncated header
    expect(() => decodeFrontCodedBinaryTable(new Uint8Array(4))).toThrow(/at least/i);

    // Bad magic
    const badMagic = valid.slice();
    badMagic[0] = 0x00;
    expect(() => decodeFrontCodedBinaryTable(badMagic)).toThrow(/magic/i);

    // Unsupported version
    const badVersion = valid.slice();
    badVersion[4] = 99;
    expect(() => decodeFrontCodedBinaryTable(badVersion)).toThrow(/version/i);

    // Missing 0x00 separator
    const noSeparator = valid.slice();
    const sepIdx = noSeparator.indexOf(0x00, BINARY_NAMES_HEADER_BYTES);
    noSeparator[sepIdx] = 0x20;
    expect(() => decodeFrontCodedBinaryTable(noSeparator)).toThrow(/separator/i);

    // Invalid UTF-8 in names section
    const badUtf8 = valid.slice();
    badUtf8[BINARY_NAMES_HEADER_BYTES + 1] = 0xff;
    expect(() => decodeFrontCodedBinaryTable(badUtf8)).toThrow(/UTF-8/i);

    // Truncated varint (MSB set at EOF)
    const truncatedVarint = valid.slice(0, valid.byteLength - 1);
    truncatedVarint[truncatedVarint.byteLength - 1] = 0x80;
    expect(() => decodeFrontCodedBinaryTable(truncatedVarint)).toThrow(/Truncated varint/i);

    // Varint overflow (> uint32: 5th byte has bit 4 set)
    const overflowHeader = encodeFrontCodedBinary({ n: "0Aaron", c: [1] });
    const overflowPrefix = overflowHeader.slice(0, overflowHeader.byteLength - 1);
    const overflowBytes = new Uint8Array(overflowPrefix.byteLength + 5);
    overflowBytes.set(overflowPrefix, 0);
    overflowBytes.set([0xff, 0xff, 0xff, 0xff, 0x10], overflowPrefix.byteLength);
    expect(() => decodeFrontCodedBinaryTable(overflowBytes)).toThrow(/overflow/i);

    // Zero count varint
    const zeroCount = encodeFrontCodedBinary({ n: "0Aaron", c: [1] });
    zeroCount[zeroCount.byteLength - 1] = 0x00;
    expect(() => decodeFrontCodedBinaryTable(zeroCount)).toThrow(/Missing or invalid count/i);

    // Trailing unread bytes
    const trailing = new Uint8Array(valid.byteLength + 1);
    trailing.set(valid, 0);
    trailing[valid.byteLength] = 0x01;
    expect(() => decodeFrontCodedBinaryTable(trailing)).toThrow(/trailing/i);

    // Declared entry count mismatch
    const wrongCount = valid.slice();
    new DataView(wrongCount.buffer).setUint32(5, 3, true);
    expect(() => decodeFrontCodedBinaryTable(wrongCount)).toThrow(/mismatch/i);

    // Strict lexicographical order violations (duplicate and descending)
    const duplicate = encodeFrontCodedBinary({ n: "0Mary\n4", c: [10, 20] });
    expect(() => decodeFrontCodedBinaryTable(duplicate)).toThrow(/lexicographical order/i);
    expect(() => decodeFrontCodedBinaryNames(duplicate)).toThrow(/lexicographical order/i);

    const descending = encodeFrontCodedBinary({ n: "0Zoe\n0Aaron", c: [10, 20] });
    expect(() => decodeFrontCodedBinaryTable(descending)).toThrow(/lexicographical order/i);

    // Encoder rejects invalid counts and NUL bytes
    expect(() => encodeFrontCodedBinary({ n: "0Mary\0", c: [10] })).toThrow(/NUL/i);
    expect(() => encodeFrontCodedBinary({ n: "0Mary", c: [0] })).toThrow(/invalid count/i);
    expect(() => encodeFrontCodedBinary({ n: "0Mary", c: [0x1_0000_0000] })).toThrow(
      /invalid count/i,
    );
  });

  it("round-trips bundled src/data/usa/namesDbData.bin byte-for-byte across all 105,937 entries", () => {
    const binaryTable = decodeFrontCodedBinaryTable(bundledUsaBin);
    const countsMap = new Map<string, number>(
      binaryTable.names.map((name, idx) => [name, binaryTable.counts[idx]!]),
    );
    const frontCodedPayload = encodeFrontCoded(binaryTable.names, countsMap);
    const reEncodedBin = encodeFrontCodedBinary(frontCodedPayload);

    expect(bundledUsaBin.byteLength).toBe(reEncodedBin.byteLength);
    expect(Buffer.from(bundledUsaBin).equals(Buffer.from(reEncodedBin))).toBe(true);

    const textTable = decodeFrontCodedNamesTable(frontCodedPayload);

    expect(binaryTable.names.length).toBe(USA_NAMES_DB_COUNT);
    expect(binaryTable.counts.length).toBe(USA_NAMES_DB_COUNT);
    expect(binaryTable.names).toEqual(textTable.names);
    expect(
      Buffer.from(binaryTable.counts.buffer).equals(Buffer.from(textTable.counts.buffer)),
    ).toBe(true);
  });
});
