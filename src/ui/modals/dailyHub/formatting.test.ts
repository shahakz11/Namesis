import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ARCHIVE_WEEKDAY_KEYS,
  DAILY_RARITY_ROWS,
  formatArchiveDateLabel,
  formatArchiveMonthLabel,
  resetArchiveDateFormatterCacheForTests,
  setFooterHint,
  shiftDateKeyByDays,
} from "./formatting";

describe("dailyHub/formatting", () => {
  afterEach(() => {
    resetArchiveDateFormatterCacheForTests();
    vi.restoreAllMocks();
  });

  it("exports all 6 rarity rows and 7 weekday keys", () => {
    expect(DAILY_RARITY_ROWS).toHaveLength(6);
    expect(DAILY_RARITY_ROWS.map((row) => row.key)).toEqual([
      "legendary",
      "very_rare",
      "rare",
      "familiar",
      "mainstream",
      "miss",
    ]);
    expect(ARCHIVE_WEEKDAY_KEYS).toHaveLength(7);
  });

  it("shifts UTC date keys across month, year, and leap-year boundaries", () => {
    expect(shiftDateKeyByDays("2026-05-01", -1)).toBe("2026-04-30");
    expect(shiftDateKeyByDays("2026-12-31", 1)).toBe("2027-01-01");
    expect(shiftDateKeyByDays("2026-01-01", -1)).toBe("2025-12-31");
    expect(shiftDateKeyByDays("2024-02-28", 1)).toBe("2024-02-29");
    expect(shiftDateKeyByDays("2024-02-28", 2)).toBe("2024-03-01");
    expect(shiftDateKeyByDays("2026-05-10", 7)).toBe("2026-05-17");
    expect(shiftDateKeyByDays("2026-05-10", -7)).toBe("2026-05-03");
  });

  it("formats archive month and date labels and falls back on malformed date keys", () => {
    expect(formatArchiveMonthLabel(2026, 5, "en")).toContain("2026");
    expect(formatArchiveMonthLabel(2026, 5, "he")).toContain("2026");
    expect(formatArchiveDateLabel("2026-05-12", "en")).toContain("2026");
    expect(formatArchiveDateLabel("2026-05-12", "he")).toContain("2026");
    expect(formatArchiveDateLabel("invalid", "en")).toBe("invalid");
    expect(formatArchiveDateLabel("2026-xx-12", "en")).toBe("2026-xx-12");
  });

  it("caches Intl.DateTimeFormat instances until resetArchiveDateFormatterCacheForTests is called", () => {
    resetArchiveDateFormatterCacheForTests();
    const ctorSpy = vi.spyOn(Intl, "DateTimeFormat");

    formatArchiveDateLabel("2026-05-12", "en");
    formatArchiveDateLabel("2026-05-13", "en");
    expect(ctorSpy).toHaveBeenCalledTimes(1);

    formatArchiveMonthLabel(2026, 5, "en");
    formatArchiveMonthLabel(2026, 6, "en");
    expect(ctorSpy).toHaveBeenCalledTimes(2);

    resetArchiveDateFormatterCacheForTests();
    formatArchiveDateLabel("2026-05-12", "en");
    expect(ctorSpy).toHaveBeenCalledTimes(3);
  });

  it("renders footer hints with decorative aria-hidden separators when bullet-delimited", () => {
    const plain = document.createElement("p");
    setFooterHint(plain, "Single hint");
    expect(plain.textContent).toBe("Single hint");
    expect(plain.querySelectorAll("[aria-hidden='true']")).toHaveLength(0);

    const split = document.createElement("p");
    setFooterHint(split, "Part A • Part B • Part C");
    expect(split.textContent).toContain("Part A");
    expect(split.textContent).toContain("Part B");
    expect(split.textContent).toContain("Part C");
    expect(split.querySelectorAll("[aria-hidden='true']")).toHaveLength(2);
  });
});
