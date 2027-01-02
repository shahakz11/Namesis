import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NameInsights } from "@/data/nameInsights";
import * as database from "@/engine/database";
import { createNameDatabase, type NameDatabase } from "@/engine/database";
import {
  ensureDeferredEnglishCatalog,
  ensureDeferredHebrewCatalog,
  resetI18nForTests,
  setLocale,
} from "@/i18n";
import { markHowToPlaySeen } from "@/network/storage/preferences";
import type { GameCountry } from "@/types";
import { mountNamesisApp } from "./app";
import { buildTrendChart, COMPARISON_SERIES_COLORS } from "./components/nameInsights/trendChart";
import { openNameExplorerModal } from "./modals/nameExplorerModal";

const MOCK_US_DB: NameDatabase = createNameDatabase(
  {
    James: 5274520,
    Mary: 4156654,
    Olivia: 584120,
    Noah: 510000,
    Liam: 490000,
  },
  { country: "US" },
);

const MOCK_GB_DB: NameDatabase = createNameDatabase(
  {
    Mary: 285400,
    Oliver: 195000,
    Olivia: 175000,
    James: 210000,
  },
  { country: "GB" },
);

const MOCK_IL_DB: NameDatabase = createNameDatabase(
  {
    נועם: 42810,
    נועה: 58420,
    דניאל: 62100,
    אביגיל: 38200,
  },
  { country: "IL" },
);

const MOCK_DBS: Partial<Record<GameCountry, NameDatabase>> = {
  US: MOCK_US_DB,
  GB: MOCK_GB_DB,
  IL: MOCK_IL_DB,
};

function makeInsights(
  name: string,
  country: GameCountry,
  total: number,
  maleRatio: number,
  peakYear: number,
  decadeCounts: readonly [number, number, number, number],
): NameInsights {
  const male = Math.round(total * maleRatio);
  const female = total - male;
  return {
    name,
    country,
    total,
    gender: { male, female },
    peakYear,
    peakYearCount: Math.round(Math.max(...decadeCounts) / 10),
    decades: [
      { label: "1990s", shortLabel: "90s", startYear: 1990, endYear: 1999, count: decadeCounts[0] },
      { label: "2000s", shortLabel: "00s", startYear: 2000, endYear: 2009, count: decadeCounts[1] },
      { label: "2010s", shortLabel: "10s", startYear: 2010, endYear: 2019, count: decadeCounts[2] },
      { label: "2020s", shortLabel: "20s", startYear: 2020, endYear: 2025, count: decadeCounts[3] },
    ],
  };
}

const INSIGHTS_BY_KEY: Record<string, NameInsights> = {
  "US:James": makeInsights("James", "US", 5274520, 0.995, 1947, [846311, 520000, 310000, 210000]),
  "US:Mary": makeInsights("Mary", "US", 4156654, 0.004, 1921, [701742, 320000, 140000, 95000]),
  "US:Olivia": makeInsights("Olivia", "US", 584120, 0.002, 2023, [40000, 110000, 210000, 224120]),
  "US:Noah": makeInsights("Noah", "US", 510000, 0.98, 2016, [50000, 120000, 200000, 140000]),
  "GB:Mary": makeInsights("Mary", "GB", 285400, 0.003, 1930, [90000, 75000, 65000, 55400]),
  "IL:נועם": makeInsights("נועם", "IL", 42810, 0.72, 2015, [6000, 12000, 18000, 6810]),
  "IL:נועה": makeInsights("נועה", "IL", 58420, 0.01, 2008, [12000, 21000, 16000, 9420]),
  "IL:דניאל": makeInsights("דניאל", "IL", 62100, 0.62, 2004, [15000, 22000, 16000, 9100]),
};

async function flushMicrotasks(ticks = 8): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await Promise.resolve();
  }
}

