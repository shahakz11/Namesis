import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { generateDailyConstraints, hashDailySeed } from "@/engine/daily";
import {
  buildDailyArchiveMonthGrid,
  clampArchiveMonthKey,
  findNearestMonthWithUnplayedDaily,
  findNextUnplayedDailyDateKey,
  findRandomUnplayedDailyDateKey,
  getDailyArchiveMonthBounds,
  getDailyArchiveMonthKeys,
  shiftArchiveMonthKey,
} from "@/engine/dailyArchive";
import {
  DAILY_LAUNCH_DATE_KEY,
  DAILY_ROUNDS_COUNT,
  formatDailyCountdown,
  getDailyDateKey,
  getDailyPuzzleNumber,
  getDailyTimezone,
  getDailyTimezoneLabel,
  getMsUntilNextDailyReset,
  getNextDateKey,
  getPreviousDateKey,
  isValidDailyDateKey,
} from "@/engine/dailyDate";
import {
  formatDailyRarityGrid,
  formatDailyRarityGridLabel,
  RARITY_TIER_EMOJI,
  RARITY_TIER_LABEL,
  RARITY_TIER_LABELS,
} from "@/engine/dailyRarity";
import { createRoomState } from "@/engine/room";
import { extractDailyRoundOutcomes } from "@/engine/scoring";
import { computeDailyCareerStats } from "@/network/dailyStats";
import {
  recordDailyChallengeResult,
  recordSoloGameResult,
  saveDailyChallengeState,
} from "@/network/matchRecorder";
import {
  DAILY_CHALLENGE_STORAGE_KEY,
  getDailyChallengeStorageKey,
  getSoloCareerStatsStorageKey,
} from "@/network/protocol";
import {
  getDailyResultForDate,
  getEffectiveDailyStreak,
  loadDailyChallengeState,
  MAX_DAILY_HISTORY_ENTRIES,
} from "@/network/storage/dailyHistory";
import { loadSoloCareerStats } from "@/network/storage/soloStats";
import { resolveRoundMultiplier } from "@/types";
import { formatDailyShareSummary, formatShareSummary } from "@/ui/share/shareSummary";

