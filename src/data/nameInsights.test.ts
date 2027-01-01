import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { brotliDecompressSync, gzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  __resetNameInsightsForTests,
  IL_INSIGHTS_ATTRIBUTION,
  loadNameInsights,
  type NameInsights,
  preloadNameInsights,
  US_INSIGHTS_ATTRIBUTION,
} from "@/data/nameInsights";
import {
  formatShardId,
  getNameInsightsShardCount,
  getNameInsightsShardIndex,
  NAME_INSIGHTS_SHARD_COUNT,
  partitionNameInsightsData,
} from "@/data/nameInsightsShard";
import { NAMES_DB } from "@/data/namesDb";
import { loadUsaNamesDbData } from "@/data/usa/loadUsaNamesDb";
import { normalizeHebrewName, unifyFinalLetters } from "@/engine/normalize";

const rawInsights = JSON.parse(
  brotliDecompressSync(
    readFileSync(resolve(import.meta.dirname, "nameInsightsData.json.br")),
  ).toString("utf8"),
) as Record<string, readonly number[]>;

describe("CBS Name Insights (lazy-loaded 1949-2024 dataset)", () => {
  it("loads accurate CBS demographic & trend insights for דוד, נועה, מוחמד, and unisex נועם", async () => {
    preloadNameInsights();

    const david = await loadNameInsights("דוד");
    expect(david).not.toBeNull();
    expect(david!.name).toBe("דוד");
    expect(david!.total).toBe(NAMES_DB["דוד"]);
    expect(david!.gender.male).toBeGreaterThan(90000);
    expect(david!.gender.female).toBeLessThan(100);
    expect(david!.sectors?.jewish).toBeGreaterThan(90000);
    expect(david!.decades).toHaveLength(8);
    expect(david!.decades.map((d) => d.shortLabel)).toEqual([
      "50׳",
      "60׳",
      "70׳",
      "80׳",
      "90׳",
      "2000׳",
      "2010׳",
      "2020+",
    ]);
    expect(david!.decades[0]).toMatchObject({
      label: "שנות ה-50",
      shortLabel: "50׳",
      startYear: 1949,
      endYear: 1959,
    });
    expect(david!.decades[7]).toMatchObject({
      label: "2020–2024",
      shortLabel: "2020+",
      startYear: 2020,
      endYear: 2024,
    });
    expect(david!.peakYear).toBeGreaterThanOrEqual(1949);
    expect(david!.peakYear).toBeLessThanOrEqual(2024);
    expect(david!.peakYearCount).toBeGreaterThan(1000);

    const noa = await loadNameInsights("נועה");
    expect(noa).not.toBeNull();
    expect(noa!.total).toBe(NAMES_DB["נועה"]);
    expect(noa!.gender.female).toBeGreaterThan(50000);
    expect(noa!.gender.male).toBeLessThan(100);
    expect(noa!.sectors?.jewish).toBeGreaterThan(50000);
    expect(noa!.peakYear).toBe(2009);
    expect(noa!.peakYearCount).toBeGreaterThan(2000);

    const mohammad = await loadNameInsights("מוחמד");
    expect(mohammad).not.toBeNull();
    expect(mohammad!.total).toBe(NAMES_DB["מוחמד"]);
    expect(mohammad!.gender.male).toBeGreaterThan(120000);
    expect(mohammad!.sectors?.muslim).toBeGreaterThan(120000);
    expect(mohammad!.peakYear).toBe(2001);
    expect(mohammad!.peakYearCount).toBeGreaterThan(3000);

    const noam = await loadNameInsights("נועם");
    expect(noam).not.toBeNull();
    expect(noam!.total).toBe(NAMES_DB["נועם"]);
    expect(noam!.gender.male).toBeGreaterThan(10000);
    expect(noam!.gender.female).toBeGreaterThan(10000);
    expect(noam!.peakYear).toBe(2008);
  });

  it("normalizes nikud, maqaf/dashes, bidirectional space<->hyphen, and final letters", async () => {
    const batShevaSpaced = await loadNameInsights("בת שבע");
    const batShevaHyphen = await loadNameInsights("בת-שבע");
    const batShevaMaqaf = await loadNameInsights("בַּת־שֶׁבַע");

    expect(batShevaSpaced).not.toBeNull();
    expect(batShevaHyphen).toEqual(batShevaSpaced);
    expect(batShevaMaqaf).toEqual(batShevaSpaced);
    expect(batShevaSpaced!.total).toBe(NAMES_DB["בת שבע"]);

    // Final-letter lookup (e.g. "אברהמ" -> "אברהם")
    const avraham = await loadNameInsights("אברהם");
    const avrahamFuzzy = await loadNameInsights("אברהמ");
    expect(avraham).not.toBeNull();
    expect(avrahamFuzzy).toEqual(avraham);

    // Unknown and empty names return null
    expect(await loadNameInsights("שםשלאקייםבכלל")).toBeNull();
    expect(await loadNameInsights("   ")).toBeNull();
    expect(await loadNameInsights("")).toBeNull();
  });

  it("maintains strict mathematical consistency across all 19,734 CBS entries", () => {
    const entries = Object.entries(rawInsights as Record<string, number[]>);
    const dbKeys = Object.keys(NAMES_DB);
    expect(entries.length).toBe(dbKeys.length);

    let suppressedPeakCount = 0;

    for (const [name, row] of entries) {
      expect(row).toHaveLength(16);
      const [
        male = 0,
        female = 0,
        jewish = 0,
        muslim = 0,
        christian = 0,
        druze = 0,
        peakYearOr0 = 0,
        peakYearCount = 0,
      ] = row;

      const total = male + female;
      expect(total).toBe(NAMES_DB[name]);
      expect(jewish + muslim + christian + druze).toBe(total);

      if (peakYearOr0 === 0) {
        expect(peakYearCount).toBe(0);
        suppressedPeakCount += 1;
      } else {
        expect(peakYearOr0).toBeGreaterThanOrEqual(1949);
        expect(peakYearOr0).toBeLessThanOrEqual(2024);
        expect(peakYearCount).toBeGreaterThan(0);
      }

      for (let i = 8; i < 16; i += 1) {
        expect(row[i]).toBeGreaterThanOrEqual(0);
      }
    }

    // Rare names with < 5 births in every single year have CBS privacy-suppressed yearly cells
    expect(suppressedPeakCount).toBeGreaterThan(0);
  }, 15000);

  it("returns null peakYear and 0 peakYearCount for privacy-suppressed rare names", async () => {
    const suppressedEntry = Object.entries(rawInsights as Record<string, number[]>).find(
      ([, row]) => row[6] === 0,
    );
    expect(suppressedEntry).toBeDefined();

    const insights = await loadNameInsights(suppressedEntry![0]);
    expect(insights).not.toBeNull();
    expect(insights!.peakYear).toBeNull();
    expect(insights!.peakYearCount).toBe(0);
    expect(insights!.total).toBeGreaterThanOrEqual(5);
  });

  describe("hash-sharded static asset loader", () => {
    afterEach(() => {
      __resetNameInsightsForTests(null);
    });

    it("partitions all 19,734 entries into 32 balanced shards under 35 kB raw each", () => {
      const shards = partitionNameInsightsData(rawInsights);
      expect(shards).toHaveLength(NAME_INSIGHTS_SHARD_COUNT);

      let totalEntries = 0;
      for (const shard of shards) {
        const count = Object.keys(shard).length;
        expect(count).toBeGreaterThan(500);
        expect(count).toBeLessThan(750);
        totalEntries += count;

        const rawBytes = Buffer.byteLength(JSON.stringify(shard), "utf8");
        expect(rawBytes).toBeLessThan(35 * 1024);
      }

      expect(totalEntries).toBe(Object.keys(rawInsights).length);
    });

    it("routes exact, space<->hyphen, and final-letter variants to the same shard", () => {
      expect(getNameInsightsShardIndex("בת שבע")).toBe(getNameInsightsShardIndex("בת-שבע"));
      expect(getNameInsightsShardIndex("אברהם")).toBe(getNameInsightsShardIndex("אברהמ"));
      expect(getNameInsightsShardIndex("בן-ציון")).toBe(getNameInsightsShardIndex("בנ ציונ"));
    });

    it("matches monolithic loader output with exact parity across all 19,734 canonical names and variant spellings", async () => {
      const rawMap = rawInsights as Record<string, readonly number[]>;

      // Build reference monolithic index (identical to pre-sharding implementation)
      const exactRef = new Map<string, readonly number[]>();
      const fuzzyRef = new Map<string, { canonical: string; row: readonly number[] }>();
      for (const [canonical, row] of Object.entries(rawMap)) {
        exactRef.set(canonical, row);
        const total = (row[0] ?? 0) + (row[1] ?? 0);
        const fuzzyKey = unifyFinalLetters(canonical);
        const existing = fuzzyRef.get(fuzzyKey);
        const existingTotal = existing ? (existing.row[0] ?? 0) + (existing.row[1] ?? 0) : -1;
        if (!existing || total > existingTotal) {
          fuzzyRef.set(fuzzyKey, { canonical, row });
        }
      }

      const resolveReference = (rawName: string): NameInsights | null => {
        const norm = normalizeHebrewName(rawName);
        if (!norm) return null;

        let hit: { canonical: string; row: readonly number[] } | null = null;
        const exactRow = exactRef.get(norm);
        if (exactRow) {
          hit = { canonical: norm, row: exactRow };
        } else if (norm.includes(" ") && exactRef.has(norm.replace(/ /g, "-"))) {
          const key = norm.replace(/ /g, "-");
          hit = { canonical: key, row: exactRef.get(key)! };
        } else if (norm.includes("-") && exactRef.has(norm.replace(/-/g, " "))) {
          const key = norm.replace(/-/g, " ");
          hit = { canonical: key, row: exactRef.get(key)! };
        } else {
          const fHit = fuzzyRef.get(unifyFinalLetters(norm));
          if (fHit) {
            hit = fHit;
          } else if (
            norm.includes(" ") &&
            fuzzyRef.has(unifyFinalLetters(norm.replace(/ /g, "-")))
          ) {
            hit = fuzzyRef.get(unifyFinalLetters(norm.replace(/ /g, "-")))!;
          } else if (
            norm.includes("-") &&
            fuzzyRef.has(unifyFinalLetters(norm.replace(/-/g, " ")))
          ) {
            hit = fuzzyRef.get(unifyFinalLetters(norm.replace(/-/g, " ")))!;
          }
        }

        if (!hit) return null;
        const row = hit.row;
        const male = row[0] ?? 0;
        const female = row[1] ?? 0;
        const peakYearOr0 = row[6] ?? 0;
        return {
          name: hit.canonical,
          country: "IL",
          total: male + female,
          gender: { male, female },
          sectors: {
            jewish: row[2] ?? 0,
            muslim: row[3] ?? 0,
            christian: row[4] ?? 0,
            druze: row[5] ?? 0,
          },
          decades: [
            {
              label: "שנות ה-50",
              shortLabel: "50׳",
              startYear: 1949,
              endYear: 1959,
              count: row[8] ?? 0,
            },
            {
              label: "שנות ה-60",
              shortLabel: "60׳",
              startYear: 1960,
              endYear: 1969,
              count: row[9] ?? 0,
            },
            {
              label: "שנות ה-70",
              shortLabel: "70׳",
              startYear: 1970,
              endYear: 1979,
              count: row[10] ?? 0,
            },
            {
              label: "שנות ה-80",
              shortLabel: "80׳",
              startYear: 1980,
              endYear: 1989,
              count: row[11] ?? 0,
            },
            {
              label: "שנות ה-90",
              shortLabel: "90׳",
              startYear: 1990,
              endYear: 1999,
              count: row[12] ?? 0,
            },
            {
              label: "שנות ה-2000",
              shortLabel: "2000׳",
              startYear: 2000,
              endYear: 2009,
              count: row[13] ?? 0,
            },
            {
              label: "שנות ה-2010",
              shortLabel: "2010׳",
              startYear: 2010,
              endYear: 2019,
              count: row[14] ?? 0,
            },
            {
              label: "2020–2024",
              shortLabel: "2020+",
              startYear: 2020,
              endYear: 2024,
              count: row[15] ?? 0,
            },
          ],
          peakYear: peakYearOr0 > 0 ? peakYearOr0 : null,
          peakYearCount: peakYearOr0 > 0 ? (row[7] ?? 0) : 0,
          attribution: IL_INSIGHTS_ATTRIBUTION,
        };
      };

      const mismatches: string[] = [];

      // 1. Verify all 19,734 canonical names
      for (const canonical of Object.keys(rawMap)) {
        const actual = await loadNameInsights(canonical);
        const expected = resolveReference(canonical);
        if (JSON.stringify(actual) !== JSON.stringify(expected)) {
          mismatches.push(`canonical:${canonical}`);
          if (mismatches.length >= 10) break;
        }
      }

      // 2. Verify nikud, hyphen-space, final-letter, and combined variants
      const variantInputs: string[] = [
        "בַּת־שֶׁבַע",
        "דָּוִד",
        "אברהמ",
        "נועם",
        "נועמ",
        "בן ציון",
        "בן-ציון",
        "בנ-ציונ",
        "בנ ציונ",
      ];
      // Add sample of hyphenated/spaced names and final-letter names from dataset
      let spaceSamples = 0;
      let hyphenSamples = 0;
      let finalLetterSamples = 0;
      for (const canonical of Object.keys(rawMap)) {
        if (canonical.includes(" ") && spaceSamples < 50) {
          variantInputs.push(canonical.replace(/ /g, "-"));
          variantInputs.push(unifyFinalLetters(canonical.replace(/ /g, "-")));
          spaceSamples += 1;
        }
        if (canonical.includes("-") && hyphenSamples < 50) {
          variantInputs.push(canonical.replace(/-/g, " "));
          variantInputs.push(unifyFinalLetters(canonical.replace(/-/g, " ")));
          hyphenSamples += 1;
        }
        if (/[ךםןףץ]/.test(canonical) && finalLetterSamples < 100) {
          variantInputs.push(unifyFinalLetters(canonical));
          finalLetterSamples += 1;
        }
      }

      for (const variant of variantInputs) {
        const actual = await loadNameInsights(variant);
        const expected = resolveReference(variant);
        if (JSON.stringify(actual) !== JSON.stringify(expected)) {
          mismatches.push(`variant:${variant}`);
          if (mismatches.length >= 10) break;
        }
      }

      expect(mismatches).toEqual([]);
    });

    it("fetches and caches only the single target shard per name lookup", async () => {
      const shards = partitionNameInsightsData(rawInsights as Record<string, readonly number[]>);
      const fetcher = vi.fn(async (shardIndex: number) => shards[shardIndex]!);
      __resetNameInsightsForTests(fetcher);

      // No-arg preloadNameInsights() is a safe no-op and fetches zero shards
      preloadNameInsights();
      expect(fetcher).toHaveBeenCalledTimes(0);

      // First lookup fetches only David's shard
      const davidShard = getNameInsightsShardIndex("דוד");
      const david = await loadNameInsights("דוד");
      expect(david?.name).toBe("דוד");
      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(fetcher).toHaveBeenCalledWith(davidShard, expect.any(String));

      // Repeated lookup hits per-shard cache without re-fetching
      await loadNameInsights("דוד");
      expect(fetcher).toHaveBeenCalledTimes(1);

      // Lookup for a name in a different shard fetches only that shard
      const otherName = Object.keys(rawInsights).find(
        (name) => getNameInsightsShardIndex(name) !== davidShard,
      )!;
      const otherShard = getNameInsightsShardIndex(otherName);
      preloadNameInsights(otherName);
      await loadNameInsights(otherName);
      expect(fetcher).toHaveBeenCalledTimes(2);
      expect(fetcher).toHaveBeenNthCalledWith(2, otherShard, expect.any(String));
    });

    it("clears rejected shard promises from cache so failed fetches are retryable", async () => {
      const shards = partitionNameInsightsData(rawInsights as Record<string, readonly number[]>);
      let shouldFail = true;
      const fetcher = vi.fn(async (shardIndex: number) => {
        if (shouldFail) {
          throw new Error("Simulated transient network failure");
        }
        return shards[shardIndex]!;
      });
      __resetNameInsightsForTests(fetcher);

      await expect(loadNameInsights("נועה")).rejects.toThrow("Simulated transient network failure");
      expect(fetcher).toHaveBeenCalledTimes(1);

      shouldFail = false;
      const noa = await loadNameInsights("נועה");
      expect(noa?.name).toBe("נועה");
      expect(fetcher).toHaveBeenCalledTimes(2);
    });
  });

  describe("USA SSA Name Insights (lazy-loaded 1880-2025 dataset, 256 shards)", () => {
    afterEach(() => {
      __resetNameInsightsForTests(null);
    });

    it("formats 3-digit zero-padded shard IDs when shardCount > 99 and folds ASCII case/diacritics to identical US shards", () => {
      expect(getNameInsightsShardCount("IL")).toBe(32);
      expect(getNameInsightsShardCount("US")).toBe(256);
      expect(formatShardId(5, 32)).toBe("05");
      expect(formatShardId(5, 256)).toBe("005");
      expect(formatShardId(255, 256)).toBe("255");

      expect(getNameInsightsShardIndex("Mary", "US")).toBe(getNameInsightsShardIndex("MARY", "US"));
      expect(getNameInsightsShardIndex("mary", "US")).toBe(getNameInsightsShardIndex("Mary", "US"));
      expect(getNameInsightsShardIndex("José", "US")).toBe(getNameInsightsShardIndex("Jose", "US"));
      expect(getNameInsightsShardIndex("Mary-Jane", "US")).toBe(
        getNameInsightsShardIndex("Maryjane", "US"),
      );
    });

    it("unpacks 19-integer USA tuples with 15 decades (1880s-2020s), sectors === undefined, and SSA attribution", async () => {
      const usaDb = await loadUsaNamesDbData();

      const mary = await loadNameInsights("Mary", "US");
      expect(mary).not.toBeNull();
      expect(mary!.name).toBe("Mary");
      expect(mary!.country).toBe("US");
      expect(mary!.sectors).toBeUndefined();
      expect(mary!.total).toBe(usaDb["Mary"]);
      expect(mary!.gender.female).toBeGreaterThan(4_000_000);
      expect(mary!.gender.male).toBeGreaterThan(10_000);
      expect(mary!.peakYear).toBe(1921);
      expect(mary!.peakYearCount).toBeGreaterThan(70_000);
      expect(mary!.decades).toHaveLength(15);
      expect(mary!.decades[0]).toMatchObject({
        label: "1880s",
        shortLabel: "1880s",
        startYear: 1880,
        endYear: 1889,
      });
      expect(mary!.decades[14]).toMatchObject({
        label: "2020–2025",
        shortLabel: "2020s",
        startYear: 2020,
        endYear: 2025,
      });
      const decadeSum = mary!.decades.reduce((acc, d) => acc + d.count, 0);
      expect(decadeSum).toBe(mary!.total);
      expect(mary!.attribution).toEqual(US_INSIGHTS_ATTRIBUTION);

      // Case-insensitive and diacritic folding
      expect(await loadNameInsights("  mArY  ", "US")).toEqual(mary);

      // Unisex US name
      const taylor = await loadNameInsights("Taylor", "US");
      expect(taylor).not.toBeNull();
      expect(taylor!.sectors).toBeUndefined();
      expect(taylor!.gender.male).toBeGreaterThan(100_000);
      expect(taylor!.gender.female).toBeGreaterThan(300_000);
      expect(taylor!.total).toBe(usaDb["Taylor"]);

      // Unknown US name returns null
      expect(await loadNameInsights("XyzzyNotARealName", "US")).toBeNull();
    });

    it("partitions USA insights into 256 balanced shards averaging ~7.3 KB gzip", () => {
      const brPath = resolve(import.meta.dirname, "usa/nameInsightsData.json.br");
      const rawUs = JSON.parse(
        brotliDecompressSync(readFileSync(brPath)).toString("utf8"),
      ) as Record<string, readonly number[]>;
      const shards = partitionNameInsightsData(rawUs, "US", 256);
      expect(shards).toHaveLength(256);

      let totalEntries = 0;
      let totalGzipBytes = 0;
      for (const shard of shards) {
        const entries = Object.entries(shard);
        expect(entries.length).toBeGreaterThan(300);
        expect(entries.length).toBeLessThan(550);
        totalEntries += entries.length;

        const firstRow = entries[0]?.[1];
        expect(firstRow).toHaveLength(19);

        totalGzipBytes += gzipSync(JSON.stringify(shard), { level: 9 }).byteLength;
      }

      expect(totalEntries).toBe(Object.keys(rawUs).length);
      const avgGzipKb = totalGzipBytes / 256 / 1024;
      expect(avgGzipKb).toBeGreaterThan(5.5);
      expect(avgGzipKb).toBeLessThan(9.0);
    });

    it("keys shardCache by country and shard index so IL and US shards never collide", async () => {
      const fetcher = vi.fn(
        async (
          _shardIndex: number,
          _url: string,
          country?: string,
        ): Promise<Record<string, readonly number[]>> => {
          if (country === "US") {
            return {
              Mary: [10, 90, 1921, 50, 5, 5, 5, 5, 10, 10, 10, 10, 10, 10, 5, 5, 5, 3, 2],
            };
          }
          return {
            דוד: [90, 10, 95, 2, 2, 1, 1980, 15, 10, 10, 15, 15, 15, 15, 10, 10],
          };
        },
      );
      __resetNameInsightsForTests(fetcher);

      const ilResult = await loadNameInsights("דוד", "IL");
      const usResult = await loadNameInsights("Mary", "US");

      expect(ilResult?.country).toBe("IL");
      expect(ilResult?.sectors?.jewish).toBe(95);
      expect(usResult?.country).toBe("US");
      expect(usResult?.sectors).toBeUndefined();
      expect(fetcher).toHaveBeenCalledTimes(2);
    });
  });
});
