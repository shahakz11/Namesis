import { describe, expect, it } from "vitest";
import {
  FRIENDLY_NICKNAME_POOLS,
  generateFriendlyNickname,
  isCuratedFriendlyNickname,
  MAX_FRIENDLY_NICKNAME_LENGTH,
  MIN_FRIENDLY_NICKNAME_LENGTH,
  pickUniqueFriendlyNickname,
} from "@/i18n/friendlyNicknames";
import type { UiLocale } from "@/types";

describe("friendlyNicknames generator", () => {
  it("guarantees every curated he and en adjective+noun combination is 2–18 chars and trimmed", () => {
    for (const locale of ["he", "en"] as const satisfies readonly UiLocale[]) {
      const pool = FRIENDLY_NICKNAME_POOLS[locale];
      expect(pool.adjectives.length).toBeGreaterThanOrEqual(16);
      expect(pool.nouns.length).toBeGreaterThanOrEqual(16);

      for (const adj of pool.adjectives) {
        expect(adj).toBe(adj.trim());
        expect(adj.length).toBeGreaterThan(0);
        for (const noun of pool.nouns) {
          expect(noun).toBe(noun.trim());
          expect(noun.length).toBeGreaterThan(0);
          const pair = locale === "he" ? `${noun} ${adj}` : `${adj} ${noun}`;
          expect(pair.length).toBeGreaterThanOrEqual(MIN_FRIENDLY_NICKNAME_LENGTH);
          expect(pair.length).toBeLessThanOrEqual(MAX_FRIENDLY_NICKNAME_LENGTH);
          expect(isCuratedFriendlyNickname(pair, locale)).toBe(true);
        }
      }
    }
  });

  it("never repeats the current nickname on consecutive rolls even with constant RNG", () => {
    const constantZero = () => 0;
    for (const locale of ["he", "en"] as const) {
      const first = generateFriendlyNickname(locale, { rng: constantZero });
      const second = generateFriendlyNickname(locale, { exclude: first, rng: constantZero });
      expect(second).not.toBe(first);
      expect(second.length).toBeGreaterThanOrEqual(MIN_FRIENDLY_NICKNAME_LENGTH);
      expect(second.length).toBeLessThanOrEqual(MAX_FRIENDLY_NICKNAME_LENGTH);
      expect(isCuratedFriendlyNickname(second, locale)).toBe(true);

      // Case-insensitive exclusion
      const third = generateFriendlyNickname(locale, {
        exclude: [first.toUpperCase(), second.toLowerCase()],
        rng: constantZero,
      });
      expect(third.toLowerCase()).not.toBe(first.toLowerCase());
      expect(third.toLowerCase()).not.toBe(second.toLowerCase());
    }
  });

  it("recognizes curated nicknames with optional numeric suffixes and rejects custom names", () => {
    expect(isCuratedFriendlyNickname("Lucky Falcon", "en")).toBe(true);
    expect(isCuratedFriendlyNickname("Lucky Falcon 2", "en")).toBe(true);
    expect(isCuratedFriendlyNickname("lucky falcon 12", "en")).toBe(true);
    expect(isCuratedFriendlyNickname("שועל זריז", "he")).toBe(true);
    expect(isCuratedFriendlyNickname("שועל זריז 3", "he")).toBe(true);
    expect(isCuratedFriendlyNickname("Lucky Falcon", "he")).toBe(false);
    expect(isCuratedFriendlyNickname("שועל זריז", "en")).toBe(false);
    expect(isCuratedFriendlyNickname("Lucky Falcon")).toBe(true);
    expect(isCuratedFriendlyNickname("שועל זריז")).toBe(true);
    expect(isCuratedFriendlyNickname("CustomBadName", "en")).toBe(false);
    expect(isCuratedFriendlyNickname("שם מותאם אישית", "he")).toBe(false);
    expect(isCuratedFriendlyNickname("")).toBe(false);
  });

  it("picks unique curated nicknames avoiding existing room players and excluded names", () => {
    const constantZero = () => 0;
    const first = generateFriendlyNickname("en", { rng: constantZero });
    const players = {
      p1: { id: "p1", nickname: first },
    };
    const picked = pickUniqueFriendlyNickname(players, "en", { rng: constantZero });
    expect(picked).not.toBe(first);
    expect(isCuratedFriendlyNickname(picked, "en")).toBe(true);
  });
});