describe("daily challenge engine", () => {
  it("computes Asia/Jerusalem date keys across winter (UTC+2) and summer DST (UTC+3) midnight rollovers", () => {
    // Winter (IST = UTC+2): 21:59:59Z is 23:59:59 in Jerusalem; 22:00:00Z is 00:00:00 next day
    expect(getDailyDateKey(new Date("2026-01-15T21:59:59Z"))).toBe("2026-01-15");
    expect(getDailyDateKey(new Date("2026-01-15T22:00:00Z"))).toBe("2026-01-16");

    // Summer (IDT = UTC+3): 20:59:59Z is 23:59:59 in Jerusalem; 21:00:00Z is 00:00:00 next day
    expect(getDailyDateKey(new Date("2026-07-15T20:59:59Z"))).toBe("2026-07-15");
    expect(getDailyDateKey(new Date("2026-07-15T21:00:00Z"))).toBe("2026-07-16");
  });

  it("computes consecutive puzzle numbers from DAILY_LAUNCH_DATE_KEY and steps calendar dates cleanly", () => {
    expect(getDailyPuzzleNumber(DAILY_LAUNCH_DATE_KEY)).toBe(1);
    expect(getDailyPuzzleNumber("2026-01-02")).toBe(2);
    expect(getDailyPuzzleNumber("2026-02-11")).toBe(42);
    // Clamps to 1 before launch epoch
    expect(getDailyPuzzleNumber("2025-12-31")).toBe(1);

    expect(getPreviousDateKey("2026-03-01")).toBe("2026-02-28");
    expect(getNextDateKey("2026-02-28")).toBe("2026-03-01");
    expect(isValidDailyDateKey("2026-02-29")).toBe(false);
    expect(isValidDailyDateKey("2028-02-29")).toBe(true);
  });

  it("computes milliseconds until next Asia/Jerusalem midnight and formats HH:MM:SS", () => {
    // 2026-01-15T21:30:00Z = 23:30:00 IST -> 30 minutes until midnight
    const msWinter = getMsUntilNextDailyReset(new Date("2026-01-15T21:30:00Z"));
    expect(msWinter).toBeGreaterThanOrEqual(29 * 60_000 + 59_000);
    expect(msWinter).toBeLessThanOrEqual(30 * 60_000 + 1_000);
    expect(formatDailyCountdown(30 * 60_000 + 5_000)).toBe("00:30:05");
    expect(formatDailyCountdown(0)).toBe("00:00:00");
    expect(formatDailyCountdown(-5000)).toBe("00:00:00");
  });

  it("generates identical 5 non-repeating constraints for the same YYYY-MM-DD date", () => {
    const first = generateDailyConstraints("2026-06-15");
    const second = generateDailyConstraints("2026-06-15");

    expect(first).toEqual(second);
    expect(first).toHaveLength(DAILY_ROUNDS_COUNT);
    expect(new Set(first).size).toBe(DAILY_ROUNDS_COUNT);
    expect(first[0]).toBe("none");
  });

  it("generates different constraint sequences across consecutive dates", () => {
    const seq1 = generateDailyConstraints("2026-06-15");
    const seq2 = generateDailyConstraints("2026-06-16");
    const seq3 = generateDailyConstraints("2026-06-17");

    expect(seq1).not.toEqual(seq2);
    expect(seq2).not.toEqual(seq3);
    expect(seq1).not.toEqual(seq3);
  });

  it("supports US Eastern timezone date keys, labels, and distinct deterministic constraints for IL vs US on the same date", () => {
    expect(getDailyTimezone("IL")).toBe("Asia/Jerusalem");
    expect(getDailyTimezone("US")).toBe("America/New_York");
    expect(getDailyTimezoneLabel("IL")).toBe("שעון ישראל");
    expect(getDailyTimezoneLabel("US")).toBe("ET (US Eastern)");
    expect(getDailyTimezoneLabel("IL", "he")).toBe("שעון ישראל");
    expect(getDailyTimezoneLabel("IL", "en")).toBe("Israel Time (IST)");
    expect(getDailyTimezoneLabel("US", "he")).toBe("שעון החוף המזרחי (ארה״ב)");
    expect(getDailyTimezoneLabel("US", "en")).toBe("ET (US Eastern)");
    expect(getDailyTimezoneLabel("IL", "en")).not.toMatch(/[\u0590-\u05FF]/);
    expect(getDailyTimezoneLabel("US", "en")).not.toMatch(/[\u0590-\u05FF]/);
    expect(getDailyTimezoneLabel("IL", "he")).not.toMatch(/[A-Za-z]/);
    expect(getDailyTimezoneLabel("US", "he")).not.toMatch(/[A-Za-z]/);

    // Winter EST (UTC-5): 04:59:59Z is 23:59:59 previous day; 05:00:00Z is 00:00:00 next day
    expect(getDailyDateKey(new Date("2026-01-16T04:59:59Z"), "US")).toBe("2026-01-15");
    expect(getDailyDateKey(new Date("2026-01-16T05:00:00Z"), "US")).toBe("2026-01-16");

    // Summer EDT (UTC-4): 03:59:59Z is 23:59:59 previous day; 04:00:00Z is 00:00:00 next day
    expect(getDailyDateKey(new Date("2026-07-16T03:59:59Z"), "US")).toBe("2026-07-15");
    expect(getDailyDateKey(new Date("2026-07-16T04:00:00Z"), "US")).toBe("2026-07-16");

    // Distinct seeds and deterministic 5-round sequences for IL vs US on the same dateKey
    expect(hashDailySeed("2026-06-15", "IL")).not.toBe(hashDailySeed("2026-06-15", "US"));
    const ilSeq = generateDailyConstraints("2026-06-15", "IL");
    const usSeq1 = generateDailyConstraints("2026-06-15", "US");
    const usSeq2 = generateDailyConstraints("2026-06-15", "US");
    expect(usSeq1).toEqual(usSeq2);
    expect(usSeq1).toHaveLength(DAILY_ROUNDS_COUNT);
    expect(new Set(usSeq1).size).toBe(DAILY_ROUNDS_COUNT);
    expect(usSeq1[0]).toBe("none");
    expect(ilSeq).not.toEqual(usSeq1);
  });

  it("generates deterministic 5-round non-repeating US daily constraints", () => {
    const first = generateDailyConstraints("2026-06-15", "US");
    const second = generateDailyConstraints("2026-06-15", "US");

    expect(first).toEqual(second);
    expect(first).toHaveLength(DAILY_ROUNDS_COUNT);
    expect(new Set(first).size).toBe(DAILY_ROUNDS_COUNT);
    expect(first[0]).toBe("none");
    for (const id of first.slice(1)) {
      expect(id).not.toBe("starts_alef");
    }
  });

  it("caches per-timezone day windows so steady-state ticks invoke zero formatToParts() calls", () => {
    const formatSpy = vi.spyOn(Intl.DateTimeFormat.prototype, "formatToParts");
    try {
      const ilStartMs = Date.parse("2026-08-10T10:00:00.000Z"); // 13:00:00 IDT (UTC+3)
      expect(getDailyDateKey(ilStartMs, "IL")).toBe("2026-08-10");
      expect(getMsUntilNextDailyReset(ilStartMs, "IL")).toBe(11 * 3_600_000);
      const coldCalls = formatSpy.mock.calls.length;
      expect(coldCalls).toBeGreaterThan(0);
      expect(coldCalls).toBeLessThanOrEqual(60);

      formatSpy.mockClear();
      for (let i = 1; i <= 1_000; i += 1) {
        const tickMs = ilStartMs + i * 1_000;
        expect(getDailyDateKey(tickMs, "IL")).toBe("2026-08-10");
        expect(getMsUntilNextDailyReset(tickMs, "IL")).toBe(11 * 3_600_000 - i * 1_000);
      }
      expect(formatSpy).not.toHaveBeenCalled();

      // US timezone caches independently without evicting IL
      const usStartMs = Date.parse("2026-08-10T15:00:00.000Z"); // 11:00:00 EDT (UTC-4)
      expect(getDailyDateKey(usStartMs, "US")).toBe("2026-08-10");
      expect(getMsUntilNextDailyReset(usStartMs, "US")).toBe(13 * 3_600_000);

      formatSpy.mockClear();
      expect(getDailyDateKey(ilStartMs + 5_000, "IL")).toBe("2026-08-10");
      expect(getMsUntilNextDailyReset(ilStartMs + 5_000, "IL")).toBe(11 * 3_600_000 - 5_000);
      expect(getDailyDateKey(usStartMs + 5_000, "US")).toBe("2026-08-10");
      expect(getMsUntilNextDailyReset(usStartMs + 5_000, "US")).toBe(13 * 3_600_000 - 5_000);
      expect(formatSpy).not.toHaveBeenCalled();
    } finally {
      formatSpy.mockRestore();
    }
  });

  it("refreshes the cached window on midnight rollover, backwards clock jumps, and archive date lookups", () => {
    // 2026-08-10T20:59:59.000Z = 2026-08-10 23:59:59 IDT
    const beforeMidnight = Date.parse("2026-08-10T20:59:59.000Z");
    expect(getDailyDateKey(beforeMidnight, "IL")).toBe("2026-08-10");
    expect(getMsUntilNextDailyReset(beforeMidnight, "IL")).toBe(1_000);

    // Exact midnight rollover: 2026-08-10T21:00:00.000Z = 2026-08-11 00:00:00 IDT
    const atMidnight = beforeMidnight + 1_000;
    expect(getDailyDateKey(atMidnight, "IL")).toBe("2026-08-11");
    expect(getMsUntilNextDailyReset(atMidnight, "IL")).toBe(24 * 3_600_000);

    // Backwards clock jump 1ms before midnight
    const backBeforeMidnight = atMidnight - 1;
    expect(getDailyDateKey(backBeforeMidnight, "IL")).toBe("2026-08-10");
    expect(getMsUntilNextDailyReset(backBeforeMidnight, "IL")).toBe(1);

    // Archive lookup refreshes cache and jumping back to modern date refreshes again
    expect(getDailyDateKey(Date.parse("2026-02-01T12:00:00.000Z"), "IL")).toBe("2026-02-01");
    expect(getDailyDateKey(Date.parse("2026-08-11T05:00:00.000Z"), "IL")).toBe("2026-08-11");
  });

  it("preserves exact 23-hour spring-forward and 25-hour fall-back DST day windows in IL and US", () => {
    // Asia/Jerusalem spring-forward: 2026-03-27 (02:00 IST -> 03:00 IDT) is 23 hours
    const ilSpringStart = Date.parse("2026-03-26T22:00:00.000Z");
    expect(getDailyDateKey(ilSpringStart, "IL")).toBe("2026-03-27");
    expect(getMsUntilNextDailyReset(ilSpringStart, "IL")).toBe(23 * 3_600_000);
    expect(getDailyDateKey(Date.parse("2026-03-27T20:59:59.000Z"), "IL")).toBe("2026-03-27");
    expect(getMsUntilNextDailyReset(Date.parse("2026-03-27T20:59:59.000Z"), "IL")).toBe(1_000);
    expect(getDailyDateKey(Date.parse("2026-03-27T21:00:00.000Z"), "IL")).toBe("2026-03-28");

    // Asia/Jerusalem fall-back: 2026-10-25 (02:00 IDT -> 01:00 IST) is 25 hours
    const ilFallStart = Date.parse("2026-10-24T21:00:00.000Z");
    expect(getDailyDateKey(ilFallStart, "IL")).toBe("2026-10-25");
    expect(getMsUntilNextDailyReset(ilFallStart, "IL")).toBe(25 * 3_600_000);
    expect(getDailyDateKey(Date.parse("2026-10-25T21:59:59.000Z"), "IL")).toBe("2026-10-25");
    expect(getMsUntilNextDailyReset(Date.parse("2026-10-25T21:59:59.000Z"), "IL")).toBe(1_000);
    expect(getDailyDateKey(Date.parse("2026-10-25T22:00:00.000Z"), "IL")).toBe("2026-10-26");

    // America/New_York spring-forward: 2026-03-08 (02:00 EST -> 03:00 EDT) is 23 hours
    const usSpringStart = Date.parse("2026-03-08T05:00:00.000Z");
    expect(getDailyDateKey(usSpringStart, "US")).toBe("2026-03-08");
    expect(getMsUntilNextDailyReset(usSpringStart, "US")).toBe(23 * 3_600_000);
    expect(getDailyDateKey(Date.parse("2026-03-09T04:00:00.000Z"), "US")).toBe("2026-03-09");

    // America/New_York fall-back: 2026-11-01 (02:00 EDT -> 01:00 EST) is 25 hours
    const usFallStart = Date.parse("2026-11-01T04:00:00.000Z");
    expect(getDailyDateKey(usFallStart, "US")).toBe("2026-11-01");
    expect(getMsUntilNextDailyReset(usFallStart, "US")).toBe(25 * 3_600_000);
    expect(getDailyDateKey(Date.parse("2026-11-02T05:00:00.000Z"), "US")).toBe("2026-11-02");
  });
});

