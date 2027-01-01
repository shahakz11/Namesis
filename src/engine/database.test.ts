import { afterEach, describe, expect, it, vi } from "vitest";
import { NAMES_DB, NAMES_DB_COUNT } from "@/data/namesDb";
import {
  __resetLoadedNamesDbForTests,
  getLoadedNamesDb,
  getLoadedNamesTable,
  loadNamesDb,
  loadNamesTable,
} from "@/data/namesMeta";
import { SSA_PLACEHOLDER_NAMES } from "@/data/usa/namesMeta";
import type { Player, Submission } from "@/types";
import {
  __resetDefaultNameDatabaseForTests,
  __resetUsNameDatabaseForTests,
  createNameDatabase,
  extractRecordCount,
  loadDefaultNameDatabase,
  loadNameDatabaseForCountry,
} from "./database";
import { normalizeHebrewName, unifyFinalLetters } from "./normalize";
import { scoreRound } from "./scoring";

describe("database", () => {
  afterEach(() => {
    __resetDefaultNameDatabaseForTests(null);
    __resetUsNameDatabaseForTests(null);
    vi.restoreAllMocks();
  });

  describe("local lookup resolution order", () => {
    it("resolves exact normalized names, nikud, maqaf, bidirectional space<->hyphen, and final-letter variants", () => {
      const db = createNameDatabase(NAMES_DB);

      // Exact + nikud (official CBS 2025/391 count for דוד = 97,354)
      const exact = db.lookup("דָּוִד");
      expect(exact).toEqual({
        found: true,
        canonical: "דוד",
        count: 97354,
        source: "local_db",
      });

      // Bidirectional hyphen-to-space fallback ("בת-שבע" & "בת־שבע" -> CBS "בת שבע")
      const hyphenToSpace = db.lookup("בת-שבע");
      expect(hyphenToSpace.found).toBe(true);
      expect(hyphenToSpace.canonical).toBe("בת שבע");
      expect(hyphenToSpace.count).toBeGreaterThan(0);

      const maqaf = db.lookup("בת־שבע");
      expect(maqaf.found).toBe(true);
      expect(maqaf.canonical).toBe("בת שבע");

      // Bidirectional space-to-hyphen fallback ("טל יה" -> CBS "טל-יה")
      const spaceToHyphen = db.lookup("טל יה");
      expect(spaceToHyphen.found).toBe(true);
      expect(spaceToHyphen.canonical).toBe("טל-יה");
      expect(spaceToHyphen.count).toBeGreaterThan(0);

      // Final-letter unified lookup ("אברהמ" -> "אברהם", CBS count = 70,978)
      const fuzzy = db.lookup("אברהמ");
      expect(fuzzy.found).toBe(true);
      expect(fuzzy.canonical).toBe("אברהם");
      expect(fuzzy.count).toBe(70978);

      // Keeps hyphenated vs. joined distinct registered names separate
      const talia = db.lookup("טליה");
      const talYah = db.lookup("טל-יה");
      expect(talia.found).toBe(true);
      expect(talYah.found).toBe(true);
      expect(talia.canonical).toBe("טליה");
      expect(talYah.canonical).toBe("טל-יה");
      expect(talia.count).not.toBe(talYah.count);
    });

    it("guarantees all bundled NAMES_DB keys are canonical with positive integer counts", () => {
      const entries = Object.entries(NAMES_DB);
      expect(entries.length).toBe(NAMES_DB_COUNT);
      for (const [key, count] of entries) {
        expect(normalizeHebrewName(key)).toBe(key);
        expect(Number.isInteger(count) && count > 0).toBe(true);
      }

      const db = createNameDatabase(NAMES_DB, { preNormalized: true });
      expect(db.getCount()).toBe(NAMES_DB_COUNT);
      expect(Object.isFrozen(db.getAllKeys())).toBe(true);
      expect(db.getAllKeys().length).toBe(NAMES_DB_COUNT);
    });

    it("builds fuzzyIndex lazily and resolves final-letter and remote entries", async () => {
      const fetchMock = vi.fn().mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          result: {
            records: [{ שם: "פלונים", 'סה"כ': "42" }],
          },
        }),
      });
      vi.stubGlobal("fetch", fetchMock);

      const db = createNameDatabase({ "בן ציון": 500 });

      // Exact lookup succeeds without needing fuzzy match
      expect(db.lookup("בן ציון")).toMatchObject({
        found: true,
        canonical: "בן ציון",
        count: 500,
        source: "local_db",
      });

      // Space <-> hyphen + final-letter lookup triggers lazy fuzzyIndex
      expect(db.lookup("בן-ציונ")).toEqual({
        found: true,
        canonical: "בן ציון",
        count: 500,
        source: "local_db",
      });

      // Remote entry fetched via fallback is also resolvable via final-letter fuzzy lookup
      const remote = await db.lookupWithFallback("פלונים");
      expect(remote).toEqual({
        found: true,
        canonical: "פלונים",
        count: 42,
        source: "data_gov_il",
      });
      expect(db.lookup("פלונימ")).toEqual({
        found: true,
        canonical: "פלונים",
        count: 42,
        source: "data_gov_il",
      });
    });

    it("maintains exact parity across all 19,734 NAMES_DB entries and all 10 final-letter collision pairs", () => {
      const preNormDb = createNameDatabase(NAMES_DB, { preNormalized: true });
      const standardDb = createNameDatabase(NAMES_DB);
      const keys = Object.keys(NAMES_DB);

      // Build reference full-scan last-key-wins fuzzy map directly from NAMES_DB
      const fullFuzzyRef = new Map<string, { canonical: string; count: number }>();
      const buckets = new Map<string, string[]>();
      for (const key of keys) {
        const count = NAMES_DB[key] ?? 0;
        const unified = unifyFinalLetters(key);
        fullFuzzyRef.set(unified, { canonical: key, count });
        const list = buckets.get(unified);
        if (list) {
          list.push(key);
        } else {
          buckets.set(unified, [key]);
        }
      }

      const collisionPairs = Array.from(buckets.entries()).filter(([, list]) => list.length > 1);
      expect(collisionPairs.length).toBe(10);

      // Verify all 19,734 exact lookups and getCountForKey match in both modes
      for (const key of keys) {
        const expectedCount = NAMES_DB[key] ?? 0;
        const expected = {
          found: true,
          canonical: key,
          count: expectedCount,
          source: "local_db" as const,
        };
        expect(preNormDb.lookup(key)).toEqual(expected);
        expect(standardDb.lookup(key)).toEqual(expected);
        expect(preNormDb.getCountForKey(key)).toBe(expectedCount);
        expect(standardDb.getCountForKey(key)).toBe(expectedCount);
      }

      // Verify all 10 final-letter collision pairs preserve exact last-key-wins fuzzy precedence
      for (const [unified, pairKeys] of collisionPairs) {
        const expectedWinner = fullFuzzyRef.get(unified);
        expect(expectedWinner).toBeDefined();
        if (!expectedWinner) continue;
        // Exact lookups for each spelling still return that spelling
        for (const key of pairKeys) {
          expect(preNormDb.lookup(key).canonical).toBe(key);
          expect(standardDb.lookup(key).canonical).toBe(key);
        }
        const [firstKey, secondKey] = pairKeys as [string, string];
        const pairObj: Record<string, number> = {
          [firstKey]: NAMES_DB[firstKey] ?? 0,
          [secondKey]: NAMES_DB[secondKey] ?? 0,
        };
        const pairPreNorm = createNameDatabase(pairObj, { preNormalized: true });
        const pairStandard = createNameDatabase(pairObj);
        // Query with a trailing space-hyphen variant won't match single words, so test
        // direct fuzzy resolution using a 2-word wrapper with the same pair keys
        const compoundObj: Record<string, number> = {
          [`אב ${firstKey}`]: 111,
          [`אב ${secondKey}`]: 222,
        };
        const compoundPreNorm = createNameDatabase(compoundObj, { preNormalized: true });
        const compoundStandard = createNameDatabase(compoundObj);
        // Query using hyphenated unified spelling (misses exact space/hyphen, hits fuzzy)
        const fuzzyQuery = `אב-${unified}`;
        // If unified === firstKey or secondKey, `אב ${unified}` would hit exact hyphen-to-space,
        // so construct a query that contains a final letter at a position where neither key has it
        // (e.g., prefix with medial vs final `בנ-` -> `בן `).
        const wrappedObj: Record<string, number> = {
          [`בן ${firstKey}`]: 111,
          [`בן ${secondKey}`]: 222,
        };
        const wrappedPreNorm = createNameDatabase(wrappedObj, { preNormalized: true });
        const wrappedStandard = createNameDatabase(wrappedObj);
        const wrappedQuery = `בנ-${unified}`;
        const expectedWrappedWinner = `בן ${expectedWinner.canonical}`;

        expect(wrappedPreNorm.lookup(wrappedQuery)).toEqual({
          found: true,
          canonical: expectedWrappedWinner,
          count: 222,
          source: "local_db",
        });
        expect(wrappedStandard.lookup(wrappedQuery)).toEqual({
          found: true,
          canonical: expectedWrappedWinner,
          count: 222,
          source: "local_db",
        });
        // Keep references used
        expect(pairPreNorm.getCount()).toBe(2);
        expect(pairStandard.getCount()).toBe(2);
        expect(compoundPreNorm.lookup(fuzzyQuery).found).toBe(true);
        expect(compoundStandard.lookup(fuzzyQuery).found).toBe(true);
      }

      // Also verify medial-only base entry is still found when queried with final letter
      const medialOnlyDb = createNameDatabase({ אברהמ: 77 }, { preNormalized: true });
      expect(medialOnlyDb.lookup("אברהם")).toEqual({
        found: true,
        canonical: "אברהמ",
        count: 77,
        source: "local_db",
      });
    });

    it("skips fuzzy indexing and key enumeration on misses without final-eligible Hebrew letters and on bounded final-eligible misses", () => {
      const keysSpy = vi.spyOn(Object, "keys");
      const db = createNameDatabase(NAMES_DB, { preNormalized: true });

      // Init for pre-normalized base must not call Object.keys
      expect(keysSpy).not.toHaveBeenCalled();

      // Exact hit does not enumerate keys or build fuzzyIndex
      expect(db.lookup("דוד").found).toBe(true);
      expect(keysSpy).not.toHaveBeenCalled();

      // Misses without [כמנפצךםןףץ] must skip ensureFuzzyIndex
      for (const nonEligibleMiss of ["אבג", "דהוז", "חטילס", "עקרשת", "אב-גד", "אב גד"]) {
        expect(db.lookup(nonEligibleMiss)).toEqual({
          found: false,
          canonical: nonEligibleMiss,
          count: 0,
          source: "none",
        });
      }
      expect(keysSpy).not.toHaveBeenCalled();

      // Bounded misses WITH final-eligible Hebrew letters probe variants directly without Object.keys
      expect(db.lookup("אבגך")).toEqual({
        found: false,
        canonical: "אבגך",
        count: 0,
        source: "none",
      });
      expect(db.lookup("אבגמ")).toEqual({
        found: false,
        canonical: "אבגמ",
        count: 0,
        source: "none",
      });
      expect(keysSpy).not.toHaveBeenCalled();
    });

    it("resolves single-hit Hebrew final-letter variants directly without calling Object.keys", () => {
      const keysSpy = vi.spyOn(Object, "keys");
      const db = createNameDatabase(NAMES_DB, { preNormalized: true });

      // Single-word medial -> final resolution
      expect(db.lookup("אברהמ")).toEqual({
        found: true,
        canonical: "אברהם",
        count: 70978,
        source: "local_db",
      });

      // Compound space <-> hyphen + final-letter resolution
      expect(db.lookup("בן ציונ")).toEqual({
        found: true,
        canonical: "בן-ציון",
        count: NAMES_DB["בן-ציון"],
        source: "local_db",
      });

      // Medial-only base entry queried with final letter
      const medialOnlyDb = createNameDatabase({ אברהמ: 77 }, { preNormalized: true });
      expect(medialOnlyDb.lookup("אברהם")).toEqual({
        found: true,
        canonical: "אברהמ",
        count: 77,
        source: "local_db",
      });

      expect(keysSpy).not.toHaveBeenCalled();
    });

    it("preserves remote data_gov_il fuzzy precedence without enumerating base keys", async () => {
      const fetchMock = vi.fn().mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          result: {
            records: [{ שם: "זבולונים", 'סה"כ': "77" }],
          },
        }),
      });
      vi.stubGlobal("fetch", fetchMock);

      const db = createNameDatabase(NAMES_DB, { preNormalized: true });
      const keysSpy = vi.spyOn(Object, "keys");

      const remoteHit = await db.lookupWithFallback("זבולונימ");
      expect(remoteHit).toEqual({
        found: true,
        canonical: "זבולונים",
        count: 77,
        source: "data_gov_il",
      });

      // Only CKAN record inspection calls Object.keys; subsequent DB lookups must not enumerate NAMES_DB
      keysSpy.mockClear();
      expect(db.lookup("זבולונים")).toEqual(remoteHit);
      expect(db.lookup("זבולונימ")).toEqual(remoteHit);
      expect(keysSpy).not.toHaveBeenCalled();
    });

    it("falls back to ensureFuzzyIndex when a query exceeds 6 final-eligible letters or hits a 2-key base collision", () => {
      const keysSpy = vi.spyOn(Object, "keys");
      const db = createNameDatabase(NAMES_DB, { preNormalized: true });

      // 7 final-eligible letters exceeds MAX_DIRECT_FUZZY_POSITIONS (6) -> builds fuzzyIndex once
      expect(db.lookup("כמנפצכמ")).toEqual({
        found: false,
        canonical: "כמנפצכמ",
        count: 0,
        source: "none",
      });
      expect(keysSpy).toHaveBeenCalledTimes(1);

      // Subsequent >6-letter misses reuse cached fuzzyIndex without re-enumerating
      expect(db.lookup("כמנפצכמנ").found).toBe(false);
      expect(keysSpy).toHaveBeenCalledTimes(1);

      // 2-key base collision falls back to ensureFuzzyIndex and preserves last-key-wins ordering
      keysSpy.mockClear();
      const collisionDb = createNameDatabase(
        {
          "בן מך": 111,
          "בן מכ": 222,
        },
        { preNormalized: true },
      );
      expect(collisionDb.lookup("בנ-מכ")).toEqual({
        found: true,
        canonical: "בן מכ",
        count: 222,
        source: "local_db",
      });
      expect(keysSpy).toHaveBeenCalledTimes(1);
    });

    it("never matches Object.prototype keys in pre-normalized mode", () => {
      const db = createNameDatabase(NAMES_DB, { preNormalized: true });
      for (const protoKey of [
        "__proto__",
        "constructor",
        "prototype",
        "toString",
        "valueOf",
        "hasOwnProperty",
      ]) {
        expect(db.lookup(protoKey)).toEqual({
          found: false,
          canonical: protoKey,
          count: 0,
          source: "none",
        });
        expect(db.getCountForKey(protoKey)).toBeUndefined();
      }
    });

    it("gives remote data_gov_il hits precedence over base entries in fuzzy lookups without mutating getAllKeys()", async () => {
      const fetchMock = vi.fn().mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          result: {
            records: [{ שם: "זבולונים", 'סה"כ': "77" }],
          },
        }),
      });
      vi.stubGlobal("fetch", fetchMock);

      const db = createNameDatabase(NAMES_DB, { preNormalized: true });
      const keysBefore = db.getAllKeys();
      const countBefore = db.getCount();

      // Trigger fuzzyIndex before remote hit
      expect(db.lookup("אבגך").found).toBe(false);

      const remoteHit = await db.lookupWithFallback("זבולונימ");
      expect(remoteHit).toEqual({
        found: true,
        canonical: "זבולונים",
        count: 77,
        source: "data_gov_il",
      });

      // Exact & fuzzy lookups resolve the remote entry; frozen getAllKeys() stays identical
      expect(db.lookup("זבולונים")).toEqual(remoteHit);
      expect(db.lookup("זבולונימ")).toEqual(remoteHit);
      expect(db.getAllKeys()).toBe(keysBefore);
      expect(Object.isFrozen(db.getAllKeys())).toBe(true);
      expect(db.getCount()).toBe(countBefore + 1);
      expect(db.getCountForKey("זבולונים")).toBe(77);
    });
  });

  describe("data.gov.il live fallback (hermetic mocked fetch)", () => {
    it("fetches from data.gov.il, parses explicit count column, and caches both hits and misses", async () => {
      const fetchMock = vi.fn().mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          result: {
            records: [
              {
                _id: 999999,
                year: 2023,
                rank: 12,
                שם: "זבולוני",
                'סה"כ': "1,234",
              },
            ],
          },
        }),
      });
      vi.stubGlobal("fetch", fetchMock);

      const db = createNameDatabase({ דוד: 94200 });

      const first = await db.lookupWithFallback("זבולוני");
      expect(first).toEqual({
        found: true,
        canonical: "זבולוני",
        count: 1234,
        source: "data_gov_il",
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // Second lookup hits session cache (no extra network call)
      const second = await db.lookupWithFallback("זבולוני");
      expect(second).toEqual(first);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // Miss is also session-cached
      fetchMock.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ result: { records: [] } }),
      });
      const miss1 = await db.lookupWithFallback("שםלאקיים");
      const miss2 = await db.lookupWithFallback("שםלאקיים");
      expect(miss1.found).toBe(false);
      expect(miss1.source).toBe("none");
      expect(miss2.found).toBe(false);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it("NEVER grabs CKAN _id, id, year, or rank when count column is missing", async () => {
      expect(
        extractRecordCount({
          _id: 42,
          id: 99,
          year: 2022,
          שנה: 2021,
          rank: 5,
          "2020": 15,
          שם: "פלוני",
        }),
      ).toBeNull();

      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          result: {
            records: [{ _id: 42, year: 2022, rank: 3, שם: "פלוני" }],
          },
        }),
      });
      vi.stubGlobal("fetch", fetchMock);

      const db = createNameDatabase({ דוד: 94200 });
      const res = await db.lookupWithFallback("פלוני");
      expect(res.found).toBe(false);
      expect(res.source).toBe("none");
    });

    it("aborts cleanly on AbortController timeout and degrades gracefully offline", async () => {
      const fetchMock = vi.fn().mockImplementation(
        (_url: string, init?: RequestInit) =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              reject(new DOMException("Aborted", "AbortError"));
            });
          }),
      );
      vi.stubGlobal("fetch", fetchMock);

      const db = createNameDatabase({ דוד: 94200 });
      const start = Date.now();
      const timedOut = await db.lookupWithFallback("זרובבלי", { timeoutMs: 120 });
      const elapsed = Date.now() - start;

      expect(timedOut.found).toBe(false);
      expect(timedOut.source).toBe("none");
      expect(elapsed).toBeLessThan(1000);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // Network failure (CORS / offline exception)
      fetchMock.mockRejectedValueOnce(new TypeError("Failed to fetch"));
      const offlineErr = await db.lookupWithFallback("אלמוני");
      expect(offlineErr.found).toBe(false);
      expect(offlineErr.source).toBe("none");
    });

    it("deduplicates 5 concurrent lookupWithFallback calls for identical names and final-letter variants", async () => {
      let resolveFetch!: (value: unknown) => void;
      const fetchMock = vi.fn(
        () =>
          new Promise((resolve) => {
            resolveFetch = resolve;
          }),
      );
      vi.stubGlobal("fetch", fetchMock);

      const db = createNameDatabase({ דוד: 94200 });
      const pending = Promise.all([
        db.lookupWithFallback("פלונים"),
        db.lookupWithFallback("פלונים"),
        db.lookupWithFallback("פלונימ"),
        db.lookupWithFallback("פלונים"),
        db.lookupWithFallback("פלונימ"),
      ]);

      expect(fetchMock).toHaveBeenCalledTimes(1);

      resolveFetch({
        ok: true,
        json: async () => ({
          result: {
            records: [{ שם: "פלונים", 'סה"כ': "42" }],
          },
        }),
      });

      const results = await pending;
      expect(fetchMock).toHaveBeenCalledTimes(1);
      for (const result of results) {
        expect(result).toEqual({
          found: true,
          canonical: "פלונים",
          count: 42,
          source: "data_gov_il",
        });
      }
    });

    it("deduplicates concurrent misses and preserves each caller's own localResult.canonical", async () => {
      let resolveFetch!: (value: unknown) => void;
      const fetchMock = vi.fn(
        () =>
          new Promise((resolve) => {
            resolveFetch = resolve;
          }),
      );
      vi.stubGlobal("fetch", fetchMock);

      const db = createNameDatabase({ דוד: 94200 });
      const inputs = ["זרובבלים", "זרובבלימ", "זרובבלים", "זרובבלימ", "זרובבלים"];
      const pending = Promise.all(inputs.map((name) => db.lookupWithFallback(name)));

      expect(fetchMock).toHaveBeenCalledTimes(1);

      resolveFetch({
        ok: true,
        json: async () => ({ result: { records: [] } }),
      });

      const results = await pending;
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(results.map((r) => r.canonical)).toEqual(inputs);
      for (const result of results) {
        expect(result.found).toBe(false);
        expect(result.source).toBe("none");
        expect(result.count).toBe(0);
      }
    });

    it("cleans up in-flight tracking after HTTP error, AbortController timeout, and thrown network errors", async () => {
      const db = createNameDatabase({ דוד: 94200 });

      // 1. HTTP error with concurrent final-letter variants
      let resolveHttpErr!: (value: unknown) => void;
      const httpErrFetch = vi.fn(
        () =>
          new Promise((resolve) => {
            resolveHttpErr = resolve;
          }),
      );
      vi.stubGlobal("fetch", httpErrFetch);
      const httpPending = Promise.all([
        db.lookupWithFallback("שגיאתים"),
        db.lookupWithFallback("שגיאתימ"),
      ]);
      expect(httpErrFetch).toHaveBeenCalledTimes(1);
      resolveHttpErr({ ok: false, status: 500 });
      const httpResults = await httpPending;
      expect(httpResults.map((r) => r.canonical)).toEqual(["שגיאתים", "שגיאתימ"]);
      expect(httpResults.every((r) => !r.found && r.source === "none")).toBe(true);

      // 2. AbortController timeout with concurrent final-letter variants
      const timeoutFetch = vi.fn(
        (_url: string, init?: RequestInit) =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              reject(new DOMException("Aborted", "AbortError"));
            });
          }),
      );
      vi.stubGlobal("fetch", timeoutFetch);
      const timeoutResults = await Promise.all([
        db.lookupWithFallback("איטיותים", { timeoutMs: 120 }),
        db.lookupWithFallback("איטיותימ", { timeoutMs: 120 }),
      ]);
      expect(timeoutFetch).toHaveBeenCalledTimes(1);
      expect(timeoutResults.map((r) => r.canonical)).toEqual(["איטיותים", "איטיותימ"]);
      expect(timeoutResults.every((r) => !r.found && r.source === "none")).toBe(true);

      // 3. Thrown network error (both rejected and synchronous throw)
      let rejectNetErr!: (reason: unknown) => void;
      const asyncErrFetch = vi.fn(
        () =>
          new Promise((_resolve, reject) => {
            rejectNetErr = reject;
          }),
      );
      vi.stubGlobal("fetch", asyncErrFetch);
      const asyncErrPending = Promise.all([
        db.lookupWithFallback("מנותקים"),
        db.lookupWithFallback("מנותקימ"),
      ]);
      expect(asyncErrFetch).toHaveBeenCalledTimes(1);
      rejectNetErr(new TypeError("Failed to fetch"));
      const asyncErrResults = await asyncErrPending;
      expect(asyncErrResults.map((r) => r.canonical)).toEqual(["מנותקים", "מנותקימ"]);
      expect(asyncErrResults.every((r) => !r.found && r.source === "none")).toBe(true);

      const syncErrFetch = vi.fn(() => {
        throw new TypeError("Synchronous fetch failure");
      });
      vi.stubGlobal("fetch", syncErrFetch);
      const syncErrResults = await Promise.all([
        db.lookupWithFallback("קריסתים"),
        db.lookupWithFallback("קריסתימ"),
      ]);
      expect(syncErrFetch).toHaveBeenCalledTimes(1);
      expect(syncErrResults.map((r) => r.canonical)).toEqual(["קריסתים", "קריסתימ"]);
      expect(syncErrResults.every((r) => !r.found && r.source === "none")).toBe(true);
    });

    it("keeps getAllKeys() reference identity unchanged on remote hits while updating lookup and counts", async () => {
      const fetchMock = vi.fn().mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          result: {
            records: [{ שם: "זבולוני", 'סה"כ': "1234" }],
          },
        }),
      });
      vi.stubGlobal("fetch", fetchMock);

      const db = createNameDatabase(NAMES_DB, { preNormalized: true });
      const keysBefore = db.getAllKeys();
      const countBefore = db.getCount();

      const hit = await db.lookupWithFallback("זבולוני");
      expect(hit).toEqual({
        found: true,
        canonical: "זבולוני",
        count: 1234,
        source: "data_gov_il",
      });

      expect(db.getAllKeys()).toBe(keysBefore);
      expect(Object.isFrozen(db.getAllKeys())).toBe(true);
      expect(db.getCount()).toBe(countBefore + 1);
      expect(db.getCountForKey("זבולוני")).toBe(1234);
      expect(db.lookup("זבולוני")).toEqual(hit);
    });

    it("issues only 1 fetch during concurrent scoreRound submissions of the same unlisted name", async () => {
      let resolveFetch!: (value: unknown) => void;
      const fetchMock = vi.fn(
        () =>
          new Promise((resolve) => {
            resolveFetch = resolve;
          }),
      );
      vi.stubGlobal("fetch", fetchMock);

      const db = createNameDatabase({ דוד: 94200 });
      const variants = ["פלונים", "פלונימ", "פלונים", "פלונימ", "פלונים"];
      const players: Player[] = variants.map((_, idx) => ({
        id: `p${idx + 1}`,
        nickname: `Player ${idx + 1}`,
        score: 0,
        isBot: false,
        isHost: idx === 0,
        connected: true,
        joinedMidRound: false,
        streak: 0,
        validRounds: 0,
        firstPlaceCount: 0,
        bestRarityCount: null,
      }));
      const submissions: Record<string, Submission> = {};
      for (const [idx, rawName] of variants.entries()) {
        const playerId = `p${idx + 1}`;
        submissions[playerId] = {
          playerId,
          rawName,
          normalizedName: rawName,
          submittedAt: 1000 + idx,
        };
      }

      const scoringPromise = scoreRound(players, submissions, "none", db);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      resolveFetch({
        ok: true,
        json: async () => ({
          result: {
            records: [{ שם: "פלונים", 'סה"כ': "42" }],
          },
        }),
      });

      const roundResults = await scoringPromise;
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(roundResults).toHaveLength(5);
      for (const result of roundResults) {
        expect(result.status).toBe("duplicate");
        expect(result.canonicalName).toBe("פלונים");
        expect(result.count).toBe(42);
      }
    });
  });

  describe("lazy loadDefaultNameDatabase()", () => {
    it("dynamically loads the bundled CBS dataset and caches the resulting instance", async () => {
      const [db1, db2] = await Promise.all([loadDefaultNameDatabase(), loadDefaultNameDatabase()]);
      expect(db1).toBe(db2);
      expect(db1.getCount()).toBe(NAMES_DB_COUNT);
      const ilTable = await loadNamesTable("IL");
      expect(db1.getAllKeys()).toBe(ilTable.names);
      expect(db1.getAllCounts?.()).toBe(ilTable.counts);
      expect(db1.lookup("דוד")).toEqual({
        found: true,
        canonical: "דוד",
        count: 97354,
        source: "local_db",
      });
      // Hebrew sofit fuzzy probing remains intact on SortedNamesTable
      const sofitHit = db1.lookup("דנ");
      expect(sofitHit.found).toBe(true);
      expect(sofitHit.canonical).toBe("דן");
      expect(sofitHit.count).toBe(NAMES_DB["דן"]);
    });

    it("clears the cached promise on failure so a subsequent retry succeeds", async () => {
      const loader = vi
        .fn<() => Promise<Readonly<Record<string, number>>>>()
        .mockRejectedValueOnce(new Error("chunk network failure"))
        .mockResolvedValueOnce({ דוד: 97354, עתליה: 885 });

      __resetDefaultNameDatabaseForTests(loader);

      await expect(loadDefaultNameDatabase()).rejects.toThrow("chunk network failure");
      expect(loader).toHaveBeenCalledTimes(1);

      const retriedDb = await loadDefaultNameDatabase();
      expect(loader).toHaveBeenCalledTimes(2);
      expect(retriedDb.lookup("עתליה")).toEqual({
        found: true,
        canonical: "עתליה",
        count: 885,
        source: "local_db",
      });

      // Subsequent calls reuse the cached database without invoking loader again
      const cachedDb = await loadDefaultNameDatabase();
      expect(cachedDb).toBe(retriedDb);
      expect(loader).toHaveBeenCalledTimes(2);
    });

    it("lazily loads the bundled USA SSA dataset and resolves names offline without calling data.gov.il", async () => {
      const fetchMock = vi.fn();
      vi.stubGlobal("fetch", fetchMock);

      const usDb = await loadDefaultNameDatabase("US");
      expect(usDb.getCount()).toBe(105937);
      expect(Object.isFrozen(usDb.getAllKeys())).toBe(true);

      const hit = usDb.lookup("Mary");
      expect(hit.found).toBe(true);
      expect(hit.canonical).toBe("Mary");
      expect(hit.count).toBeGreaterThan(4_000_000);
      expect(hit.source).toBe("local_db");

      // Misspelled English name miss must never call data.gov.il
      const englishMiss = await usDb.lookupWithFallback("Notarealname");
      expect(englishMiss).toEqual({
        found: false,
        canonical: "Notarealname",
        count: 0,
        source: "none",
      });

      // Even a valid Hebrew name or explicit skipNetwork: false on a US database must never call data.gov.il
      const hebrewMiss = await usDb.lookupWithFallback("זבולוני");
      expect(hebrewMiss.found).toBe(false);
      expect(hebrewMiss.source).toBe("none");

      const forcedFallbackMiss = await usDb.lookupWithFallback("זבולוני", { skipNetwork: false });
      expect(forcedFallbackMiss.found).toBe(false);
      expect(forcedFallbackMiss.source).toBe("none");

      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  describe("country-keyed loadDefaultNameDatabase()", () => {
    it("caches IL and US NameDatabase instances independently and retries per country on failure", async () => {
      const loader = vi
        .fn<
          (
            country: "IL" | "US" | "GB" | "FR" | "CA" | "IE" | "CH" | "AT",
          ) => Promise<Readonly<Record<string, number>>>
        >()
        .mockImplementation(async (country): Promise<Readonly<Record<string, number>>> => {
          if (country === "US") {
            return { Mary: 4140000, James: 5274520 };
          }
          return { דוד: 97354 };
        });

      __resetDefaultNameDatabaseForTests(loader);

      const [ilDb, usDb] = await Promise.all([
        loadDefaultNameDatabase("IL"),
        loadDefaultNameDatabase("US"),
      ]);
      expect(ilDb).not.toBe(usDb);
      expect(ilDb.lookup("דוד").found).toBe(true);
      expect(usDb.lookup("Mary").found).toBe(true);
      expect(loader).toHaveBeenCalledTimes(2);

      // Re-fetching either country hits its own cached promise
      expect(await loadDefaultNameDatabase("IL")).toBe(ilDb);
      expect(await loadDefaultNameDatabase("US")).toBe(usDb);
      expect(loader).toHaveBeenCalledTimes(2);

      // Failure on US clears only US cache while IL remains cached
      let failUs = true;
      const flakyLoader = vi
        .fn<
          (
            country: "IL" | "US" | "GB" | "FR" | "CA" | "IE" | "CH" | "AT",
          ) => Promise<Readonly<Record<string, number>>>
        >()
        .mockImplementation(async (country): Promise<Readonly<Record<string, number>>> => {
          if (country === "US" && failUs) {
            throw new Error("US chunk failed");
          }
          return country === "US" ? { Olivia: 500000 } : { דוד: 97354 };
        });
      __resetDefaultNameDatabaseForTests(flakyLoader);

      const cachedIl = await loadDefaultNameDatabase("IL");
      await expect(loadDefaultNameDatabase("US")).rejects.toThrow("US chunk failed");
      expect(await loadDefaultNameDatabase("IL")).toBe(cachedIl);

      failUs = false;
      const recoveredUs = await loadDefaultNameDatabase("US");
      expect(recoveredUs.lookup("Olivia").found).toBe(true);
    });
  });

  describe("US country mode", () => {
    it("resolves accented, hyphenated, spaced, apostrophe, and uppercase queries locally", () => {
      const usDb = createNameDatabase(
        {
          Jose: 580000,
          Maryann: 42100,
          Oconnor: 87,
          Liam: 270000,
        },
        { country: "US" },
      );

      expect(usDb.country).toBe("US");
      expect(usDb.lookup("José")).toEqual({
        found: true,
        canonical: "Jose",
        count: 580000,
        source: "local_db",
      });
      expect(usDb.lookup("Mary-Ann")).toEqual({
        found: true,
        canonical: "Maryann",
        count: 42100,
        source: "local_db",
      });
      expect(usDb.lookup("Mary Ann")).toEqual({
        found: true,
        canonical: "Maryann",
        count: 42100,
        source: "local_db",
      });
      expect(usDb.lookup("O'Connor")).toEqual({
        found: true,
        canonical: "Oconnor",
        count: 87,
        source: "local_db",
      });
      expect(usDb.lookup("LIAM")).toEqual({
        found: true,
        canonical: "Liam",
        count: 270000,
        source: "local_db",
      });
      expect(usDb.getCountForKey("mary-ann")).toBe(42100);
    });

    it("never calls fetch() to data.gov.il in lookupWithFallback when country is US", async () => {
      const fetchMock = vi.fn();
      vi.stubGlobal("fetch", fetchMock);

      const usDb = createNameDatabase({ Liam: 270000 }, { country: "US" });

      const hit = await usDb.lookupWithFallback("LIAM");
      expect(hit).toEqual({
        found: true,
        canonical: "Liam",
        count: 270000,
        source: "local_db",
      });

      const miss = await usDb.lookupWithFallback("Zebulon");
      expect(miss).toEqual({
        found: false,
        canonical: "Zebulon",
        count: 0,
        source: "none",
      });
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("skips fuzzyIndex and latinLowerIndex construction on US lookup misses", async () => {
      const usDb = await loadDefaultNameDatabase("US");
      const objectKeysSpy = vi.spyOn(Object, "keys");

      const miss = usDb.lookup("Notarealname");
      expect(miss).toEqual({
        found: false,
        canonical: "Notarealname",
        count: 0,
        source: "none",
      });
      expect(usDb.lookup("NO-SUCH-NAME")).toEqual({
        found: false,
        canonical: "Nosuchname",
        count: 0,
        source: "none",
      });
      // Neither ensureFuzzyIndex() nor ensureLatinLowerIndex() enumerated the 105,957 SSA keys
      expect(objectKeysSpy).not.toHaveBeenCalled();
    });

    it("auto-detects the loaded bundled US dataset reference without preNormalized: true", async () => {
      const loadedUsDb = await loadNamesDb("US");
      const objectKeysSpy = vi.spyOn(Object, "keys");

      const usDb = createNameDatabase(loadedUsDb, { country: "US" });
      expect(objectKeysSpy).not.toHaveBeenCalled();

      const hit = usDb.lookup("Mary");
      expect(hit.found).toBe(true);
      expect(hit.canonical).toBe("Mary");
      expect(hit.count).toBeGreaterThan(4_000_000);
      expect(hit.source).toBe("local_db");

      const accentedHit = usDb.lookup("José");
      expect(accentedHit.found).toBe(true);
      expect(accentedHit.canonical).toBe("Jose");

      const miss = usDb.lookup("Notarealname");
      expect(miss).toEqual({
        found: false,
        canonical: "Notarealname",
        count: 0,
        source: "none",
      });
      expect(objectKeysSpy).not.toHaveBeenCalled();
    });

    it("shares a single cached US Promise<NameDatabase> across loadDefaultNameDatabase and loadNameDatabaseForCountry", async () => {
      // Order 1: loadDefaultNameDatabase("US") first, then loadNameDatabaseForCountry("US")
      const defaultPromise = loadDefaultNameDatabase("US");
      const countryPromise = loadNameDatabaseForCountry("US");
      expect(countryPromise).toBe(defaultPromise);
      const [dbFromDefault, dbFromCountry] = await Promise.all([defaultPromise, countryPromise]);
      expect(dbFromCountry).toBe(dbFromDefault);

      // Order 2: loadNameDatabaseForCountry("US") first, then loadDefaultNameDatabase("US")
      __resetDefaultNameDatabaseForTests(null);
      __resetUsNameDatabaseForTests(null);
      const countryFirst = loadNameDatabaseForCountry("US");
      const defaultSecond = loadDefaultNameDatabase("US");
      expect(defaultSecond).toBe(countryFirst);
      expect(await defaultSecond).toBe(await countryFirst);

      // __resetUsNameDatabaseForTests clears only US cache while preserving cached IL and retries after failure
      const cachedIl = await loadDefaultNameDatabase("IL");
      const flakyUsLoader = vi
        .fn<() => Promise<Readonly<Record<string, number>>>>()
        .mockRejectedValueOnce(new Error("US chunk failed"))
        .mockResolvedValueOnce({ Olivia: 500000 });
      __resetUsNameDatabaseForTests(flakyUsLoader);

      await expect(loadNameDatabaseForCountry("US")).rejects.toThrow("US chunk failed");
      expect(await loadDefaultNameDatabase("IL")).toBe(cachedIl);

      const recoveredUs = await loadNameDatabaseForCountry("US");
      expect(recoveredUs.lookup("Olivia").found).toBe(true);
      expect(flakyUsLoader).toHaveBeenCalledTimes(2);
    });

    it("loads production US NameDatabase from sorted parallel arrays with full 105,937-entry parity and zero dictionary materialization", async () => {
      __resetDefaultNameDatabaseForTests(null);
      __resetUsNameDatabaseForTests(null);
      __resetLoadedNamesDbForTests("US");

      const objectKeysSpy = vi.spyOn(Object, "keys");
      const tableDb = await loadNameDatabaseForCountry("US");
      expect(getLoadedNamesTable("US")).not.toBeNull();
      expect(getLoadedNamesDb("US")).toBeNull();
      expect(tableDb.getAllCounts?.()).toBeInstanceOf(Uint32Array);
      expect(tableDb.getAllKeys()).toBe(getLoadedNamesTable("US")!.names);
      expect(Object.isFrozen(tableDb.getAllKeys())).toBe(true);
      expect(tableDb.getCount()).toBe(105937);
      expect(objectKeysSpy).not.toHaveBeenCalled();
      objectKeysSpy.mockRestore();

      const recordRaw = await loadNamesDb("US");
      const recordDb = createNameDatabase(recordRaw, { preNormalized: true, country: "US" });
      const allKeys = tableDb.getAllKeys();
      expect(allKeys.length).toBe(recordDb.getCount());

      for (let i = 0; i < allKeys.length; i += 1) {
        const key = allKeys[i]!;
        const expectedCount = recordRaw[key]!;
        expect(tableDb.getCountForKey(key)).toBe(expectedCount);
        expect(tableDb.getAllCounts?.()?.[i]).toBe(expectedCount);
        expect(tableDb.lookup(key)).toEqual({
          found: true,
          canonical: key,
          count: expectedCount,
          source: "local_db",
        });
      }

      // Verify missing names, offline lookupWithFallback, and placeholder exclusions
      expect(await tableDb.lookupWithFallback("Notarealname")).toEqual({
        found: false,
        canonical: "Notarealname",
        count: 0,
        source: "none",
      });
      for (const placeholder of SSA_PLACEHOLDER_NAMES) {
        expect(tableDb.lookup(placeholder).found).toBe(false);
        expect(tableDb.getCountForKey(placeholder)).toBeUndefined();
      }

      // Verify mismatched table length is rejected
      expect(() =>
        createNameDatabase(
          { names: ["Alice", "Bob"], counts: new Uint32Array([10]) },
          { country: "US" },
        ),
      ).toThrow(/mismatch/i);

      // Verify loadNamesTable table works when passed directly to createNameDatabase
      const loadedTable = await loadNamesTable("US");
      const directDb = createNameDatabase(loadedTable, { country: "US" });
      expect(directDb.getAllKeys()).toBe(loadedTable.names);
      expect(directDb.lookup("MARY").count).toBe(recordRaw.Mary);
    });
  });

  describe("GB and FR country modes (Title-Case exact lookup and direct folding)", () => {
    it("resolves cold lowercase, uppercase, mixed-case, hyphenated, and apostrophe GB lookups on the bundled table without building fuzzyIndex", async () => {
      const gbTable = await loadNamesTable("GB");
      const gbDb = createNameDatabase(gbTable, { country: "GB" });
      const mapSetSpy = vi.spyOn(Map.prototype, "set");

      for (const [query, expectedCanonical] of [
        ["oliver", "Oliver"],
        ["OLIVER", "Oliver"],
        ["oLiVeR", "Oliver"],
        ["amelia-rose", "Amelia-Rose"],
        ["AMELIA-ROSE", "Amelia-Rose"],
        ["amelia rose", "Amelia-Rose"],
        ["d'arcy", "D'Arcy"],
        ["D'ARCY", "D'Arcy"],
      ] as const) {
        const res = gbDb.lookup(query);
        expect(res.found, `GB lookup("${query}")`).toBe(true);
        expect(res.canonical, `GB canonical("${query}")`).toBe(expectedCanonical);
        expect(res.count).toBeGreaterThan(0);
        expect(res.source).toBe("local_db");
      }

      // Cold Title-Case exact hits must not trigger ensureFuzzyIndex()
      expect(mapSetSpy).not.toHaveBeenCalled();

      // Diacritic-stripped query that misses exact Title-Case still resolves via fuzzyIndex
      const fuzzyRes = gbDb.lookup("zoe");
      expect(fuzzyRes.found).toBe(true);
      expect(fuzzyRes.count).toBeGreaterThan(0);
    });

    it("resolves cold lowercase, uppercase, mixed-case, hyphenated, apostrophe, and diacritic FR lookups on the bundled table without building fuzzyIndex, while accent-stripped/ligature queries still resolve via fuzzyIndex", async () => {
      const frTable = await loadNamesTable("FR");
      const frDb = createNameDatabase(frTable, { country: "FR" });
      const mapSetSpy = vi.spyOn(Map.prototype, "set");

      for (const [query, expectedCanonical] of [
        ["chloé", "Chloé"],
        ["CHLOÉ", "Chloé"],
        ["cHlOé", "Chloé"],
        ["jean-luc", "Jean-Luc"],
        ["JEAN-LUC", "Jean-Luc"],
        ["jean luc", "Jean-Luc"],
        ["carol'ann", "Carol'Ann"],
        ["CAROL'ANN", "Carol'Ann"],
        ["françois", "François"],
        ["anaïs", "Anaïs"],
        ["loïc", "Loïc"],
        ["zoé", "Zoé"],
      ] as const) {
        const res = frDb.lookup(query);
        expect(res.found, `FR lookup("${query}")`).toBe(true);
        expect(res.canonical, `FR canonical("${query}")`).toBe(expectedCanonical);
        expect(res.count).toBeGreaterThan(0);
        expect(res.source).toBe("local_db");
      }

      // None of the exact Title-Case lookups above should have built fuzzyIndex
      expect(mapSetSpy).not.toHaveBeenCalled();

      // Accent-stripped query missing an exact ASCII twin on the bundled FR table still resolves via fuzzyIndex
      const bundledFuzzyHit = frDb.lookup("abby-gaelle");
      expect(bundledFuzzyHit.found).toBe(true);
      expect(bundledFuzzyHit.canonical).toBe("Abby-Gaëlle");
      expect(bundledFuzzyHit.count).toBeGreaterThan(0);
      expect(mapSetSpy).toHaveBeenCalled();

      // Accent-stripped / ligature-folded query missing exact key falls through to ensureFuzzyIndex
      const customFrDb = createNameDatabase(
        {
          Chloé: 145000,
          Lætitia: 62000,
          "Jean-Luc": 88000,
          "D'Angelo": 42,
        },
        { country: "FR", preNormalized: true },
      );
      const keysSpy = vi.spyOn(Object, "keys");

      const chloeHit = customFrDb.lookup("chloé");
      const dAngeloHit = customFrDb.lookup("d'angelo");
      expect(keysSpy).not.toHaveBeenCalled();
      expect(chloeHit).toMatchObject({
        found: true,
        canonical: "Chloé",
        count: 145000,
      });
      expect(dAngeloHit).toMatchObject({
        found: true,
        canonical: "D'Angelo",
        count: 42,
      });

      // Accent-stripped and ligature-folded queries build fuzzyIndex once and resolve accurately
      keysSpy.mockClear();
      const chloeFuzzyHit = customFrDb.lookup("chloe");
      expect(keysSpy).toHaveBeenCalledTimes(1);
      const laetitiaFuzzyHit = customFrDb.lookup("laetitia");
      expect(keysSpy).toHaveBeenCalledTimes(1);
      expect(chloeFuzzyHit).toMatchObject({
        found: true,
        canonical: "Chloé",
        count: 145000,
      });
      expect(laetitiaFuzzyHit).toMatchObject({
        found: true,
        canonical: "Lætitia",
        count: 62000,
      });
    });

    it("keeps normalizer.toDedupeKey for non-pre-normalized custom Latin databases", () => {
      const customDb = createNameDatabase(
        {
          "  Chloé  ": 120,
          "Jean — Luc": 85,
          "O’Brien": 40,
        },
        { country: "FR", preNormalized: false },
      );

      expect(customDb.lookup("chloé")).toEqual({
        found: true,
        canonical: "Chloé",
        count: 120,
        source: "local_db",
      });
      expect(customDb.lookup("chloe")).toEqual({
        found: true,
        canonical: "Chloé",
        count: 120,
        source: "local_db",
      });
      expect(customDb.lookup("jean-luc")).toEqual({
        found: true,
        canonical: "Jean-Luc",
        count: 85,
        source: "local_db",
      });
      expect(customDb.lookup("o'brien")).toEqual({
        found: true,
        canonical: "O'Brien",
        count: 40,
        source: "local_db",
      });
    });
  });
});
