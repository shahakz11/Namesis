import { afterEach, describe, expect, it, vi } from "vitest";
import { NAMES_DB } from "@/data/namesDb";
import { loadNamesDb } from "@/data/namesMeta";
import type { Player } from "@/types";
import {
  __getBucketedPoolForTests,
  BOT_PERSONAS,
  computeBotDelayMs,
  createBotPlayer,
  MAX_BOTS_PER_ROOM,
  pickBotGuess,
} from "./bots";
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
});