describe("daily challenge spoiler-free share summary", () => {
  it("formats Namesis #N with 5 rarity tier emojis, total score, streak, clean URL, and zero literal player answers", () => {
    const room = createRoomState("DAILY", { roundsCount: 5 });
    room.players["host_DAILY"] = {
      id: "host_DAILY",
      nickname: "שחקן",
      score: 410,
      isBot: false,
      isHost: true,
      connected: true,
      joinedMidRound: false,
      streak: 2,
      validRounds: 4,
      firstPlaceCount: 3,
      bestRarityCount: 12,
    };
    room.roundResults = {
      1: [
        {
          playerId: "host_DAILY",
          nickname: "שחקן",
          submittedName: "אחיתופל",
          canonicalName: "אחיתופל",
          count: 12,
          status: "valid",
          rank: 1,
          basePoints: 100,
          points: 120,
          rarityBonus: 20,
          rarityTier: "legendary",
          rarityPct: 95,
          source: "local_db",
        },
      ],
      2: [
        {
          playerId: "host_DAILY",
          nickname: "שחקן",
          submittedName: "אלישבע",
          canonicalName: "אלישבע",
          count: 250,
          status: "valid",
          rank: 1,
          basePoints: 100,
          points: 100,
          rarityBonus: 0,
          rarityTier: "very_rare",
          rarityPct: 75,
          source: "local_db",
        },
      ],
      3: [
        {
          playerId: "host_DAILY",
          nickname: "שחקן",
          submittedName: "איתן",
          canonicalName: "איתן",
          count: 1_200,
          status: "valid",
          rank: 2,
          basePoints: 70,
          points: 70,
          rarityBonus: 0,
          rarityTier: "rare",
          rarityPct: 60,
          source: "local_db",
        },
      ],
      4: [
        {
          playerId: "host_DAILY",
          nickname: "שחקן",
          submittedName: "נועה",
          canonicalName: "נועה",
          count: 8_000,
          status: "valid",
          rank: 2,
          basePoints: 70,
          points: 70,
          rarityBonus: 0,
          rarityTier: "familiar",
          rarityPct: 35,
          source: "local_db",
        },
      ],
      5: [
        {
          playerId: "host_DAILY",
          nickname: "שחקן",
          submittedName: "דוד",
          canonicalName: "דוד",
          count: 50_000,
          status: "duplicate",
          rank: null,
          basePoints: 0,
          points: 0,
          rarityBonus: 0,
          rarityTier: "mainstream",
          rarityPct: 10,
          source: "local_db",
        },
      ],
    };

    const outcomes = extractDailyRoundOutcomes(room, "host_DAILY", 5);
    expect(outcomes).toEqual(["legendary", "very_rare", "rare", "familiar", "miss"]);
    expect(formatDailyRarityGrid(outcomes)).toBe(
      `${RARITY_TIER_EMOJI.legendary}${RARITY_TIER_EMOJI.very_rare}${RARITY_TIER_EMOJI.rare}${RARITY_TIER_EMOJI.familiar}${RARITY_TIER_EMOJI.miss}`,
    );

    const text = formatShareSummary(room, "https://namesis.app/?room=ABCDE#podium", {
      soloMode: true,
      soloPlayerId: "host_DAILY",
      dailyChallenge: {
        puzzleNumber: 42,
        streak: 4,
      },
    });

    expect(text).toContain("Namesis #42");
    expect(text).toContain("🟪🟨🟩🟦⬛");
    expect(text).toContain("410 נק׳");
    expect(text).toContain("רצף 4 ימים");
    expect(text).toContain("https://namesis.app/");
    expect(text).not.toContain("?room=");
    expect(text).not.toContain("#podium");

    // Zero spoiler guarantee: none of the submitted Hebrew names appear in share text
    for (const secretName of ["אחיתופל", "אלישבע", "איתן", "נועה", "דוד"]) {
      expect(text).not.toContain(secretName);
    }

    const standalone = formatDailyShareSummary({
      puzzleNumber: 1,
      score: 300,
      streak: 1,
      rounds: ["legendary", "very_rare", "rare", "familiar", "mainstream"],
      shareUrl: "https://namesis.app/",
    });
    expect(standalone).toContain("Namesis #1");
    expect(standalone).toContain("🟪🟨🟩🟦⬜");
    expect(standalone).toContain("רצף יום 1");
  });

  it("formats archive-aware Daily share summaries for isArchive true and false in English and Hebrew", () => {
    const baseInput = {
      puzzleNumber: 362,
      score: 215,
      streak: 5,
      rounds: ["familiar", "familiar", "very_rare", "rare", "rare"] as const,
      shareUrl: "https://namesis.app/?daily=2026-12-28&c=US&target=215",
    };

    const todayEn = formatDailyShareSummary({ ...baseInput, isArchive: false }, "US", "en");
    expect(todayEn).toContain("Namesis #362 📅");
    expect(todayEn).toContain("🏆 215 pts");
    expect(todayEn).toContain("🔥 5-day streak");
    expect(todayEn).toContain("Try to beat today's Daily Challenge:");
    expect(todayEn).toContain("https://namesis.app/?daily=2026-12-28&c=US&target=215");

    const archiveEn = formatDailyShareSummary({ ...baseInput, isArchive: true }, "US", "en");
    expect(archiveEn).toContain("Namesis #362 📅");
    expect(archiveEn).toContain("🏆 215 pts");
    expect(archiveEn).not.toContain("streak");
    expect(archiveEn).not.toContain("🔥");
    expect(archiveEn).not.toContain("today's Daily Challenge");
    expect(archiveEn).toContain("Try to beat this archived Daily Challenge:");
    expect(archiveEn).toContain("https://namesis.app/?daily=2026-12-28&c=US&target=215");

    const todayHe = formatDailyShareSummary({ ...baseInput, isArchive: false }, "IL", "he");
    expect(todayHe).toContain("Namesis #362 📅");
    expect(todayHe).toContain("🏆 215 נק׳");
    expect(todayHe).toContain("🔥 רצף 5 ימים");
    expect(todayHe).toContain("נסו לנצח את האתגר היומי:");

    const archiveHe = formatDailyShareSummary({ ...baseInput, isArchive: true }, "IL", "he");
    expect(archiveHe).toContain("Namesis #362 📅");
    expect(archiveHe).toContain("🏆 215 נק׳");
    expect(archiveHe).not.toContain("רצף");
    expect(archiveHe).not.toContain("🔥");
    expect(archiveHe).not.toContain("האתגר היומי:");
    expect(archiveHe).toContain("נסו לנצח את אתגר הארכיון הזה:");
    // US daily URL shared in Hebrew appends &lang=he
    expect(todayHe.trim().split("\n").pop()).toBe(
      "https://namesis.app/?daily=2026-12-28&c=US&target=215&lang=he",
    );

    // IL daily URL shared in English appends &lang=en, while Hebrew omits lang
    const ilBaseInput = {
      ...baseInput,
      shareUrl: "https://namesis.app/?daily=2026-12-28&c=IL&target=215",
    };
    const ilEn = formatDailyShareSummary(ilBaseInput, "IL", "en");
    expect(ilEn.trim().split("\n").pop()).toBe(
      "https://namesis.app/?daily=2026-12-28&c=IL&target=215&lang=en",
    );
    const ilHe = formatDailyShareSummary(ilBaseInput, "IL", "he");
    expect(ilHe.trim().split("\n").pop()).toBe(
      "https://namesis.app/?daily=2026-12-28&c=IL&target=215",
    );
  });

  it("formats emoji-free Hebrew rarity grid labels for all outcomes, custom prefixes, and empty rounds", () => {
    expect(RARITY_TIER_LABEL).toEqual({
      legendary: "אגדי",
      very_rare: "נדיר מאוד",
      rare: "נדיר",
      familiar: "מוכר",
      mainstream: "נפוץ",
      miss: "החמצה",
    });

    const allOutcomes = formatDailyRarityGridLabel([
      "legendary",
      "very_rare",
      "rare",
      "familiar",
      "mainstream",
      "miss",
    ]);
    expect(allOutcomes).toBe(
      "טבלת נדירות: סיבוב 1 אגדי, סיבוב 2 נדיר מאוד, סיבוב 3 נדיר, סיבוב 4 מוכר, סיבוב 5 נפוץ, סיבוב 6 החמצה",
    );
    for (const emoji of Object.values(RARITY_TIER_EMOJI)) {
      expect(allOutcomes).not.toContain(emoji);
    }

    expect(
      formatDailyRarityGridLabel(["legendary", "miss"], {
        prefix: "טבלת נדירות ללא ספוילרים",
      }),
    ).toBe("טבלת נדירות ללא ספוילרים: סיבוב 1 אגדי, סיבוב 2 החמצה");

    expect(formatDailyRarityGridLabel([])).toBe("טבלת נדירות: ללא סיבובים");
    expect(formatDailyRarityGridLabel([], { prefix: "   " })).toBe("טבלת נדירות: ללא סיבובים");
  });

  it("formats emoji-free English and Hebrew rarity grid labels via RARITY_TIER_LABELS and options.locale", () => {
    expect(RARITY_TIER_LABELS.he).toEqual(RARITY_TIER_LABEL);
    expect(RARITY_TIER_LABELS.en).toEqual({
      legendary: "Legendary",
      very_rare: "Very Rare",
      rare: "Rare",
      familiar: "Familiar",
      mainstream: "Common",
      miss: "Miss",
    });

    const allOutcomesEn = formatDailyRarityGridLabel(
      ["legendary", "very_rare", "rare", "familiar", "mainstream", "miss"],
      { locale: "en" },
    );
    expect(allOutcomesEn).toBe(
      "Rarity grid: Round 1 Legendary, Round 2 Very Rare, Round 3 Rare, Round 4 Familiar, Round 5 Common, Round 6 Miss",
    );
    expect(allOutcomesEn).not.toMatch(/[\u0590-\u05FF]/);
    for (const emoji of Object.values(RARITY_TIER_EMOJI)) {
      expect(allOutcomesEn).not.toContain(emoji);
    }

    expect(
      formatDailyRarityGridLabel(["legendary", "miss"], {
        prefix: "Spoiler-free rarity grid",
        locale: "en",
      }),
    ).toBe("Spoiler-free rarity grid: Round 1 Legendary, Round 2 Miss");

    expect(formatDailyRarityGridLabel([], { locale: "en" })).toBe("Rarity grid: No rounds");
    expect(formatDailyRarityGridLabel([], { prefix: "   ", locale: "en" })).toBe(
      "Rarity grid: No rounds",
    );
    expect(formatDailyRarityGridLabel(["rare"], { locale: "he" })).toBe(
      "טבלת נדירות: סיבוב 1 נדיר",
    );
  });
});

