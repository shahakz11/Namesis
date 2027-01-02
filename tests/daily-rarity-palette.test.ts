import { afterEach, describe, expect, it, vi } from "vitest";
import { type DailyRoundOutcome, RARITY_TIER_EMOJI } from "@/engine/dailyRarity";
import type { DailyChallengeStorage } from "@/network/storage/dailyHistory";
import { RARITY_TIER_META } from "@/ui/components/roundBadges";
import { DAILY_RARITY_ROWS, openDailyHubModal } from "@/ui/modals";

const CANONICAL_COLOR_FAMILIES: Record<
  DailyRoundOutcome,
  { emoji: string; labelPattern: RegExp; barPattern: RegExp }
> = {
  legendary: {
    emoji: "🟪",
    labelPattern: /\btext-(violet|purple)-300\b/,
    barPattern: /\bbg-gradient-to-l\b.*\b(violet|purple|fuchsia)-/,
  },
  very_rare: {
    emoji: "🟨",
    labelPattern: /\btext-(amber|yellow)-300\b/,
    barPattern: /\bbg-gradient-to-l\b.*\b(amber|yellow)-/,
  },
  rare: {
    emoji: "🟩",
    labelPattern: /\btext-(emerald|teal)-300\b/,
    barPattern: /\bbg-gradient-to-l\b.*\b(emerald|teal)-/,
  },
  familiar: {
    emoji: "🟦",
    labelPattern: /\btext-(sky|blue)-300\b/,
    barPattern: /\bbg-gradient-to-l\b.*\b(sky|blue)-/,
  },
  mainstream: {
    emoji: "⬜",
    labelPattern: /\btext-slate-300\b/,
    barPattern: /\bbg-slate-400\b/,
  },
  miss: {
    emoji: "⬛",
    labelPattern: /\btext-rose-300\b/,
    barPattern: /\bbg-rose-400\/90\b/,
  },
};

describe("Daily Hub rarity palette alignment", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("aligns DAILY_RARITY_ROWS with canonical RARITY_TIER_META and RARITY_TIER_EMOJI color families", () => {
    const rowsByKey = new Map(DAILY_RARITY_ROWS.map((row) => [row.key, row]));

    // Verify canonical anchors match expected color families
    expect(RARITY_TIER_META.legendary.badgeClass).toMatch(/\bviolet-/);
    expect(RARITY_TIER_META.very_rare.badgeClass).toMatch(/\bamber-/);
    expect(RARITY_TIER_META.rare.badgeClass).toMatch(/\bemerald-/);
    expect(RARITY_TIER_META.familiar.badgeClass).toMatch(/\bsky-/);
    expect(RARITY_TIER_META.mainstream.badgeClass).toMatch(/\bslate-/);

    for (const [tier, expected] of Object.entries(CANONICAL_COLOR_FAMILIES) as Array<
      [DailyRoundOutcome, (typeof CANONICAL_COLOR_FAMILIES)[DailyRoundOutcome]]
    >) {
      expect(RARITY_TIER_EMOJI[tier]).toBe(expected.emoji);

      const row = rowsByKey.get(tier);
      expect(row).toBeDefined();
      expect(row?.labelClass).toMatch(expected.labelPattern);
      expect(row?.barClass).toMatch(expected.barPattern);
    }
  });

  it("renders canonical rarity bar classes in openDailyHubModal and handles zero-count tiers cleanly", () => {
    const container = document.createElement("div");
    document.body.appendChild(container);

    const storage: DailyChallengeStorage = {
      version: 1,
      currentStreak: 1,
      bestStreak: 1,
      lastCompletedDateKey: "2026-05-12",
      streakFreezes: 0,
      streakFreezeProgress: 0,
      frozenDateKeys: [],
      updatedAt: Date.parse("2026-05-12T12:00:00Z"),
      history: {
        "2026-05-12": {
          dateKey: "2026-05-12",
          puzzleNumber: 42,
          score: 420,
          rank: 1,
          rounds: ["legendary", "very_rare", "rare", "familiar", "mainstream"],
          completedAt: Date.parse("2026-05-12T12:00:00Z"),
        },
      },
    };

    const handle = openDailyHubModal(container, {
      country: "IL",
      todayDateKey: "2026-05-12",
      storage,
      onPlayDate: vi.fn(),
      onViewResult: vi.fn(),
    });

    for (const row of DAILY_RARITY_ROWS) {
      const rowEl = handle.element.querySelector<HTMLElement>(`[data-rarity-tier="${row.key}"]`);
      expect(rowEl).not.toBeNull();
      const labelEl = rowEl?.querySelector("span");
      const fillBar = rowEl?.querySelector<HTMLElement>('[aria-hidden="true"] > div');
      expect(labelEl?.className).toContain(row.labelClass);
      expect(fillBar?.className).toContain(row.barClass);

      if (row.key === "miss") {
        expect(rowEl?.dataset["rarityCount"]).toBe("0");
        expect(fillBar?.style.width).toBe("0%");
      } else {
        expect(rowEl?.dataset["rarityCount"]).toBe("1");
        expect(fillBar?.style.width).toBe("100%");
      }
    }

    handle.close();
  });
});