describe("buildTrendChart multi-series overlay", () => {
  beforeEach(async () => {
    resetI18nForTests();
    await ensureDeferredHebrewCatalog();
    await ensureDeferredEnglishCatalog();
    await setLocale("en");
  });

  it("renders 3 color-coded curves on a shared vertical scale with peak markers and sr-only summary", () => {
    const james = INSIGHTS_BY_KEY["US:James"];
    const mary = INSIGHTS_BY_KEY["US:Mary"];
    const olivia = INSIGHTS_BY_KEY["US:Olivia"];
    if (!james || !mary || !olivia) throw new Error("Missing mock insights");

    const chart = buildTrendChart([
      { name: james.name, decades: james.decades },
      { name: mary.name, decades: mary.decades },
      { name: olivia.name, decades: olivia.decades },
    ]);
    expect(chart).not.toBeNull();

    const svg = chart?.querySelector("svg[data-multi-series-chart='true']");
    expect(svg).not.toBeNull();
    expect(svg?.getAttribute("aria-label")).toContain("James, Mary, Olivia");

    const lines = Array.from(svg?.querySelectorAll("path.insights-chart-line") ?? []);
    expect(lines).toHaveLength(3);
    const strokes = lines.map((p) => p.getAttribute("stroke"));
    expect(strokes).toContain(COMPARISON_SERIES_COLORS[0]);
    expect(strokes).toContain(COMPARISON_SERIES_COLORS[1]);
    expect(strokes).toContain(COMPARISON_SERIES_COLORS[2]);

    const peakMarkers = Array.from(svg?.querySelectorAll("circle[data-series-peak]") ?? []);
    expect(peakMarkers).toHaveLength(3);

    const peakLabel = svg?.querySelector("text[data-peak-decade-label='true']");
    expect(peakLabel?.textContent).toBe("846,311 / decade");

    const summaryItems = Array.from(
      chart?.querySelectorAll("[data-insights-trend-summary='true'] li") ?? [],
    );
    expect(summaryItems.length).toBe(12);
    expect(summaryItems[0]?.textContent).toContain("James");
    expect(summaryItems[4]?.textContent).toContain("Mary");
    expect(summaryItems[8]?.textContent).toContain("Olivia");
  });

  it("keeps single-series rendering identical when given one series", () => {
    const james = INSIGHTS_BY_KEY["US:James"];
    if (!james) throw new Error("Missing mock insights");

    const chart = buildTrendChart(james.decades, james.name);
    expect(chart).not.toBeNull();
    expect(chart?.querySelector("svg[data-multi-series-chart='true']")).toBeNull();
    expect(chart?.querySelectorAll("path.insights-chart-line")).toHaveLength(1);
    expect(chart?.querySelector("text[data-peak-decade-label='true']")?.textContent).toBe(
      "846,311 / decade",
    );
  });
});