describe("daily challenge persistence & calendar streaks", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    localStorage.clear();
  });

  it("locks one play per day, increments consecutive calendar streaks, resets after a missed day, and stays isolated from SoloCareerStats", () => {
    // Seed existing SoloCareerStats v1 to verify isolation
    recordSoloGameResult({ won: true, score: 350, rarestName: { name: "אחיתופל", count: 12 } });
    const soloBefore = localStorage.getItem(getSoloCareerStatsStorageKey("IL"));

    // Day 1: 2026-05-10
    const day1Now = Date.parse("2026-05-10T12:00:00Z");
    const day1 = recordDailyChallengeResult(
      {
        dateKey: "2026-05-10",
        puzzleNumber: 130,
        score: 380,
        rank: 1,
        rounds: ["legendary", "very_rare", "rare", "familiar", "mainstream"],
      },
      day1Now,
    );
    expect(day1.alreadyCompleted).toBe(false);
    expect(day1.state.currentStreak).toBe(1);
    expect(day1.state.bestStreak).toBe(1);
    expect(localStorage.getItem(getDailyChallengeStorageKey("IL"))).toBeTruthy();

    // Duplicate attempt on same day is locked and does not mutate score or streak
    const dup = recordDailyChallengeResult(
      {
        dateKey: "2026-05-10",
        puzzleNumber: 130,
        score: 500,
        rank: 1,
        rounds: ["legendary", "legendary", "legendary", "legendary", "legendary"],
      },
      day1Now + 60_000,
    );
    expect(dup.alreadyCompleted).toBe(true);
    expect(dup.result.score).toBe(380);
    expect(dup.state.currentStreak).toBe(1);

    // Day 2 (consecutive): 2026-05-11 -> streak increments to 2
    const day2 = recordDailyChallengeResult(
      {
        dateKey: "2026-05-11",
        puzzleNumber: 131,
        score: 420,
        rank: 1,
        rounds: ["legendary", "legendary", "very_rare", "rare", "familiar"],
      },
      Date.parse("2026-05-11T12:00:00Z"),
    );
    expect(day2.alreadyCompleted).toBe(false);
    expect(day2.state.currentStreak).toBe(2);
    expect(day2.state.bestStreak).toBe(2);

    // Effective streak on 2026-05-12 (before playing today) is still 2
    const loaded = loadDailyChallengeState();
    expect(getEffectiveDailyStreak(loaded, "2026-05-12")).toBe(2);
    expect(getDailyResultForDate(loaded, "2026-05-11")?.score).toBe(420);
    expect(getDailyResultForDate(loaded, "2026-05-12")).toBeNull();

    // Effective streak after missing 2026-05-12 (now on 2026-05-13) drops to 0
    expect(getEffectiveDailyStreak(loaded, "2026-05-13")).toBe(0);

    // Completing on 2026-05-13 after a missed day resets streak to 1 while preserving bestStreak = 2
    const day4 = recordDailyChallengeResult(
      {
        dateKey: "2026-05-13",
        puzzleNumber: 133,
        score: 290,
        rank: 2,
        rounds: ["rare", "rare", "familiar", "mainstream", "miss"],
      },
      Date.parse("2026-05-13T12:00:00Z"),
    );
    expect(day4.state.currentStreak).toBe(1);
    expect(day4.state.bestStreak).toBe(2);

    // SoloCareerStats schema v1 remains completely untouched
    expect(localStorage.getItem(getSoloCareerStatsStorageKey("IL"))).toBe(soloBefore);
    expect(loadSoloCareerStats()?.version).toBe(1);
    expect(loadSoloCareerStats()?.gamesPlayed).toBe(1);
  });

  it("isolates IL and US daily histories/streaks and automatically migrates legacy v1 Israel daily storage", () => {
    // Seed legacy unscoped v1 daily payload
    const legacyPayload = {
      version: 1,
      currentStreak: 3,
      bestStreak: 5,
      lastCompletedDateKey: "2026-05-10",
      history: {
        "2026-05-10": {
          dateKey: "2026-05-10",
          puzzleNumber: 130,
          score: 410,
          rank: 1,
          rounds: ["legendary", "rare", "rare", "familiar", "mainstream"],
          completedAt: 1_700_000_000_000,
        },
      },
      updatedAt: 1_700_000_000_000,
    };
    localStorage.setItem(DAILY_CHALLENGE_STORAGE_KEY, JSON.stringify(legacyPayload));

    // First read for IL migrates legacy payload into namespaced IL key
    const ilState = loadDailyChallengeState(undefined, "IL");
    expect(ilState.currentStreak).toBe(3);
    expect(ilState.bestStreak).toBe(5);
    expect(getDailyResultForDate(ilState, "2026-05-10")?.score).toBe(410);
    expect(localStorage.getItem(getDailyChallengeStorageKey("IL"))).toBeTruthy();
    expect(localStorage.getItem(DAILY_CHALLENGE_STORAGE_KEY)).toBeNull();

    // US namespace starts completely empty and does not inherit IL data
    const usInitial = loadDailyChallengeState(undefined, "US");
    expect(usInitial.currentStreak).toBe(0);
    expect(getDailyResultForDate(usInitial, "2026-05-10")).toBeNull();

    // Completing a US daily on the same date does not touch IL state
    const usRecorded = recordDailyChallengeResult(
      {
        dateKey: "2026-05-10",
        puzzleNumber: 130,
        score: 275,
        rank: 2,
        rounds: ["rare", "familiar", "mainstream", "miss", "rare"],
      },
      Date.parse("2026-05-10T16:00:00Z"),
      "US",
    );
    expect(usRecorded.alreadyCompleted).toBe(false);
    expect(usRecorded.state.currentStreak).toBe(1);

    const ilAfter = loadDailyChallengeState(undefined, "IL");
    expect(ilAfter.currentStreak).toBe(3);
    expect(ilAfter.bestStreak).toBe(5);
    expect(getDailyResultForDate(ilAfter, "2026-05-10")?.score).toBe(410);
  });

  it("computes monthly calendar bounds, month lists, leading blanks, leap years, and launch clamping", () => {
    expect(getDailyArchiveMonthBounds("2025-12-31")).toBeNull();
    expect(getDailyArchiveMonthBounds("invalid")).toBeNull();
    expect(getDailyArchiveMonthBounds("2026-12-30")).toEqual({
      minMonthKey: "2026-01",
      maxMonthKey: "2026-12",
    });

    const monthKeys = getDailyArchiveMonthKeys("2026-12-30");
    expect(monthKeys).toHaveLength(12);
    expect(monthKeys[0]).toBe("2026-12");
    expect(monthKeys[monthKeys.length - 1]).toBe("2026-01");

    expect(shiftArchiveMonthKey("2026-01", -1)).toBe("2025-12");
    expect(shiftArchiveMonthKey("2026-12", 1)).toBe("2027-01");
    expect(clampArchiveMonthKey("2025-06", "2026-12-30")).toBe("2026-01");
    expect(clampArchiveMonthKey("2027-03", "2026-12-30")).toBe("2026-12");

    // December 2026: Dec 1, 2026 is Tuesday (leadingBlankSlots = 2), Dec 31 is out of range when today is Dec 30
    const decGrid = buildDailyArchiveMonthGrid("2026-12", "2026-12-30");
    expect(decGrid).not.toBeNull();
    expect(decGrid?.leadingBlankSlots).toBe(2);
    expect(decGrid?.daysInMonth).toBe(31);
    expect(decGrid?.validDateKeys).toHaveLength(30);
    expect(decGrid?.hasPrevMonth).toBe(true);
    expect(decGrid?.hasNextMonth).toBe(false);
    expect(decGrid?.prevMonthKey).toBe("2026-11");
    expect(decGrid?.nextMonthKey).toBeNull();
    expect(decGrid?.days[29]?.isToday).toBe(true);
    expect(decGrid?.days[30]?.inRange).toBe(false);
    expect(decGrid?.days[30]?.puzzleNumber).toBeNull();

    // Launch month clamping: Jan 2026 disables previous month
    const janGrid = buildDailyArchiveMonthGrid("2026-01", "2026-12-30");
    expect(janGrid?.hasPrevMonth).toBe(false);
    expect(janGrid?.hasNextMonth).toBe(true);
    expect(janGrid?.leadingBlankSlots).toBe(4); // Jan 1, 2026 is Thursday
    expect(janGrid?.days[0]?.puzzleNumber).toBe(1);

    // Leap year February 2028 has 29 days
    const leapFebGrid = buildDailyArchiveMonthGrid("2028-02", "2028-03-10");
    expect(leapFebGrid?.daysInMonth).toBe(29);
    expect(leapFebGrid?.validDateKeys).toHaveLength(29);
  });

  it("retains more than 90 daily history entries across reload and handles QuotaExceededError safely", () => {
    expect(MAX_DAILY_HISTORY_ENTRIES).toBeGreaterThanOrEqual(3650);

    let cursor = DAILY_LAUNCH_DATE_KEY;
    const totalEntries = 120;
    for (let i = 0; i < totalEntries; i += 1) {
      recordDailyChallengeResult(
        {
          dateKey: cursor,
          puzzleNumber: getDailyPuzzleNumber(cursor),
          score: 300 + (i % 5) * 20,
          rank: i % 2 === 0 ? 1 : 2,
          rounds: ["legendary", "very_rare", "rare", "familiar", "mainstream"],
        },
        Date.parse("2026-12-30T12:00:00Z"),
        "IL",
      );
      cursor = getNextDateKey(cursor);
    }

    const reloaded = loadDailyChallengeState(Date.parse("2026-12-30T12:00:00Z"), "IL");
    expect(Object.keys(reloaded.history)).toHaveLength(totalEntries);
    expect(getDailyResultForDate(reloaded, DAILY_LAUNCH_DATE_KEY)).not.toBeNull();

    const stats = computeDailyCareerStats(reloaded, "2026-12-30");
    expect(stats.played).toBe(totalEntries);
    expect(stats.wins).toBe(60);

    // QuotaExceededError fallback progressively prunes oldest entries until write succeeds
    const quotaErr = new DOMException("Storage quota exceeded", "QuotaExceededError");
    const originalSetItem = Storage.prototype.setItem;
    let attempts = 0;
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
      this: Storage,
      key: string,
      value: string,
    ) {
      attempts += 1;
      if (value.length > 6000) {
        throw quotaErr;
      }
      return originalSetItem.call(this, key, value);
    });

    expect(() => saveDailyChallengeState(reloaded, "IL")).not.toThrow();
    expect(attempts).toBeGreaterThan(1);
    const afterQuota = loadDailyChallengeState(Date.parse("2026-12-30T12:00:00Z"), "IL");
    const retainedKeys = Object.keys(afterQuota.history).sort();
    expect(retainedKeys.length).toBeGreaterThan(0);
    expect(retainedKeys.length).toBeLessThan(totalEntries);
    // Most recent entry is preserved during quota pruning
    expect(retainedKeys[retainedKeys.length - 1]).toBe(getPreviousDateKey(cursor));
  });

  it("persists archive completions into history and career stats without mutating live streaks", () => {
    // Establish a 2-day live streak on 2026-05-10 and 2026-05-11
    recordDailyChallengeResult(
      {
        dateKey: "2026-05-10",
        puzzleNumber: getDailyPuzzleNumber("2026-05-10"),
        score: 360,
        rank: 1,
        rounds: ["legendary", "very_rare", "rare", "familiar", "mainstream"],
      },
      Date.parse("2026-05-10T12:00:00Z"),
      "IL",
    );
    const liveDay2 = recordDailyChallengeResult(
      {
        dateKey: "2026-05-11",
        puzzleNumber: getDailyPuzzleNumber("2026-05-11"),
        score: 420,
        rank: 1,
        rounds: ["legendary", "legendary", "rare", "familiar", "miss"],
      },
      Date.parse("2026-05-11T12:00:00Z"),
      "IL",
    );
    expect(liveDay2.state.currentStreak).toBe(2);
    expect(liveDay2.state.bestStreak).toBe(2);
    expect(liveDay2.state.lastCompletedDateKey).toBe("2026-05-11");

    // Now on 2026-05-12, play a missed archive puzzle from 2026-05-05
    const archiveNow = Date.parse("2026-05-12T12:00:00Z");
    const archivePlay = recordDailyChallengeResult(
      {
        dateKey: "2026-05-05",
        puzzleNumber: getDailyPuzzleNumber("2026-05-05"),
        score: 300,
        rank: 2,
        rounds: ["very_rare", "rare", "familiar", "mainstream", "miss"],
      },
      archiveNow,
      "IL",
    );

    expect(archivePlay.alreadyCompleted).toBe(false);
    expect(getDailyResultForDate(archivePlay.state, "2026-05-05")?.score).toBe(300);
    // Streak fields must remain completely untouched
    expect(archivePlay.state.currentStreak).toBe(2);
    expect(archivePlay.state.bestStreak).toBe(2);
    expect(archivePlay.state.lastCompletedDateKey).toBe("2026-05-11");

    // Re-attempting the same archive date is locked
    const archiveDup = recordDailyChallengeResult(
      {
        dateKey: "2026-05-05",
        puzzleNumber: getDailyPuzzleNumber("2026-05-05"),
        score: 500,
        rank: 1,
        rounds: ["legendary", "legendary", "legendary", "legendary", "legendary"],
      },
      archiveNow + 10_000,
      "IL",
    );
    expect(archiveDup.alreadyCompleted).toBe(true);
    expect(archiveDup.result.score).toBe(300);

    // Career stats reflect all 3 completed puzzles including the archive play
    const stats = computeDailyCareerStats(archivePlay.state, "2026-05-12");
    expect(stats.played).toBe(3);
    expect(stats.wins).toBe(2);
    expect(stats.winRate).toBe(67);
    expect(stats.averageScore).toBe(360);
    expect(stats.bestScore).toBe(420);
    expect(stats.currentStreak).toBe(2);
    expect(stats.bestStreak).toBe(2);
    expect(stats.totalRounds).toBe(15);
    expect(stats.rarityCounts).toEqual({
      legendary: 3,
      very_rare: 2,
      rare: 3,
      familiar: 3,
      mainstream: 2,
      miss: 2,
    });
  });

  it("computes zeroed career stats for empty daily storage", () => {
    const empty = loadDailyChallengeState(Date.parse("2026-05-12T12:00:00Z"), "US");
    const stats = computeDailyCareerStats(empty, "2026-05-12");
    expect(stats).toEqual({
      played: 0,
      wins: 0,
      winRate: 0,
      averageScore: 0,
      bestScore: 0,
      currentStreak: 0,
      bestStreak: 0,
      totalRounds: 0,
      rarityCounts: {
        legendary: 0,
        very_rare: 0,
        rare: 0,
        familiar: 0,
        mainstream: 0,
        miss: 0,
      },
    });
  });

  it("keeps Daily Challenge rooms strictly 1x across all 5 rounds while standard rooms double only the final round", () => {
    const standardRoom = createRoomState("STD01", { roundsCount: 5 });
    expect(standardRoom.settings.finalRoundMultiplier).toBe(true);
    expect(resolveRoundMultiplier({ round: 1, settings: standardRoom.settings })).toBe(1);
    expect(resolveRoundMultiplier({ round: 4, settings: standardRoom.settings })).toBe(1);
    expect(resolveRoundMultiplier({ round: 5, settings: standardRoom.settings })).toBe(2);

    // Backward compatibility: omitted finalRoundMultiplier defaults to true in standard rooms
    const legacySettings = { ...standardRoom.settings };
    delete legacySettings.finalRoundMultiplier;
    expect(resolveRoundMultiplier({ round: 5, settings: legacySettings })).toBe(2);

    // Disabled explicitly
    const classicFlatRoom = createRoomState("FLAT1", {
      roundsCount: 5,
      finalRoundMultiplier: false,
    });
    expect(resolveRoundMultiplier({ round: 5, settings: classicFlatRoom.settings })).toBe(1);

    // Single-round guard (roundsCount < 2 never doubles)
    expect(
      resolveRoundMultiplier({
        round: 1,
        settings: { ...standardRoom.settings, roundsCount: 1 as unknown as 3 },
      }),
    ).toBe(1);

    // Daily Challenge rooms explicitly disable finalRoundMultiplier AND dailyChallenge option forces 1x
    const dailyRoom = createRoomState("DLY01", {
      roundsCount: DAILY_ROUNDS_COUNT,
      finalRoundMultiplier: false,
    });
    expect(dailyRoom.settings.finalRoundMultiplier).toBe(false);
    for (let round = 1; round <= DAILY_ROUNDS_COUNT; round += 1) {
      expect(
        resolveRoundMultiplier({ round, settings: dailyRoom.settings }, { dailyChallenge: true }),
      ).toBe(1);
      // Even if a daily session somehow had finalRoundMultiplier: true, dailyChallenge guard forces 1x
      expect(
        resolveRoundMultiplier(
          { round, settings: standardRoom.settings },
          { dailyChallenge: true },
        ),
      ).toBe(1);
    }
  });
});

