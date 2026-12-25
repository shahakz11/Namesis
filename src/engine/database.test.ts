import { afterEach, describe, expect, it, vi } from "vitest";
import { NAMES_DB, NAMES_DB_COUNT } from "@/data/namesDb";
import {
  __resetDefaultNameDatabaseForTests,
  createNameDatabase,
  extractRecordCount,
  loadDefaultNameDatabase,
  loadNameDatabase,
  MAX_CUSTOM_DB_BYTES,
  MAX_CUSTOM_DB_ROWS,
  parseCsvLine,
  parseCustomDbFile,
} from "./database";
import { normalizeHebrewName } from "./normalize";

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
  });

  describe("parseCustomDbFile & custom DB overlay", () => {
    it("parses RFC-4180 quoted CSV fields including comma-formatted numbers", () => {
      expect(parseCsvLine('"אברהם","1,234"')).toEqual(["אברהם", "1,234"]);
      expect(parseCsvLine('"רמב""ם","5,678"')).toEqual(['רמב"ם', "5,678"]);

      const csv = [
        "\uFEFFשם,כמות",
        '"אלישע","1,234"',
        "ירמיהו,42",
        "bad_latin,500",
        "דוד,-10",
        "__proto__,999",
      ].join("\n");

      const parsed = parseCustomDbFile(csv, "names.csv");
      expect(parsed.error).toBeUndefined();
      expect(parsed.entries).toEqual({
        אלישע: 1234,
        ירמיהו: 42,
      });
      expect(parsed.skipped).toBe(3);
    });

    it("blocks prototype-pollution keys in JSON and validates Hebrew keys & finite counts", () => {
      const rawJson =
        '{"__proto__": 10, "constructor": 20, "prototype": 30, "זבולון": 77, "bad": 5, "יונה": 0}';
      const parsed = parseCustomDbFile(rawJson, "custom.json");

      expect(parsed.error).toBeUndefined();
      expect(parsed.entries).toEqual({ זבולון: 77 });
      expect(Object.prototype.hasOwnProperty.call(parsed.entries, "__proto__")).toBe(false);
      expect(Object.prototype.hasOwnProperty.call(parsed.entries, "constructor")).toBe(false);
      expect(({} as Record<string, unknown>)["polluted"]).toBeUndefined();
    });

    it("replaces counts idempotently on re-upload (NEVER doubles) and supports resetCustomDb", () => {
      const db = createNameDatabase({ דוד: 94200 });

      db.loadCustomEntries({ דוד: 500, זבולון: 17 });
      expect(db.lookup("דוד")).toMatchObject({
        found: true,
        count: 500,
        source: "custom_db",
      });
      expect(db.lookup("זבולון")).toMatchObject({
        found: true,
        count: 17,
        source: "custom_db",
      });
      expect(db.getCustomCount()).toBe(2);

      // Re-uploading the exact same entries MUST NOT double counts!
      db.loadCustomEntries({ דוד: 500, זבולון: 17 });
      expect(db.lookup("דוד").count).toBe(500);
      expect(db.lookup("זבולון").count).toBe(17);
      expect(db.getCustomCount()).toBe(2);

      // Reset restores base DB
      db.resetCustomDb();
      expect(db.getCustomCount()).toBe(0);
      expect(db.lookup("דוד")).toMatchObject({
        found: true,
        count: 94200,
        source: "local_db",
      });
      expect(db.lookup("זבולון").found).toBe(false);
    });

    it("invalidates exactIndex, lazy fuzzyIndex, and frozen getAllKeys() on bundled NAMES_DB overlays", () => {
      const db = createNameDatabase(NAMES_DB, { preNormalized: true });
      const initialKeys = db.getAllKeys();
      expect(Object.isFrozen(initialKeys)).toBe(true);

      // Prime lazy fuzzyIndex before applying custom entries
      expect(db.lookup("אברהמ")).toEqual({
        found: true,
        canonical: "אברהם",
        count: 70978,
        source: "local_db",
      });

      db.loadCustomEntries({ אברהם: 123, שםחדשייחודי: 7 });
      const customKeys = db.getAllKeys();
      expect(customKeys).not.toBe(initialKeys);
      expect(Object.isFrozen(customKeys)).toBe(true);
      expect(db.getCount()).toBe(NAMES_DB_COUNT + 1);
      expect(db.lookup("אברהם")).toEqual({
        found: true,
        canonical: "אברהם",
        count: 123,
        source: "custom_db",
      });
      expect(db.lookup("אברהמ")).toEqual({
        found: true,
        canonical: "אברהם",
        count: 123,
        source: "custom_db",
      });
      expect(db.lookup("שםחדשייחודי")).toEqual({
        found: true,
        canonical: "שםחדשייחודי",
        count: 7,
        source: "custom_db",
      });

      db.resetCustomDb();
      const resetKeys = db.getAllKeys();
      expect(resetKeys).not.toBe(customKeys);
      expect(Object.isFrozen(resetKeys)).toBe(true);
      expect(db.getCount()).toBe(NAMES_DB_COUNT);
      expect(db.lookup("אברהמ")).toEqual({
        found: true,
        canonical: "אברהם",
        count: 70978,
        source: "local_db",
      });
      expect(db.lookup("שםחדשייחודי").found).toBe(false);
    });

    it("enforces the 5 MB file size limit", () => {
      const res = parseCustomDbFile("דוד,100", "huge.csv", MAX_CUSTOM_DB_BYTES + 1);
      expect(res.error).toBeTruthy();
      expect(Object.keys(res.entries)).toHaveLength(0);
    });

    it("formats custom DB row-limit error messages with he-IL locale", () => {
      const localeSpy = vi.spyOn(Number.prototype, "toLocaleString");

      // CSV exceeding MAX_CUSTOM_DB_ROWS + 1 lines
      const hugeCsv = "א,1\n".repeat(MAX_CUSTOM_DB_ROWS + 2);
      const csvRes = parseCustomDbFile(hugeCsv, "huge.csv");
      expect(csvRes.error).toContain(MAX_CUSTOM_DB_ROWS.toLocaleString("he-IL"));

      // JSON array exceeding MAX_CUSTOM_DB_ROWS
      const hugeArray = `[${Array(MAX_CUSTOM_DB_ROWS + 1)
        .fill("0")
        .join(",")}]`;
      const arrRes = parseCustomDbFile(hugeArray, "huge.json");
      expect(arrRes.error).toContain(MAX_CUSTOM_DB_ROWS.toLocaleString("he-IL"));

      expect(localeSpy).toHaveBeenCalledWith("he-IL");
      expect(localeSpy).not.toHaveBeenCalledWith("en-US");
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
  });
});