describe("Name Explorer country-switch query preservation and multi-name comparison", () => {
  let root: HTMLElement;

  beforeEach(async () => {
    resetI18nForTests();
    await ensureDeferredHebrewCatalog();
    await ensureDeferredEnglishCatalog();
    root = document.createElement("div");
    document.body.appendChild(root);
  });

  afterEach(() => {
    root.remove();
    vi.restoreAllMocks();
  });

  it("preserves Mary when switching from US to GB and auto-loads UK insights", async () => {
    await setLocale("en");
    const modal = openNameExplorerModal(root, {
      country: "US",
      initialName: "Mary",
      loadDatabase: async (country) => MOCK_DBS[country] ?? MOCK_US_DB,
      insightsLoader: async (name, country) => INSIGHTS_BY_KEY[`${country}:${name}`] ?? null,
    });
    await flushMicrotasks();

    const searchInput = modal.element.querySelector<HTMLInputElement>("#inp-name-explorer-search");
    expect(searchInput?.value).toBe("Mary");
    expect(modal.element.textContent).toContain("Query stays active when switching countries");

    modal.element.querySelector<HTMLButtonElement>("#btn-name-explorer-country-trigger")?.click();
    modal.element.querySelector<HTMLButtonElement>("#btn-name-explorer-country-GB")?.click();
    await flushMicrotasks();

    expect(searchInput?.value).toBe("Mary");
    const card = modal.element.querySelector("#name-explorer-insights-card");
    expect(card?.textContent).toContain("Mary");
    expect(card?.textContent).toContain("285,400");

    modal.close();
  });

  it("keeps Latin query visible and shows empty state with Clear and Surprise me when switching from US to IL", async () => {
    await setLocale("en");
    const modal = openNameExplorerModal(root, {
      country: "US",
      initialName: "Mary",
      loadDatabase: async (country) => MOCK_DBS[country] ?? MOCK_US_DB,
      insightsLoader: async (name, country) => INSIGHTS_BY_KEY[`${country}:${name}`] ?? null,
    });
    await flushMicrotasks();

    modal.element.querySelector<HTMLButtonElement>("#btn-name-explorer-country-trigger")?.click();
    modal.element.querySelector<HTMLButtonElement>("#btn-name-explorer-country-IL")?.click();
    await flushMicrotasks();

    const searchInput = modal.element.querySelector<HTMLInputElement>("#inp-name-explorer-search");
    expect(searchInput?.value).toBe("Mary");
    expect(modal.element.querySelector("#name-explorer-empty-state")).not.toBeNull();
    expect(modal.element.querySelector("#btn-name-explorer-empty-clear")).not.toBeNull();
    expect(modal.element.querySelector("#btn-name-explorer-empty-surprise")).not.toBeNull();
    expect(modal.element.querySelector<HTMLElement>("#name-explorer-insights-slot")?.hidden).toBe(
      true,
    );

    modal.close();
  });

  it("compares up to 3 names via + Compare name, updates table & chart, removes chips preserving focus, and clears secondary chips on country switch", async () => {
    await setLocale("en");
    const modal = openNameExplorerModal(root, {
      country: "US",
      initialName: "James",
      loadDatabase: async (country) => MOCK_DBS[country] ?? MOCK_US_DB,
      insightsLoader: async (name, country) => INSIGHTS_BY_KEY[`${country}:${name}`] ?? null,
    });
    await flushMicrotasks();

    const searchInput = modal.element.querySelector<HTMLInputElement>("#inp-name-explorer-search");
    expect(searchInput?.value).toBe("James");

    // 1. Add Mary via + Compare name + clicking suggestion pill
    modal.element.querySelector<HTMLButtonElement>("#btn-name-explorer-compare-add")?.click();
    expect(searchInput?.value).toBe("");
    modal.element.querySelector<HTMLButtonElement>('[data-explorer-suggestion="Mary"]')?.click();
    await flushMicrotasks();

    expect(modal.element.querySelectorAll("[data-compare-chip]")).toHaveLength(2);
    expect(modal.element.querySelector("svg[data-multi-series-chart='true']")).not.toBeNull();
    expect(modal.element.querySelectorAll("path.insights-chart-line")).toHaveLength(2);

    // 2. Add Olivia via + Compare name + typing & pressing Enter
    modal.element.querySelector<HTMLButtonElement>("#btn-name-explorer-compare-add")?.click();
    if (searchInput) {
      searchInput.value = "Oli";
      searchInput.dispatchEvent(new Event("input", { bubbles: true }));
      searchInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    }
    await flushMicrotasks();

    expect(modal.element.querySelectorAll("[data-compare-chip]")).toHaveLength(3);
    expect(modal.element.querySelectorAll("path.insights-chart-line")).toHaveLength(3);
    const addBtnAtCap = modal.element.querySelector<HTMLButtonElement>(
      "#btn-name-explorer-compare-add",
    );
    expect(addBtnAtCap?.disabled).toBe(true);

    // Verify comparison summary table rows & values
    const table = modal.element.querySelector("[data-comparison-table='true']");
    expect(table).not.toBeNull();
    expect(table?.querySelector('[data-comparison-total="James"]')?.textContent).toBe("5,274,520");
    expect(table?.querySelector('[data-comparison-peak="James"]')?.textContent).toBe("1947");
    expect(table?.querySelector('[data-comparison-gender="James"]')?.textContent).toBe("99% M");
    expect(table?.querySelector('[data-comparison-total="Mary"]')?.textContent).toBe("4,156,654");
    expect(table?.querySelector('[data-comparison-peak="Mary"]')?.textContent).toBe("1921");
    expect(table?.querySelector('[data-comparison-gender="Mary"]')?.textContent).toBe("99% F");
    expect(table?.querySelector('[data-comparison-total="Olivia"]')?.textContent).toBe("584,120");
    expect(table?.querySelector('[data-comparison-peak="Olivia"]')?.textContent).toBe("2023");

    // 3. Remove Olivia via chip close button -> stays in 2-name mode without losing focus
    const removeOlivia = modal.element.querySelector<HTMLButtonElement>(
      '[data-compare-remove="Olivia"]',
    );
    removeOlivia?.focus();
    removeOlivia?.click();
    await flushMicrotasks();

    expect(modal.element.querySelectorAll("[data-compare-chip]")).toHaveLength(2);
    expect(modal.element.querySelectorAll("path.insights-chart-line")).toHaveLength(2);
    expect(document.activeElement).not.toBe(document.body);
    expect(modal.element.contains(document.activeElement)).toBe(true);

    // 4. Switch country to GB while 2 names (James, Mary) are active -> carries only primary ("James")
    modal.element.querySelector<HTMLButtonElement>("#btn-name-explorer-country-trigger")?.click();
    modal.element.querySelector<HTMLButtonElement>("#btn-name-explorer-country-GB")?.click();
    await flushMicrotasks();

    expect(searchInput?.value).toBe("James");
    expect(modal.element.querySelectorAll("[data-compare-chip]")).toHaveLength(1);
    expect(modal.element.querySelector("[data-comparison-table='true']")).toBeNull();

    modal.close();
  });

  it("returns cleanly to single-name mode when removing down to 1 name and localizes Hebrew RTL comparison table", async () => {
    await setLocale("he");
    const modal = openNameExplorerModal(root, {
      country: "IL",
      initialName: "נועם",
      loadDatabase: async (country) => MOCK_DBS[country] ?? MOCK_IL_DB,
      insightsLoader: async (name, country) => INSIGHTS_BY_KEY[`${country}:${name}`] ?? null,
    });
    await flushMicrotasks();

    modal.element.querySelector<HTMLButtonElement>("#btn-name-explorer-compare-add")?.click();
    modal.element.querySelector<HTMLButtonElement>('[data-explorer-suggestion="נועה"]')?.click();
    await flushMicrotasks();

    const tableWrap = modal.element.querySelector<HTMLElement>("[data-comparison-table='true']");
    expect(tableWrap?.getAttribute("dir")).toBe("rtl");
    expect(tableWrap?.textContent).toContain("סה״כ תושבים");
    expect(tableWrap?.textContent).toContain("שנת שיא");
    expect(tableWrap?.textContent).toContain("פיצול מגדרי");
    expect(tableWrap?.querySelector('[data-comparison-total="נועם"]')?.textContent).toBe("42,810");
    expect(tableWrap?.querySelector('[data-comparison-total="נועה"]')?.textContent).toBe("58,420");

    // Remove נועה -> returns cleanly to single-name mode
    modal.element.querySelector<HTMLButtonElement>('[data-compare-remove="נועה"]')?.click();
    await flushMicrotasks();

    expect(modal.element.querySelectorAll("[data-compare-chip]")).toHaveLength(1);
    expect(modal.element.querySelector("[data-comparison-table='true']")).toBeNull();
    expect(modal.element.querySelector("#name-explorer-insights-card")?.textContent).toContain(
      "נועם",
    );
    expect(modal.element.contains(document.activeElement)).toBe(true);

    modal.close();
  });

  it("restores valid comparedNames on open, deduplicates/caps at 3, filters invalid entries, and emits shallow copies", async () => {
    await setLocale("en");
    const states: Array<{
      country: GameCountry;
      selectedName: string | null;
      comparedNames: string[];
    }> = [];

    const modal = openNameExplorerModal(root, {
      country: "US",
      comparedNames: ["James", "  ", "Mary", "James", "Olivia", "Noah"],
      loadDatabase: async (country) => MOCK_DBS[country] ?? MOCK_US_DB,
      insightsLoader: async (name, country) => INSIGHTS_BY_KEY[`${country}:${name}`] ?? null,
      onStateChange: (state) => {
        states.push(state);
        state.comparedNames.push("Mutated");
      },
    });
    await flushMicrotasks();

    const chips = Array.from(modal.element.querySelectorAll<HTMLElement>("[data-compare-chip]"));
    expect(chips.map((c) => c.dataset["compareChip"])).toEqual(["James", "Mary", "Olivia"]);
    expect(modal.element.querySelector("[data-comparison-table='true']")).not.toBeNull();
    expect(modal.element.querySelectorAll("path.insights-chart-line")).toHaveLength(3);
    expect(states[states.length - 1]?.selectedName).toBe("James");

    // Mutating the emitted array did not corrupt internal modal state
    modal.element.querySelector<HTMLButtonElement>('[data-compare-remove="Olivia"]')?.click();
    await flushMicrotasks();
    const remainingChips = Array.from(
      modal.element.querySelectorAll<HTMLElement>("[data-compare-chip]"),
    );
    expect(remainingChips.map((c) => c.dataset["compareChip"])).toEqual(["James", "Mary"]);
    modal.close();

    // Invalid entries in comparedNames are filtered via db.lookup without rendering broken chips
    const filteredModal = openNameExplorerModal(root, {
      country: "US",
      comparedNames: ["James", "NotAName", "Mary"],
      loadDatabase: async (country) => MOCK_DBS[country] ?? MOCK_US_DB,
      insightsLoader: async (name, country) => INSIGHTS_BY_KEY[`${country}:${name}`] ?? null,
    });
    await flushMicrotasks();
    expect(
      Array.from(filteredModal.element.querySelectorAll<HTMLElement>("[data-compare-chip]")).map(
        (c) => c.dataset["compareChip"],
      ),
    ).toEqual(["James", "Mary"]);
    filteredModal.close();

    // < 2 valid names falls back to single-name mode without broken chips
    const singleFallback = openNameExplorerModal(root, {
      country: "US",
      comparedNames: ["NotAName", "Mary"],
      loadDatabase: async (country) => MOCK_DBS[country] ?? MOCK_US_DB,
      insightsLoader: async (name, country) => INSIGHTS_BY_KEY[`${country}:${name}`] ?? null,
    });
    await flushMicrotasks();
    expect(
      Array.from(singleFallback.element.querySelectorAll<HTMLElement>("[data-compare-chip]")).map(
        (c) => c.dataset["compareChip"],
      ),
    ).toEqual(["Mary"]);
    expect(singleFallback.element.querySelector("[data-comparison-table='true']")).toBeNull();
    singleFallback.close();

    // 0 valid names falls back to empty state without broken chips
    const emptyFallback = openNameExplorerModal(root, {
      country: "US",
      comparedNames: ["ZzzzzInvalidOne", "ZzzzzInvalidTwo"],
      loadDatabase: async (country) => MOCK_DBS[country] ?? MOCK_US_DB,
      insightsLoader: async (name, country) => INSIGHTS_BY_KEY[`${country}:${name}`] ?? null,
    });
    await flushMicrotasks();
    expect(emptyFallback.element.querySelectorAll("[data-compare-chip]")).toHaveLength(0);
    expect(emptyFallback.element.querySelector("#name-explorer-empty-state")).not.toBeNull();
    emptyFallback.close();
  });

  it("preserves comparedNames across a UI locale switch in the app shell while country switch still clears secondary chips", async () => {
    markHowToPlaySeen();
    vi.spyOn(database, "getLoadedNameDatabase").mockImplementation(
      (country) => (country ? MOCK_DBS[country] : undefined) ?? MOCK_IL_DB,
    );
    vi.spyOn(database, "loadNameDatabaseForCountry").mockImplementation(
      async (country) => (country ? MOCK_DBS[country] : undefined) ?? MOCK_IL_DB,
    );
    await setLocale("en");
    const dispose = mountNamesisApp(root);
    try {
      root.querySelector<HTMLButtonElement>("#btn-explore-names")?.click();
      await flushMicrotasks(12);

      const initialModal = root.querySelector<HTMLDialogElement>("#name-explorer-modal");
      expect(initialModal).not.toBeNull();

      // Add a second suggested name to enter 2-name comparison mode
      initialModal?.querySelector<HTMLButtonElement>("#btn-name-explorer-compare-add")?.click();
      await flushMicrotasks(4);
      const secondPill = Array.from(
        initialModal?.querySelectorAll<HTMLButtonElement>("[data-explorer-suggestion]") ?? [],
      ).find((btn) => btn.getAttribute("aria-pressed") === "false");
      expect(secondPill).not.toBeUndefined();
      secondPill?.click();
      await flushMicrotasks(12);

      const preSwitchChips = Array.from(
        initialModal?.querySelectorAll<HTMLElement>("[data-compare-chip]") ?? [],
      ).map((el) => el.dataset["compareChip"]);
      expect(preSwitchChips).toHaveLength(2);

      // Switch UI language EN -> HE; modal should reopen with both compared names preserved
      root.querySelector<HTMLButtonElement>("#btn-lang-switcher")?.click();
      await flushMicrotasks(16);

      const reopenedModal = root.querySelector<HTMLDialogElement>("#name-explorer-modal");
      expect(reopenedModal).not.toBeNull();
      const postSwitchChips = Array.from(
        reopenedModal?.querySelectorAll<HTMLElement>("[data-compare-chip]") ?? [],
      ).map((el) => el.dataset["compareChip"]);
      expect(postSwitchChips).toEqual(preSwitchChips);
      expect(reopenedModal?.querySelector("[data-comparison-table='true']")).not.toBeNull();

      // Country switch on reopened modal still clears secondary comparison chips
      reopenedModal
        ?.querySelector<HTMLButtonElement>("#btn-name-explorer-country-trigger")
        ?.click();
      reopenedModal?.querySelector<HTMLButtonElement>("#btn-name-explorer-country-US")?.click();
      await flushMicrotasks(12);
      expect(
        reopenedModal?.querySelectorAll("[data-compare-chip]").length ?? 0,
      ).toBeLessThanOrEqual(1);
      expect(reopenedModal?.querySelector("[data-comparison-table='true']")).toBeNull();

      reopenedModal?.querySelector<HTMLButtonElement>(".namesis-dialog-close-btn")?.click();
    } finally {
      dispose();
    }
  });
});