describe("daily archive unplayed lookup helpers", () => {
  it("scans [DAILY_LAUNCH_DATE_KEY, todayDateKey] in reverse chronological order and respects excluded date", () => {
    const completed = new Set(["2026-01-05", "2026-01-04"]);
    expect(findNextUnplayedDailyDateKey("2026-01-05", completed)).toBe("2026-01-03");
    expect(
      findNextUnplayedDailyDateKey("2026-01-05", completed, { excludeDateKey: "2026-01-03" }),
    ).toBe("2026-01-02");

    // Also accepts Record<string, unknown> history objects
    expect(
      findNextUnplayedDailyDateKey("2026-01-03", {
        "2026-01-03": { score: 300 },
        "2026-01-02": { score: 250 },
      }),
    ).toBe("2026-01-01");
  });

  it("returns null when all archive days in the window are completed or date is invalid/pre-launch", () => {
    const allThree = new Set(["2026-01-01", "2026-01-02", "2026-01-03"]);
    expect(findNextUnplayedDailyDateKey("2026-01-03", allThree)).toBeNull();
    expect(
      findNextUnplayedDailyDateKey("2026-01-01", new Set(), { excludeDateKey: "2026-01-01" }),
    ).toBeNull();
    expect(findNextUnplayedDailyDateKey("2025-12-31", new Set())).toBeNull();
    expect(findNextUnplayedDailyDateKey("invalid", new Set())).toBeNull();
  });

  it("selects a random unplayed archive date deterministically with a custom RNG and returns null when all completed", () => {
    const completed = new Set(["2026-01-04", "2026-01-02"]);
    // Remaining in reverse chronological order: ["2026-01-05", "2026-01-03", "2026-01-01"]
    expect(findRandomUnplayedDailyDateKey("2026-01-05", completed, { random: () => 0 })).toBe(
      "2026-01-05",
    );
    expect(findRandomUnplayedDailyDateKey("2026-01-05", completed, { random: () => 0.5 })).toBe(
      "2026-01-03",
    );
    expect(findRandomUnplayedDailyDateKey("2026-01-05", completed, { random: () => 0.99 })).toBe(
      "2026-01-01",
    );
    expect(
      findRandomUnplayedDailyDateKey("2026-01-05", completed, {
        excludeDateKey: "2026-01-05",
        random: () => 0,
      }),
    ).toBe("2026-01-03");

    const allCompleted = new Set(["2026-01-01", "2026-01-02", "2026-01-03"]);
    expect(findRandomUnplayedDailyDateKey("2026-01-03", allCompleted)).toBeNull();
  });

  it("finds the nearest month with an unplayed puzzle, preferring the newer month on distance ties", () => {
    // Complete all of Feb 2026 (28 days) while leaving Jan 2026 and Mar 2026 unplayed
    const febCompleted = new Set<string>();
    for (let d = 1; d <= 28; d += 1) {
      febCompleted.add(`2026-02-${String(d).padStart(2, "0")}`);
    }
    // Distance tie from 2026-02: 2026-03 (+1) vs 2026-01 (-1) -> prefers newer 2026-03
    expect(findNearestMonthWithUnplayedDaily("2026-02", "2026-03-10", febCompleted)).toEqual({
      monthKey: "2026-03",
      dateKey: "2026-03-10",
    });

    // Complete all of Mar 2026 (1..10) as well -> only 2026-01 remains
    const febAndMar = new Set(febCompleted);
    for (let d = 1; d <= 10; d += 1) {
      febAndMar.add(`2026-03-${String(d).padStart(2, "0")}`);
    }
    expect(findNearestMonthWithUnplayedDaily("2026-02", "2026-03-10", febAndMar)).toEqual({
      monthKey: "2026-01",
      dateKey: "2026-01-31",
    });

    // All caught up -> null
    const allCompleted = new Set(["2026-01-01", "2026-01-02"]);
    expect(findNearestMonthWithUnplayedDaily("2026-01", "2026-01-02", allCompleted)).toBeNull();
  });
});
