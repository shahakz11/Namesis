import { afterEach, describe, expect, it, vi } from "vitest";
import { NAMES_DB } from "@/data/namesDb";
import { loadNamesDb, loadNamesTable } from "@/data/namesMeta";
import { USA_UNISEX_NAMES } from "@/data/usaUnisexNames";
import type { Player } from "@/types";
import {
  __getBucketedPoolForTests,
  BOT_PERSONAS,
  classifyBucket,
  computeBotDelayMs,
  createBotPlayer,
  MAX_BOTS_PER_ROOM,
  pickBotGuess,
  relocalizeBotsForCountry,
} from "./bots";
import { stripBotSuffix, US_CALIBRATION } from "./calibration";
import { matchesConstraint, ROUND_CONSTRAINTS, US_ROUND_CONSTRAINTS } from "./constraints";
import { createNameDatabase } from "./database";
import {
  foldLatinForMatching,
  normalizeHebrewName,
  normalizeLatinName,
  unifyFinalLetters,
} from "./normalize";

describe("bots", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });
  it("creates up to 6 distinct Hebrew bot personas and returns null beyond capacity", () => {
    const players: Record<string, Player> = {};
    const names = new Set<string>();

    for (let i = 0; i < MAX_BOTS_PER_ROOM; i++) {
      const bot = createBotPlayer(players, "medium");
      expect(bot).not.toBeNull();
      expect(bot!.isBot).toBe(true);
      expect(bot!.botEmoji).toBeTruthy();
      expect(bot!.botTag).toBeTruthy();
      expect(names.has(bot!.nickname)).toBe(false);
      names.add(bot!.nickname);
      players[bot!.id] = bot!;
    }

    expect(BOT_PERSONAS).toHaveLength(6);
    expect(createBotPlayer(players, "medium")).toBeNull();
  });

  it("picks constraint-valid names across all 18 constraints and avoids duplicate bot picks", () => {
    const db = createNameDatabase(NAMES_DB);

    for (const constraint of ROUND_CONSTRAINTS) {
      const picked = new Set<string>();
      const pickedUnified = new Set<string>();

      for (let botIdx = 0; botIdx < 6; botIdx++) {
        const guess = pickBotGuess(constraint.id, "medium", db, picked);
        expect(
          matchesConstraint(guess, constraint.id),
          `Bot pick "${guess}" failed constraint "${constraint.id}"`,
        ).toBe(true);

        const unified = unifyFinalLetters(normalizeHebrewName(guess));
        expect(pickedUnified.has(unified)).toBe(false);
        picked.add(guess);
        pickedUnified.add(unified);
      }
    }
  });

  it("samples rarer names on hard difficulty than on easy difficulty", () => {
    const db = createNameDatabase(NAMES_DB);
    let easyTotal = 0;
    let hardTotal = 0;
    const samples = 120;

    // Deterministic LCG for reproducible hermetic test
    let seed = 42;
    const rng = (): number => {
      seed = (seed * 1664525 + 1013904223) % 4294967296;
      return seed / 4294967296;
    };

    for (let i = 0; i < samples; i++) {
      const easyPick = pickBotGuess("none", "easy", db, new Set(), rng);
      const hardPick = pickBotGuess("none", "hard", db, new Set(), rng);
      easyTotal += db.getCountForKey(easyPick) ?? 0;
      hardTotal += db.getCountForKey(hardPick) ?? 0;
    }

    const easyAvg = easyTotal / samples;
    const hardAvg = hardTotal / samples;
    expect(hardAvg).toBeLessThan(easyAvg / 3);
  });

  it("keeps computeBotDelayMs strictly below roundDurationSec even with 12+ bots", () => {
    for (const duration of [20, 30, 45]) {
      const maxAllowed = duration * 1000;
      for (const totalBots of [1, 3, 6, 12, 25]) {
        for (let idx = 0; idx < totalBots; idx++) {
          const delay = computeBotDelayMs(duration, idx, totalBots);
          expect(delay).toBeGreaterThanOrEqual(2000);
          expect(delay).toBeLessThan(maxAllowed);
        }
      }
    }
  });

  it("performs fast O(1) cached selection on large 20,000-name CBS datasets", () => {
    const letters = "אבגדהוזחטיכלמנסעפצקרשת";
    const largeEntries: Record<string, number> = {};
    let idx = 0;
    outer: for (let a = 0; a < letters.length; a++) {
      for (let b = 0; b < letters.length; b++) {
        for (let c = 0; c < letters.length; c++) {
          for (let d = 0; d < 2; d++) {
            const name = `${letters[a]}${letters[b]}${letters[c]}${letters[(a + b + c + d) % letters.length]}`;
            largeEntries[name] = ((idx * 37) % 25000) + 5;
            idx += 1;
            if (idx >= 20000) break outer;
          }
        }
      }
    }

    const largeDb = createNameDatabase(largeEntries);
    expect(largeDb.getCount()).toBe(20000);

    // Warm cache + measure 60 consecutive picks across bots
    const start = performance.now();
    const picked = new Set<string>();
    for (let i = 0; i < 60; i++) {
      const guess = pickBotGuess("starts_alef", "hard", largeDb, picked);
      expect(matchesConstraint(guess, "starts_alef")).toBe(true);
      expect(picked.has(guess)).toBe(false);
      picked.add(guess);
    }
    const elapsedMs = performance.now() - start;
    expect(elapsedMs).toBeLessThan(500);
  });

  it("keeps db.getAllKeys() stable and botPoolCache warm after remote lookupWithFallback hits", async () => {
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
    const countSpy = vi.spyOn(db, "getCountForKey");
    const constraints = ["none", "starts_alef", "len_4", "contains_shin", "ends_he"] as const;

    // Warm botPoolCache across 5 constraints
    for (const constraintId of constraints) {
      const guess = pickBotGuess(constraintId, "medium", db, new Set());
      expect(matchesConstraint(guess, constraintId)).toBe(true);
    }
    expect(countSpy.mock.calls.length).toBeGreaterThan(0);
    countSpy.mockClear();

    // Remote hit must not replace getAllKeys() or invalidate botPoolCache
    const remoteHit = await db.lookupWithFallback("זבולוני");
    expect(remoteHit).toEqual({
      found: true,
      canonical: "זבולוני",
      count: 1234,
      source: "data_gov_il",
    });
    expect(db.getAllKeys()).toBe(keysBefore);

    // Subsequent pickBotGuess calls must hit warm cache without rescanning keys
    for (const constraintId of constraints) {
      const guess = pickBotGuess(constraintId, "medium", db, new Set());
      expect(matchesConstraint(guess, constraintId)).toBe(true);
    }
    expect(countSpy).not.toHaveBeenCalled();
  });

  describe("per-country calibration profiles (US & IL)", () => {
    it("creates up to 6 distinct English US bot personas with no Hebrew labels and returns null beyond capacity", () => {
      const players: Record<string, Player> = {};
      const names = new Set<string>();
      const emojis = new Set<string>();
      const tags = new Set<string>();
      const colors = new Set<string>();

      for (let i = 0; i < US_CALIBRATION.botPersonas.length; i++) {
        const bot = createBotPlayer(players, "medium", false, "US");
        expect(bot).not.toBeNull();
        expect(bot!.isBot).toBe(true);
        expect(bot!.nickname).toMatch(/\(Bot\)$/);
        expect(bot!.nickname).not.toMatch(/[\u0590-\u05FF]/);
        expect(bot!.botTag).toBeTruthy();
        expect(bot!.botTag).not.toMatch(/[\u0590-\u05FF]/);
        expect(names.has(bot!.nickname)).toBe(false);
        expect(emojis.has(bot!.botEmoji!)).toBe(false);
        expect(tags.has(bot!.botTag!)).toBe(false);
        expect(colors.has(bot!.avatarColor!)).toBe(false);

        names.add(bot!.nickname);
        emojis.add(bot!.botEmoji!);
        tags.add(bot!.botTag!);
        colors.add(bot!.avatarColor!);
        players[bot!.id] = bot!;
      }

      expect(names.size).toBe(6);
      expect(createBotPlayer(players, "medium", false, "US")).toBeNull();
    });

    it('falls back to "James" for US and "דוד" for IL when the database is empty', () => {
      const emptyDb = createNameDatabase({});
      expect(pickBotGuess("none", "medium", emptyDb, new Set(), Math.random, "US")).toBe("James");
      expect(pickBotGuess("none", "medium", emptyDb, new Set(), Math.random, "IL")).toBe("דוד");
      expect(pickBotGuess("none", "medium", emptyDb, new Set())).toBe("דוד");
    });

    it("classifies US SSA counts across all 4 bot buckets and samples rarer names on hard vs easy", () => {
      expect(classifyBucket(5_274_520, "US")).toBe(0);
      expect(classifyBucket(100_000, "US")).toBe(0);
      expect(classifyBucket(99_999, "US")).toBe(1);
      expect(classifyBucket(15_000, "US")).toBe(1);
      expect(classifyBucket(14_999, "US")).toBe(2);
      expect(classifyBucket(2_000, "US")).toBe(2);
      expect(classifyBucket(1_999, "US")).toBe(3);
      expect(classifyBucket(5, "US")).toBe(3);

      const usEntries: Record<string, number> = {
        James: 5_274_520,
        Mary: 4_140_000,
        Olivia: 500_000,
        Caleb: 60_000,
        Maren: 25_000,
        Soren: 8_000,
        Elowen: 3_500,
        Zephyrine: 120,
        Aureliax: 15,
      };
      const usDb = createNameDatabase(usEntries, { preNormalized: true });

      let seed = 1337;
      const rng = (): number => {
        seed = (seed * 1664525 + 1013904223) % 4294967296;
        return seed / 4294967296;
      };

      let easyTotal = 0;
      let hardTotal = 0;
      const samples = 100;
      for (let i = 0; i < samples; i++) {
        const easyPick = pickBotGuess("none", "easy", usDb, new Set(), rng, "US");
        const hardPick = pickBotGuess("none", "hard", usDb, new Set(), rng, "US");
        easyTotal += usDb.getCountForKey(easyPick) ?? 0;
        hardTotal += usDb.getCountForKey(hardPick) ?? 0;
      }

      expect(hardTotal / samples).toBeLessThan(easyTotal / samples / 5);
    });

    it("keys the bot pool cache by both database instance and calibration profile", () => {
      // Name at count 20_000 is bucket 0 (common) in IL (>= 12,000)
      // but bucket 1 (medium) in US (15,000..99,999).
      // Name at count 1_000 is bucket 2 (uncommon) in IL (500..2,999)
      // but bucket 3 (rare) in US (< 2,000).
      const sharedDb = createNameDatabase(
        {
          Alpha: 20_000,
          Beta: 1_000,
        },
        { preNormalized: true },
      );

      // Force roll = 0.0 -> easy picks bucket 0; roll = 0.99 -> hard picks bucket 3
      const pickCommonRng = () => 0.0;
      const pickRareRng = () => 0.99;

      // Warm cache with IL first
      expect(pickBotGuess("none", "easy", sharedDb, new Set(), pickCommonRng, "IL")).toBe("Alpha");
      expect(pickBotGuess("none", "hard", sharedDb, new Set(), pickRareRng, "IL")).toBe("Beta");

      // Switching to US on the SAME db must re-bucket with US thresholds instead of reusing IL buckets
      const countSpy = vi.spyOn(sharedDb, "getCountForKey");
      expect(pickBotGuess("none", "hard", sharedDb, new Set(), pickRareRng, "US")).toBe("Beta");
      expect(countSpy).toHaveBeenCalled();

      // Subsequent US call hits warm US cache
      countSpy.mockClear();
      expect(pickBotGuess("none", "easy", sharedDb, new Set(), pickCommonRng, "US")).toBe("Alpha");
      expect(countSpy).not.toHaveBeenCalled();
    });
  });

  it("picks constraint-valid, non-duplicate US English names across all 18 US constraints", async () => {
    const usaRaw = await loadNamesDb("US");
    const usaDb = createNameDatabase(usaRaw, { preNormalized: true, country: "US" });

    for (const constraint of US_ROUND_CONSTRAINTS) {
      const picked = new Set<string>();
      const pickedFolded = new Set<string>();

      for (let botIdx = 0; botIdx < 6; botIdx++) {
        const guess = pickBotGuess(constraint.id, "medium", usaDb, picked, Math.random, "US");
        expect(
          matchesConstraint(guess, constraint.id, "US"),
          `US bot pick "${guess}" failed constraint "${constraint.id}"`,
        ).toBe(true);

        const folded = foldLatinForMatching(normalizeLatinName(guess));
        expect(pickedFolded.has(folded)).toBe(false);
        picked.add(guess);
        pickedFolded.add(folded);
      }
    }
  });

  it("deduplicates US variants like Mary-Ann and maryann in pickBotGuess", () => {
    const usDb = createNameDatabase(
      {
        Maryann: 4200,
        Liam: 4100,
      },
      { country: "US" },
    );

    const alreadyPicked = new Set(["Mary-Ann"]);
    const pick = pickBotGuess("none", "medium", usDb, alreadyPicked, () => 0);
    expect(pick).toBe("Liam");

    const alreadyPickedLower = new Set(["maryann"]);
    const pick2 = pickBotGuess("none", "medium", usDb, alreadyPickedLower, () => 0);
    expect(pick2).toBe("Liam");
  });

  it("builds identical matching keys and rarity buckets as a full scan across all 18 constraints and small DBs", () => {
    const classifyRef = (count: number): 0 | 1 | 2 | 3 => {
      if (count >= 12000) return 0;
      if (count >= 3000) return 1;
      if (count >= 500) return 2;
      return 3;
    };

    const assertPoolMatchesFullScan = (
      db: ReturnType<typeof createNameDatabase>,
      label: string,
    ): void => {
      const allKeys = db.getAllKeys();
      for (const constraint of ROUND_CONSTRAINTS) {
        const expectedAll =
          constraint.id === "none" ? [...allKeys] : allKeys.filter((k) => constraint.matcher(k));
        const expectedBuckets: [string[], string[], string[], string[]] = [[], [], [], []];
        for (const key of expectedAll) {
          const count = db.getCountForKey(key) ?? 5000;
          expectedBuckets[classifyRef(count)].push(key);
        }

        const actual = __getBucketedPoolForTests(db, constraint.id);
        expect(
          [...actual.all].sort(),
          `${label} "${constraint.id}" matching keys mismatch`,
        ).toEqual([...expectedAll].sort());

        for (let b = 0; b < 4; b += 1) {
          expect(
            actual.buckets[b as 0 | 1 | 2 | 3].length,
            `${label} "${constraint.id}" bucket ${b} count mismatch`,
          ).toBe(expectedBuckets[b as 0 | 1 | 2 | 3].length);
          expect(
            [...actual.buckets[b as 0 | 1 | 2 | 3]].sort(),
            `${label} "${constraint.id}" bucket ${b} keys mismatch`,
          ).toEqual([...expectedBuckets[b as 0 | 1 | 2 | 3]].sort());
        }
      }
    };

    const fullDb = createNameDatabase(NAMES_DB, { preNormalized: true });
    assertPoolMatchesFullScan(fullDb, "NAMES_DB");

    // Explicitly verify unisex pool includes medial variant "ריפ" alongside "ריף" (334 total)
    const unisexPool = __getBucketedPoolForTests(fullDb, "unisex");
    expect(unisexPool.all).toHaveLength(334);
    expect(unisexPool.all).toContain("ריף");
    expect(unisexPool.all).toContain("ריפ");

    // Small custom NameDatabase (allKeys.length <= UNISEX_CANDIDATE_KEYS.length)
    const smallDb = createNameDatabase({
      נועם: 15000,
      נועמ: 4000,
      "לי אור": 800,
      ריפ: 200,
      דוד: 25000,
      תומר: 6000,
    });
    assertPoolMatchesFullScan(smallDb, "smallDb");
    const smallUnisex = __getBucketedPoolForTests(smallDb, "unisex");
    expect([...smallUnisex.all].sort()).toEqual(["לי אור", "נועמ", "נועם", "ריפ"].sort());
  });

  it("uses the US unisex fast path with exact full-scan parity and falls back on small custom US DBs", async () => {
    const usaRaw = await loadNamesDb("US");
    const usaDb = createNameDatabase(usaRaw, { preNormalized: true, country: "US" });
    const usUnisexConstraint = US_ROUND_CONSTRAINTS.find((c) => c.id === "unisex");
    expect(usUnisexConstraint).toBeDefined();

    // Verify cold US unisex pool construction queries only USA_UNISEX_NAMES (1,443 keys) instead of all 105,957 keys
    const countSpy = vi.spyOn(usaDb, "getCountForKey");
    const actual = __getBucketedPoolForTests(usaDb, "unisex", "US");
    expect(countSpy).toHaveBeenCalledTimes(USA_UNISEX_NAMES.size);
    expect(usaDb.getAllKeys().length).toBeGreaterThan(USA_UNISEX_NAMES.size);
    countSpy.mockRestore();

    // Compare against an exhaustive full scan over US_ROUND_CONSTRAINTS
    const allKeys = usaDb.getAllKeys();
    const expectedAll = allKeys.filter((k) => usUnisexConstraint!.matcher(k));
    const expectedBuckets: [string[], string[], string[], string[]] = [[], [], [], []];
    for (const key of expectedAll) {
      const count = usaDb.getCountForKey(key) ?? US_CALIBRATION.bigBlunderThreshold;
      expectedBuckets[classifyBucket(count, "US")].push(key);
    }

    expect(actual.all).toHaveLength(1443);
    expect([...actual.all].sort()).toEqual([...expectedAll].sort());
    expect(actual.buckets.map((b) => b.length)).toEqual([45, 156, 735, 507]);
    for (let b = 0; b < 4; b += 1) {
      expect([...actual.buckets[b as 0 | 1 | 2 | 3]].sort()).toEqual(
        [...expectedBuckets[b as 0 | 1 | 2 | 3]].sort(),
      );
    }

    // Small custom US database (allKeys.length <= USA_UNISEX_NAMES.size) must fall back to full scan
    const smallUsDb = createNameDatabase(
      {
        Jordan: 250_000,
        taylor: 40_000,
        "Kelly-Ann": 5_000,
        James: 5_000_000,
        Avery: 1_200,
      },
      { preNormalized: true, country: "US" },
    );
    const smallSpy = vi.spyOn(smallUsDb, "getCountForKey");
    const smallPool = __getBucketedPoolForTests(smallUsDb, "unisex", "US");
    expect([...smallPool.all].sort()).toEqual(["Avery", "Jordan", "taylor"].sort());
    // Full scan only calls getCountForKey for matching keys (3), never USA_UNISEX_NAMES.size (1,443)
    expect(smallSpy).toHaveBeenCalledTimes(3);
    expect(smallPool.buckets.map((b) => b.length)).toEqual([1, 1, 0, 1]);

    // Large custom US database (> USA_UNISEX_NAMES.size) with sparse unisex entries skips absent keys cleanly
    const sparseEntries: Record<string, number> = {
      Jordan: 200_000,
      Riley: 5_000,
    };
    for (let i = 0; i < USA_UNISEX_NAMES.size; i += 1) {
      sparseEntries[`Zzznonunisex${i}`] = 100;
    }
    const sparseUsDb = createNameDatabase(sparseEntries, { preNormalized: true, country: "US" });
    const sparseSpy = vi.spyOn(sparseUsDb, "getCountForKey");
    const sparsePool = __getBucketedPoolForTests(sparseUsDb, "unisex", "US");
    expect(sparseSpy).toHaveBeenCalledTimes(USA_UNISEX_NAMES.size);
    expect([...sparsePool.all].sort()).toEqual(["Jordan", "Riley"]);
    expect(sparsePool.buckets.map((b) => b.length)).toEqual([1, 0, 1, 0]);
  });

  it("reads counts directly from SortedNamesTable in getBucketedPool with exact Record parity across all 18 US constraints", async () => {
    const [usaTable, usaRecord] = await Promise.all([loadNamesTable("US"), loadNamesDb("US")]);
    const tableDb = createNameDatabase(usaTable, { preNormalized: true, country: "US" });
    const recordDb = createNameDatabase(usaRecord, { preNormalized: true, country: "US" });

    const countSpy = vi.spyOn(tableDb, "getCountForKey");
    for (const constraint of US_ROUND_CONSTRAINTS) {
      if (constraint.id === "unisex") continue;
      const tablePool = __getBucketedPoolForTests(tableDb, constraint.id, "US");
      const recordPool = __getBucketedPoolForTests(recordDb, constraint.id, "US");
      expect(tablePool.all, `all mismatch for ${constraint.id}`).toEqual(recordPool.all);
      expect(tablePool.buckets, `buckets mismatch for ${constraint.id}`).toEqual(
        recordPool.buckets,
      );
    }
    // Direct Uint32Array count access avoids per-key getCountForKey lookups on none, prefix, and matcher scans
    expect(countSpy).not.toHaveBeenCalled();

    // Unisex fast path still matches Record parity
    const tableUnisex = __getBucketedPoolForTests(tableDb, "unisex", "US");
    const recordUnisex = __getBucketedPoolForTests(recordDb, "unisex", "US");
    expect(tableUnisex.all).toEqual(recordUnisex.all);
    expect(tableUnisex.buckets).toEqual(recordUnisex.buckets);
    countSpy.mockRestore();
  });

  it("falls back to full linear scan on custom SortedNamesTable keys outside A-Z", () => {
    const entries: readonly (readonly [string, number])[] = [
      ["-Aaron", 5_000],
      ["Alice", 250_000],
      ["Bob", 120_000],
      ["Quincy", 12_000],
      ["Zoe", 90_000],
      ["aaron", 40_000],
      ["quinn", 20_000],
      ["Ángel", 60_000],
      ["Ürsula", 8_000],
    ];
    const sortedEntries = [...entries].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    const customTable = {
      names: sortedEntries.map(([name]) => name),
      counts: Uint32Array.from(sortedEntries.map(([, count]) => count)),
    };
    const customRecord = Object.fromEntries(sortedEntries);

    const tableDb = createNameDatabase(customTable, { preNormalized: true, country: "US" });
    const recordDb = createNameDatabase(customRecord, { preNormalized: true, country: "US" });

    for (const constraintId of [
      "starts_a",
      "starts_j",
      "starts_m",
      "starts_s",
      "starts_c",
      "starts_rare_letter",
    ] as const) {
      const tablePool = __getBucketedPoolForTests(tableDb, constraintId, "US");
      const recordPool = __getBucketedPoolForTests(recordDb, constraintId, "US");
      expect(tablePool.all, `fallback all mismatch for ${constraintId}`).toEqual(recordPool.all);
      expect(tablePool.buckets, `fallback buckets mismatch for ${constraintId}`).toEqual(
        recordPool.buckets,
      );
    }

    // Verify lowercase, leading-separator, and diacritic keys are matched via fallback
    expect(__getBucketedPoolForTests(tableDb, "starts_a", "US").all).toEqual([
      "-Aaron",
      "Alice",
      "aaron",
      "Ángel",
    ]);
    expect(__getBucketedPoolForTests(tableDb, "starts_rare_letter", "US").all).toEqual([
      "Quincy",
      "Zoe",
      "quinn",
      "Ürsula",
    ]);
  });

  describe("UI locale decoupling for bot personas", () => {
    it("creates English (Bot) personas with zero Hebrew chars when locale is 'en' regardless of country", () => {
      for (const country of ["IL", "US"] as const) {
        const players: Record<string, Player> = {};
        for (let i = 0; i < 6; i += 1) {
          const bot = createBotPlayer(players, "medium", false, country, "en");
          expect(bot).not.toBeNull();
          expect(bot!.nickname).toMatch(/\(Bot\)$/);
          expect(bot!.nickname).not.toMatch(/[\u0590-\u05FF]/);
          expect(bot!.botTag).toBeTruthy();
          expect(bot!.botTag).not.toMatch(/[\u0590-\u05FF]/);
          players[bot!.id] = bot!;
        }
        expect(createBotPlayer(players, "medium", false, country, "en")).toBeNull();
      }
    });

    it("creates Hebrew (בוט) personas with zero Latin chars when locale is 'he' regardless of country", () => {
      for (const country of ["IL", "US"] as const) {
        const players: Record<string, Player> = {};
        for (let i = 0; i < 6; i += 1) {
          const bot = createBotPlayer(players, "medium", false, country, "he");
          expect(bot).not.toBeNull();
          expect(bot!.nickname).toMatch(/\(בוט\)$/);
          expect(bot!.nickname).not.toMatch(/[A-Za-z]/);
          expect(bot!.botTag).toBeTruthy();
          expect(bot!.botTag).not.toMatch(/[A-Za-z]/);
          players[bot!.id] = bot!;
        }
        expect(createBotPlayer(players, "medium", false, country, "he")).toBeNull();
      }
    });

    it("strips localized bot suffixes cleanly via stripBotSuffix", () => {
      expect(stripBotSuffix("Maya (Bot)", "en")).toBe("Maya");
      expect(stripBotSuffix("יעל (בוט)", "he")).toBe("יעל");
      expect(stripBotSuffix("Maya (Bot)")).toBe("Maya");
      expect(stripBotSuffix("יעל (בוט)")).toBe("יעל");
    });
  });

  describe("relocalizeBotsForCountry", () => {
    it("deterministically relocalizes IL bots to US personas and back while preserving metadata and purity", () => {
      const host: Player = {
        id: "host_1",
        nickname: "מארח",
        score: 250,
        isBot: false,
        isHost: true,
        connected: true,
        joinedMidRound: false,
        streak: 2,
        validRounds: 3,
        firstPlaceCount: 1,
        bestRarityCount: 12,
      };
      const players: Record<string, Player> = { host_1: host };
      const difficulties = ["easy", "medium", "hard"] as const;
      const botIds: string[] = [];

      for (let i = 0; i < 3; i += 1) {
        const bot = createBotPlayer(players, difficulties[i]!, false, "IL")!;
        bot.score = (i + 1) * 100;
        bot.connected = i !== 1;
        players[bot.id] = bot;
        botIds.push(bot.id);
      }

      const snapshotBefore = structuredClone(players);
      const usPlayers = relocalizeBotsForCountry(players, "US");

      // Pure: original players object and bot objects are untouched
      expect(players).toEqual(snapshotBefore);
      expect(usPlayers).not.toBe(players);
      expect(usPlayers["host_1"]).toEqual(host);

      const expectedUsNames = ["Maya (Bot)", "Noah (Bot)", "Chloe (Bot)"];
      botIds.forEach((id, idx) => {
        const bot = usPlayers[id]!;
        expect(bot.id).toBe(id);
        expect(bot.nickname).toBe(expectedUsNames[idx]);
        expect(bot.score).toBe((idx + 1) * 100);
        expect(bot.botDifficulty).toBe(difficulties[idx]);
        expect(bot.connected).toBe(idx !== 1);
        expect(bot.isBot).toBe(true);
      });

      // Round-trip US -> IL restores original Hebrew personas
      const ilPlayers = relocalizeBotsForCountry(usPlayers, "IL");
      const expectedIlNames = ["יעל (בוט)", "תומר (בוט)", "דנה (בוט)"];
      botIds.forEach((id, idx) => {
        const bot = ilPlayers[id]!;
        expect(bot.id).toBe(id);
        expect(bot.nickname).toBe(expectedIlNames[idx]);
        expect(bot.score).toBe((idx + 1) * 100);
        expect(bot.botDifficulty).toBe(difficulties[idx]);
        expect(bot.connected).toBe(idx !== 1);
      });
    });

    it("disambiguates bot nicknames against human players and caps bots at MAX_BOTS_PER_ROOM", () => {
      const players: Record<string, Player> = {
        human_collision: {
          id: "human_collision",
          nickname: "Maya (Bot)",
          score: 0,
          isBot: false,
          isHost: true,
          connected: true,
          joinedMidRound: false,
          streak: 0,
          validRounds: 0,
          firstPlaceCount: 0,
          bestRarityCount: null,
        },
      };

      // Add 7 bots (exceeding MAX_BOTS_PER_ROOM = 6)
      for (let i = 0; i < MAX_BOTS_PER_ROOM + 1; i += 1) {
        const bot = createBotPlayer(players, "medium", false, "IL");
        if (bot) {
          players[bot.id] = bot;
        } else {
          players[`extra_bot_${i}`] = {
            id: `extra_bot_${i}`,
            nickname: `Extra ${i}`,
            score: 0,
            isBot: true,
            isHost: false,
            botDifficulty: "hard",
            connected: true,
            joinedMidRound: false,
            streak: 0,
            validRounds: 0,
            firstPlaceCount: 0,
            bestRarityCount: null,
          };
        }
      }

      const relocalized = relocalizeBotsForCountry(players, "US");
      const allPlayers = Object.values(relocalized);
      const bots = allPlayers.filter((p) => p.isBot);

      expect(bots).toHaveLength(MAX_BOTS_PER_ROOM);
      expect(relocalized["human_collision"]?.nickname).toBe("Maya (Bot)");

      const nicknames = allPlayers.map((p) => p.nickname.trim().toLowerCase());
      expect(new Set(nicknames).size).toBe(allPlayers.length);
      expect(bots.some((b) => b.nickname === "Maya (Bot) 2")).toBe(true);
    });

    it("preserves explicit UI locale personas when locale is provided regardless of target country", () => {
      const players: Record<string, Player> = {};
      const bot = createBotPlayer(players, "medium", false, "IL", "en");
      expect(bot).not.toBeNull();
      players[bot!.id] = bot!;

      const keptEnglish = relocalizeBotsForCountry(players, "IL", "en");
      expect(keptEnglish[bot!.id]?.nickname).toMatch(/\(Bot\)$/);
      expect(keptEnglish[bot!.id]?.nickname).not.toMatch(/[\u0590-\u05FF]/);

      const switchedHebrew = relocalizeBotsForCountry(players, "US", "he");
      expect(switchedHebrew[bot!.id]?.nickname).toMatch(/\(בוט\)$/);
      expect(switchedHebrew[bot!.id]?.nickname).not.toMatch(/[A-Za-z]/);
    });
  });
});
