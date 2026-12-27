import { afterEach, describe, expect, it, vi } from "vitest";
import { NAMES_DB, NAMES_DB_COUNT } from "@/data/namesDb";
import type { Player, Submission } from "@/types";
import {
  __resetDefaultNameDatabaseForTests,
  createNameDatabase,
  extractRecordCount,
  loadDefaultNameDatabase,
  loadNameDatabase,
} from "./database";
import { normalizeHebrewName } from "./normalize";
import { scoreRound } from "./scoring";

describe("database", () => {
  afterEach(() => {
    __resetDefaultNameDatabaseForTests(null);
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
      expect(db1.lookup("דוד")).toEqual({
        found: true,
        canonical: "דוד",
        count: 97354,
        source: "local_db",
      });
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
  });

  describe("loadNameDatabase", () => {
    it("lazily loads the bundled CBS dataset and returns a populated NameDatabase", async () => {
      const db = await loadNameDatabase();
      expect(db.getCount()).toBe(NAMES_DB_COUNT);
      const hit = db.lookup("דוד");
      expect(hit.found).toBe(true);
      expect(hit.count).toBeGreaterThan(80000);
    });

    it("lazily loads the bundled USA SSA dataset and resolves names offline without calling data.gov.il", async () => {
      const fetchMock = vi.fn();
      vi.stubGlobal("fetch", fetchMock);

      const usDb = await loadNameDatabase("US");
      expect(usDb.getCount()).toBe(105957);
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
        .fn<(country: "IL" | "US") => Promise<Readonly<Record<string, number>>>>()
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
        .fn<(country: "IL" | "US") => Promise<Readonly<Record<string, number>>>>()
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
});
