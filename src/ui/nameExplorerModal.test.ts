import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getCountryDescriptor } from "@/data/countryRegistry";
import type { NameInsights } from "@/data/nameInsights";
import { getDailyDateKey } from "@/engine/dailyDate";
import { createNameDatabase, type NameDatabase } from "@/engine/database";
import { foldLatinForMatching, getCountryNormalizer, unifyFinalLetters } from "@/engine/normalize";
import {
  ensureDeferredEnglishCatalog,
  ensureDeferredHebrewCatalog,
  resetI18nForTests,
  setLocale,
  t,
} from "@/i18n";
import { recordDailyChallengeResult } from "@/network/matchRecorder";
import type { DailyChallengeResult } from "@/network/storage/dailyHistory";
import { markHowToPlaySeen } from "@/network/storage/preferences";
import type { DailyRoundDetail, GameCountry } from "@/types";
import * as announcer from "./announcer";
import { getActiveAnnouncerElement } from "./announcer";
import { mountNamesisApp } from "./app";
import { openDailySummaryModal } from "./modals/dailySummaryModal";
import { openNameExplorerModal, searchNameDatabaseSuggestions } from "./modals/nameExplorerModal";
import * as nameExplorerSearch from "./modals/nameExplorerSearch";

vi.mock("qrcode", () => ({
  default: { toDataURL: vi.fn().mockResolvedValue("data:image/png;base64,mock") },
  toDataURL: vi.fn().mockResolvedValue("data:image/png;base64,mock"),
}));

vi.mock("canvas-confetti", () => ({
  default: vi.fn(),
}));

const MOCK_IL_DB: NameDatabase = createNameDatabase(
  {
    נועם: 42810,
    נועה: 58420,
    נוי: 14310,
    נוגה: 18900,
    נורית: 11200,
    נדב: 29400,
    נטע: 24500,
    ניב: 16200,
    ניצן: 15800,
    ניר: 22100,
    דניאל: 62100,
    אביגיל: 38200,
  },
  { country: "IL" },
);

const MOCK_US_DB: NameDatabase = createNameDatabase(
  {
    Olivia: 420000,
    Oliver: 280000,
    Noah: 510000,
    Noam: 4200,
    Nolan: 120000,
    Nora: 195000,
    Natalie: 310000,
    Nathan: 410000,
    Naomi: 160000,
    Nicole: 390000,
    Liam: 490000,
  },
  { country: "US" },
);

const MOCK_GB_DB: NameDatabase = createNameDatabase(
  {
    "Lily-Rose": 8420,
    "Lily-Mae": 6190,
    Lily: 95400,
    "Amelia-Rose": 5310,
    Amelia: 112000,
    "Ava-Rose": 4100,
    "Ella-Mae": 3890,
  },
  { country: "GB" },
);

const MOCK_FR_DB: NameDatabase = createNameDatabase(
  {
    Céline: 168400,
    Celestine: 15970,
    Françoise: 402100,
    Francois: 1200,
    Stéphane: 298500,
    Sébastien: 274100,
    Elodie: 165200,
    Élodie: 92400,
    "Jean-Luc": 135600,
    "Jean-Louis": 112300,
    "Marie-Claire": 94200,
    Lætitia: 62100,
    Marie: 2256975,
  },
  { country: "FR" },
);

const MOCK_CA_DB: NameDatabase = createNameDatabase(
  {
    William: 68025,
    Chloe: 37663,
    Zephyr: 351,
  },
  { country: "CA" },
);

const MOCK_IE_DB: NameDatabase = createNameDatabase(
  {
    John: 73225,
    Sean: 32838,
    Siobhan: 9203,
    Croíadh: 211,
  },
  { country: "IE" },
);

const MOCK_CH_DB: NameDatabase = createNameDatabase(
  {
    Maria: 73705,
    Jürgen: 2369,
    Angèle: 426,
    Ambjörn: 4,
  },
  { country: "CH" },
);

const MOCK_AT_DB: NameDatabase = createNameDatabase(
  {
    Michael: 41763,
    Lukas: 39563,
    René: 8935,
    Cäcilia: 207,
  },
  { country: "AT" },
);

const MOCK_DBS: Record<GameCountry, NameDatabase> = {
  IL: MOCK_IL_DB,
  US: MOCK_US_DB,
  GB: MOCK_GB_DB,
  FR: MOCK_FR_DB,
  CA: MOCK_CA_DB,
  IE: MOCK_IE_DB,
  CH: MOCK_CH_DB,
  AT: MOCK_AT_DB,
};

function buildMockInsights(name: string, country: GameCountry, total: number): NameInsights {
  return {
    name,
    country,
    total,
    gender: { male: Math.round(total * 0.55), female: Math.round(total * 0.45) },
    peakYear: country === "US" ? 2018 : 2016,
    peakYearCount: Math.max(10, Math.round(total * 0.05)),
    decades: [
      {
        label: "1990s",
        shortLabel: "90s",
        startYear: 1990,
        endYear: 1999,
        count: Math.round(total * 0.2),
      },
      {
        label: "2000s",
        shortLabel: "00s",
        startYear: 2000,
        endYear: 2009,
        count: Math.round(total * 0.3),
      },
      {
        label: "2010s",
        shortLabel: "10s",
        startYear: 2010,
        endYear: 2019,
        count: Math.round(total * 0.35),
      },
      {
        label: "2020+",
        shortLabel: "20+",
        startYear: 2020,
        endYear: 2024,
        count: Math.round(total * 0.15),
      },
    ],
    sectors:
      country === "IL"
        ? {
            jewish: Math.round(total * 0.9),
            muslim: Math.round(total * 0.1),
            christian: 0,
            druze: 0,
          }
        : undefined,
  };
}

async function flushMicrotasks(ticks = 6): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await Promise.resolve();
  }
}

describe("searchNameDatabaseSuggestions", () => {
  it("returns up to 8 top-count suggestions when query is empty", () => {
    const suggestions = searchNameDatabaseSuggestions(MOCK_IL_DB, "");
    expect(suggestions).toHaveLength(8);
    expect(suggestions[0]?.name).toBe("דניאל");
    expect(suggestions[1]?.name).toBe("נועה");
    for (let i = 1; i < suggestions.length; i += 1) {
      expect(suggestions[i - 1]?.count).toBeGreaterThanOrEqual(suggestions[i]?.count ?? 0);
    }
  });

  it("ranks exact normalized Hebrew match first and caps prefix suggestions at 8", () => {
    const suggestions = searchNameDatabaseSuggestions(MOCK_IL_DB, "נ");
    expect(suggestions).toHaveLength(8);
    expect(suggestions.every((s) => s.name.startsWith("נ"))).toBe(true);
    expect(suggestions[0]?.name).toBe("נועה");

    const exact = searchNameDatabaseSuggestions(MOCK_IL_DB, "נועמ");
    expect(exact[0]?.name).toBe("נועם");
    expect(exact[0]?.count).toBe(42810);
  });

  it("supports case-insensitive US prefix and exact normalized search", () => {
    const suggestions = searchNameDatabaseSuggestions(MOCK_US_DB, "no");
    expect(suggestions.map((s) => s.name)).toEqual(["Noah", "Nora", "Nolan", "Noam"]);

    const exact = searchNameDatabaseSuggestions(MOCK_US_DB, "noam");
    expect(exact[0]).toEqual({ name: "Noam", count: 4200 });
  });

  it("matches accented French names from unaccented queries, unaccented names from accented queries, and ligatures", () => {
    const cel = searchNameDatabaseSuggestions(MOCK_FR_DB, "cel");
    expect(cel[0]).toEqual({ name: "Céline", count: 168400 });
    expect(cel[1]).toEqual({ name: "Celestine", count: 15970 });

    const franc = searchNameDatabaseSuggestions(MOCK_FR_DB, "franc");
    expect(franc[0]).toEqual({ name: "Françoise", count: 402100 });

    const step = searchNameDatabaseSuggestions(MOCK_FR_DB, "step");
    expect(step[0]).toEqual({ name: "Stéphane", count: 298500 });

    const elo = searchNameDatabaseSuggestions(MOCK_FR_DB, "Élo");
    expect(elo.map((s) => s.name)).toEqual(["Elodie", "Élodie"]);

    const laet = searchNameDatabaseSuggestions(MOCK_FR_DB, "laet");
    expect(laet[0]).toEqual({ name: "Lætitia", count: 62100 });
  });

  it("matches hyphenated French and UK names from space-separated queries and keeps exact hits first", () => {
    const frCompound = searchNameDatabaseSuggestions(MOCK_FR_DB, "jean l");
    expect(frCompound.map((s) => s.name)).toEqual(["Jean-Luc", "Jean-Louis"]);

    const frExact = searchNameDatabaseSuggestions(MOCK_FR_DB, "jean luc");
    expect(frExact[0]).toEqual({ name: "Jean-Luc", count: 135600 });

    const gbCompound = searchNameDatabaseSuggestions(MOCK_GB_DB, "lily r");
    expect(gbCompound.map((s) => s.name)).toEqual(["Lily-Rose"]);

    const gbAmelia = searchNameDatabaseSuggestions(MOCK_GB_DB, "amelia r");
    expect(gbAmelia.map((s) => s.name)).toEqual(["Amelia-Rose"]);
  });

  it("breaks equal-count suggestion ties using each country's collationLocale for FR, CH, and AT", () => {
    const frTiedDb = createNameDatabase(
      { Élodie: 500, Elodie: 500, Élise: 500, Elise: 500 },
      { country: "FR" },
    );
    const chTiedDb = createNameDatabase(
      { Jürgen: 500, Jurgen: 500, Jürg: 500, Jurg: 500 },
      { country: "CH" },
    );
    const atTiedDb = createNameDatabase(
      { Cäcilia: 500, Cacilia: 500, Cäcilie: 500, Cacilie: 500 },
      { country: "AT" },
    );

    const localeSpy = vi.spyOn(String.prototype, "localeCompare");
    const frSearch = searchNameDatabaseSuggestions(frTiedDb, "el");
    expect(frSearch.map((s) => s.name)).toEqual(
      ["Elodie", "Élodie", "Elise", "Élise"].sort((a, b) => a.localeCompare(b, "fr")),
    );
    expect(localeSpy.mock.calls.some((args) => args[1] === "fr")).toBe(true);

    localeSpy.mockClear();
    const chTop = nameExplorerSearch.getTopSuggestionsForDatabase(chTiedDb, 4);
    expect(chTop.map((s) => s.name)).toEqual(
      ["Jürgen", "Jurgen", "Jürg", "Jurg"].sort((a, b) => a.localeCompare(b, "de")),
    );
    expect(localeSpy.mock.calls.some((args) => args[1] === "de")).toBe(true);

    localeSpy.mockClear();
    const atSearch = searchNameDatabaseSuggestions(atTiedDb, "ca");
    expect(atSearch.map((s) => s.name)).toEqual(
      ["Cäcilia", "Cacilia", "Cäcilie", "Cacilie"].sort((a, b) => a.localeCompare(b, "de")),
    );
    expect(localeSpy.mock.calls.some((args) => args[1] === "de")).toBe(true);
    localeSpy.mockRestore();
  });

  it("matches baseline linear-scan + full-sort ranking across all 8 countries and tie-breaking edge cases", () => {
    const referenceLinearSearch = (
      db: NameDatabase,
      rawQuery: string,
      limit = 8,
    ): Array<{ name: string; count: number }> => {
      if (limit <= 0) return [];
      const trimmed = rawQuery.trim();
      if (!trimmed) return [...nameExplorerSearch.getTopSuggestionsForDatabase(db, limit)];

      const results: Array<{ name: string; count: number }> = [];
      const seen = new Set<string>();
      const exact = db.lookup(trimmed);
      if (exact.found && exact.count > 0 && exact.canonical) {
        results.push({ name: exact.canonical, count: exact.count });
        seen.add(exact.canonical);
      }

      const normalizer = getCountryNormalizer(db.country);
      const queryBase = normalizer.normalize(trimmed) || trimmed;
      const fuzzyStrategy = getCountryDescriptor(db.country).database.fuzzyStrategy;
      const useHebrew = fuzzyStrategy === "hebrew_final_letters";
      const useDedupe = fuzzyStrategy === "dedupe_key";
      const lowerPrefix = useHebrew || useDedupe ? "" : queryBase.toLowerCase();
      const hebrewPrefix = useHebrew ? unifyFinalLetters(queryBase) : "";
      const dedupePrefix = useDedupe ? foldLatinForMatching(queryBase).replace(/[\s-]+/g, " ") : "";

      const keys = db.getAllKeys();
      const counts = db.getAllCounts?.();
      const matches: Array<{ name: string; count: number }> = [];
      for (let i = 0; i < keys.length; i += 1) {
        const key = keys[i];
        if (!key || seen.has(key)) continue;
        let ok = false;
        if (useHebrew) {
          ok =
            (queryBase.length > 0 && key.startsWith(queryBase)) ||
            (hebrewPrefix.length > 0 && unifyFinalLetters(key).startsWith(hebrewPrefix));
        } else if (useDedupe) {
          ok =
            dedupePrefix.length > 0 &&
            foldLatinForMatching(key)
              .replace(/[\s-]+/g, " ")
              .startsWith(dedupePrefix);
        } else {
          ok = lowerPrefix.length > 0 && key.toLowerCase().startsWith(lowerPrefix);
        }
        if (!ok) continue;
        const count = counts ? (counts[i] ?? 0) : (db.getCountForKey(key) ?? 0);
        if (count <= 0) continue;
        matches.push({ name: key, count });
      }
      matches.sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
      return [...results, ...matches.slice(0, Math.max(0, limit - results.length))];
    };

    const cases: Array<{ country: GameCountry; queries: readonly string[] }> = [
      { country: "IL", queries: ["נ", "נו", "נועמ", "דניאל", "אב", "zzz"] },
      { country: "US", queries: ["n", "no", "noam", "ol", "li", "123"] },
      { country: "GB", queries: ["l", "lily", "lily r", "amelia r", "e"] },
      { country: "FR", queries: ["c", "cel", "franc", "élo", "laet", "jean l", "marie"] },
      { country: "CA", queries: ["w", "ch", "ze"] },
      { country: "IE", queries: ["j", "s", "croi", "siob"] },
      { country: "CH", queries: ["m", "jur", "ang", "ambj"] },
      { country: "AT", queries: ["m", "l", "ren", "cac"] },
    ];

    for (const { country, queries } of cases) {
      const db = MOCK_DBS[country];
      for (const query of queries) {
        for (const limit of [0, 1, 3, 8]) {
          expect(searchNameDatabaseSuggestions(db, query, limit)).toEqual(
            referenceLinearSearch(db, query, limit),
          );
        }
      }
    }

    // Equal-count tie-breaking by localeCompare ascending and zero-count filtering
    const tieDb = createNameDatabase(
      {
        Alpha: 100,
        Amber: 100,
        Aaron: 100,
        Avery: 100,
        Adam: 200,
        Aria: 0,
      },
      { country: "US" },
    );
    expect(searchNameDatabaseSuggestions(tieDb, "a", 3)).toEqual([
      { name: "Adam", count: 200 },
      { name: "Aaron", count: 100 },
      { name: "Alpha", count: 100 },
    ]);
  });

  it("handles unsorted and mixed-case custom NameDatabase instances accurately without assuming NFCB sort order", () => {
    const unsortedUsDb = createNameDatabase(
      {
        Zoe: 500,
        Noah: 900,
        Aaron: 700,
        Nora: 850,
        noam: 600,
        McDonald: 400,
        Nolan: 850,
      },
      { country: "US", preNormalized: true },
    );
    expect(searchNameDatabaseSuggestions(unsortedUsDb, "no")).toEqual([
      { name: "Noah", count: 900 },
      { name: "Nolan", count: 850 },
      { name: "Nora", count: 850 },
      { name: "noam", count: 600 },
    ]);
    expect(searchNameDatabaseSuggestions(unsortedUsDb, "mcd")).toEqual([
      { name: "McDonald", count: 400 },
    ]);

    // Sorted parallel-array US table with Title-Case ASCII keys uses O(log N) binary search
    const sortedUsTable = {
      names: Object.freeze(["Aaron", "Adam", "Alan", "Alex", "Alice", "Noah", "Nora"]),
      counts: new Uint32Array([100, 300, 200, 300, 50, 900, 400]),
    };
    const sortedUsDb = createNameDatabase(sortedUsTable, { country: "US", preNormalized: true });
    expect(searchNameDatabaseSuggestions(sortedUsDb, "a", 3)).toEqual([
      { name: "Adam", count: 300 },
      { name: "Alex", count: 300 },
      { name: "Alan", count: 200 },
    ]);
    expect(searchNameDatabaseSuggestions(sortedUsDb, "al")).toEqual([
      { name: "Alex", count: 300 },
      { name: "Alan", count: 200 },
      { name: "Alice", count: 50 },
    ]);
    expect(searchNameDatabaseSuggestions(sortedUsDb, "123")).toEqual([]);
  });
});

describe("Name Explorer modal", () => {
  let root: HTMLElement;

  beforeEach(async () => {
    history.replaceState({}, "", "/");
    localStorage.clear();
    await ensureDeferredHebrewCatalog();
    await ensureDeferredEnglishCatalog();
    root = document.createElement("div");
    document.body.appendChild(root);
  });

  afterEach(() => {
    resetI18nForTests();
    localStorage.clear();
    root.remove();
    vi.restoreAllMocks();
  });

  it("focuses search input, renders up to 8 suggestions with counts, and mounts NameInsightsCard with share enabled", async () => {
    await setLocale("en");
    const mockInsightsLoader = vi.fn(async (rawName: string, country: GameCountry) => {
      const db = country === "US" ? MOCK_US_DB : MOCK_IL_DB;
      const count = db.getCountForKey(rawName) ?? 0;
      return count > 0 ? buildMockInsights(rawName, country, count) : null;
    });

    const handle = openNameExplorerModal(root, {
      country: "IL",
      loadDatabase: async (country) => (country === "US" ? MOCK_US_DB : MOCK_IL_DB),
      insightsLoader: mockInsightsLoader,
      shareUrl: "https://namesis.app/",
    });

    const searchInput = handle.element.querySelector<HTMLInputElement>("#inp-name-explorer-search");
    expect(searchInput).not.toBeNull();
    expect(document.activeElement).toBe(searchInput);

    await flushMicrotasks();

    // Default suggestions capped at 8 with population counts
    const pills = handle.element.querySelectorAll<HTMLButtonElement>("[data-explorer-suggestion]");
    expect(pills).toHaveLength(8);
    expect(pills[0]?.dataset.explorerSuggestion).toBe("דניאל");
    expect(pills[0]?.querySelector('bdi[dir="rtl"][lang="he"]')?.textContent).toBe("דניאל");
    expect(pills[0]?.textContent).toContain("62,100");

    // Typing filters suggestions
    if (searchInput) {
      searchInput.value = "נו";
      searchInput.dispatchEvent(new Event("input", { bubbles: true }));
    }
    const filteredPills = handle.element.querySelectorAll<HTMLButtonElement>(
      "[data-explorer-suggestion]",
    );
    expect(filteredPills.length).toBeGreaterThan(0);
    expect(filteredPills.length).toBeLessThanOrEqual(8);

    // Clicking a suggestion mounts insights card with share footer visible
    const noamBtn = handle.element.querySelector<HTMLButtonElement>(
      '[data-explorer-suggestion="נועם"]',
    );
    expect(noamBtn).not.toBeNull();
    noamBtn?.click();
    await flushMicrotasks();

    const card = handle.element.querySelector("#name-explorer-insights-card");
    expect(card).not.toBeNull();
    expect(card?.textContent).toContain("נועם");
    const shareFooter = card?.querySelector<HTMLElement>('[data-insights-share-footer="true"]');
    expect(shareFooter).not.toBeNull();
    expect(shareFooter?.hidden).toBe(false);

    handle.close();
  });

  it("renders compact country picker, switches across IL/US/GB/FR datasets, updates bidi attributes, and supports Surprise Me", async () => {
    await setLocale("en");
    const mockInsightsLoader = vi.fn(async (rawName: string, country: GameCountry) => {
      const db = MOCK_DBS[country];
      const count = db.getCountForKey(rawName) ?? 0;
      return count > 0 ? buildMockInsights(rawName, country, count) : null;
    });

    const handle = openNameExplorerModal(root, {
      country: "IL",
      loadDatabase: async (country) => MOCK_DBS[country],
      insightsLoader: mockInsightsLoader,
      random: () => 0.45,
    });
    await flushMicrotasks();

    const picker = handle.element.querySelector<HTMLElement>("#name-explorer-country-toggle");
    expect(picker?.dataset.countryPickerMode).toBe("compact");

    const trigger = handle.element.querySelector<HTMLButtonElement>(
      "#btn-name-explorer-country-trigger",
    );
    const ilOption = handle.element.querySelector<HTMLButtonElement>(
      "#btn-name-explorer-country-IL",
    );
    const usOption = handle.element.querySelector<HTMLButtonElement>(
      "#btn-name-explorer-country-US",
    );
    const gbOption = handle.element.querySelector<HTMLButtonElement>(
      "#btn-name-explorer-country-GB",
    );
    const frOption = handle.element.querySelector<HTMLButtonElement>(
      "#btn-name-explorer-country-FR",
    );
    expect(trigger).not.toBeNull();
    expect(trigger?.className).toContain("min-h-[44px]");
    expect(trigger?.getAttribute("aria-expanded")).toBe("false");
    expect(trigger?.dataset.explorerCountry).toBe("IL");
    expect(ilOption?.getAttribute("aria-selected")).toBe("true");
    expect(usOption?.getAttribute("aria-selected")).toBe("false");
    expect(gbOption).not.toBeNull();
    expect(frOption).not.toBeNull();

    // Open picker and switch to USA
    trigger?.click();
    expect(trigger?.getAttribute("aria-expanded")).toBe("true");
    usOption?.click();
    await flushMicrotasks();

    expect(trigger?.getAttribute("aria-expanded")).toBe("false");
    expect(trigger?.dataset.explorerCountry).toBe("US");
    expect(usOption?.getAttribute("aria-selected")).toBe("true");
    expect(ilOption?.getAttribute("aria-selected")).toBe("false");
    const card = handle.element.querySelector("#name-explorer-insights-card");
    expect(card?.textContent).toContain("SSA");
    const usPill = handle.element.querySelector<HTMLButtonElement>("[data-explorer-suggestion]");
    expect(usPill?.querySelector('bdi[dir="ltr"][lang="en"]')).not.toBeNull();

    // Surprise Me picks a valid US name and updates search input
    const surpriseBtn = handle.element.querySelector<HTMLButtonElement>(
      "#btn-name-explorer-surprise",
    );
    const searchInput = handle.element.querySelector<HTMLInputElement>("#inp-name-explorer-search");
    surpriseBtn?.click();
    await flushMicrotasks();

    expect(searchInput?.value.length).toBeGreaterThan(0);
    expect(MOCK_US_DB.getCountForKey(searchInput?.value ?? "")).toBeGreaterThan(0);
    expect(searchInput?.getAttribute("dir")).toBe("ltr");
    expect(searchInput?.getAttribute("lang")).toBe("en");

    // Switch to UK and verify space-separated hyphenated autocomplete
    trigger?.click();
    gbOption?.click();
    await flushMicrotasks();
    expect(trigger?.dataset.explorerCountry).toBe("GB");
    if (searchInput) {
      searchInput.value = "lily r";
      searchInput.dispatchEvent(new Event("input", { bubbles: true }));
    }
    expect(
      handle.element.querySelector<HTMLButtonElement>('[data-explorer-suggestion="Lily-Rose"]'),
    ).not.toBeNull();

    // Switch to France and verify unaccented diacritic autocomplete
    trigger?.click();
    frOption?.click();
    await flushMicrotasks();
    expect(trigger?.dataset.explorerCountry).toBe("FR");
    if (searchInput) {
      searchInput.value = "cel";
      searchInput.dispatchEvent(new Event("input", { bubbles: true }));
    }
    const frFirstPill = handle.element.querySelector<HTMLButtonElement>(
      "[data-explorer-suggestion]",
    );
    expect(frFirstPill?.dataset.explorerSuggestion).toBe("Céline");

    handle.close();
  });

  it("closes only the country picker on Escape without closing the modal and cleans up global listeners on close", async () => {
    await setLocale("en");
    const addDocSpy = vi.spyOn(document, "addEventListener");
    const removeDocSpy = vi.spyOn(document, "removeEventListener");
    const addWinSpy = vi.spyOn(window, "addEventListener");
    const removeWinSpy = vi.spyOn(window, "removeEventListener");

    const handle = openNameExplorerModal(root, {
      country: "IL",
      loadDatabase: async (country) => MOCK_DBS[country],
      insightsLoader: async () => null,
    });
    await flushMicrotasks();

    const trigger = handle.element.querySelector<HTMLButtonElement>(
      "#btn-name-explorer-country-trigger",
    );
    const popup = handle.element.querySelector<HTMLElement>("#name-explorer-country-toggle-popup");
    expect(trigger).not.toBeNull();
    expect(popup).not.toBeNull();

    // Open picker and press Escape inside popup -> picker closes, modal stays open, focus returns to trigger
    trigger?.click();
    expect(trigger?.getAttribute("aria-expanded")).toBe("true");
    expect(popup?.hidden).toBe(false);

    popup?.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    );
    expect(trigger?.getAttribute("aria-expanded")).toBe("false");
    expect(popup?.hidden).toBe(true);
    expect(document.activeElement).toBe(trigger);
    expect(root.querySelector("#name-explorer-modal")).not.toBeNull();

    // Re-open picker and simulate native dialog cancel event -> picker closes, modal stays open
    trigger?.click();
    expect(trigger?.getAttribute("aria-expanded")).toBe("true");
    const cancelEvent = new Event("cancel", { cancelable: true });
    handle.element.dispatchEvent(cancelEvent);
    expect(cancelEvent.defaultPrevented).toBe(true);
    expect(trigger?.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(trigger);
    expect(root.querySelector("#name-explorer-modal")).not.toBeNull();

    // Re-open picker and close modal -> global pointerdown and resize listeners are removed
    trigger?.click();
    expect(addDocSpy.mock.calls.some(([type]) => type === "pointerdown")).toBe(true);
    expect(addWinSpy.mock.calls.some(([type]) => type === "resize")).toBe(true);

    const removePointerBefore = removeDocSpy.mock.calls.filter(
      ([type]) => type === "pointerdown",
    ).length;
    const removeResizeBefore = removeWinSpy.mock.calls.filter(([type]) => type === "resize").length;

    handle.close();

    expect(
      removeDocSpy.mock.calls.filter(([type]) => type === "pointerdown").length,
    ).toBeGreaterThan(removePointerBefore);
    expect(removeWinSpy.mock.calls.filter(([type]) => type === "resize").length).toBeGreaterThan(
      removeResizeBefore,
    );
  });

  it("shows empty state for unmatched names via showEmptyStateForSingleCandidate and supports retry on DB load failure", async () => {
    await setLocale("he");
    let shouldFail = true;
    const handle = openNameExplorerModal(root, {
      country: "IL",
      loadDatabase: async () => {
        if (shouldFail) {
          throw new Error("network down");
        }
        return MOCK_IL_DB;
      },
      insightsLoader: async () => null,
    });
    await flushMicrotasks();

    expect(handle.element.querySelector("#name-explorer-error")).not.toBeNull();
    shouldFail = false;
    handle.element.querySelector<HTMLButtonElement>("#btn-name-explorer-retry")?.click();
    await flushMicrotasks();

    expect(handle.element.querySelector("#name-explorer-error")).toBeNull();

    const searchInput = handle.element.querySelector<HTMLInputElement>("#inp-name-explorer-search");
    if (searchInput) {
      searchInput.value = "שםלאקיים";
      searchInput.dispatchEvent(new Event("input", { bubbles: true }));
      searchInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    }
    await flushMicrotasks();

    const card = handle.element.querySelector<HTMLElement>("#name-explorer-insights-card");
    expect(card).not.toBeNull();
    expect(card?.hidden).toBe(false);

    handle.close();
  });

  it("debounces and announces zero-match queries once via dialog announcer without moving focus, resets on recovery/clear/country switch, and cancels on close", async () => {
    await setLocale("en");
    vi.useFakeTimers();
    const politeSpy = vi.spyOn(announcer, "announcePolite");

    const handle = openNameExplorerModal(root, {
      country: "US",
      loadDatabase: async (country) => MOCK_DBS[country],
      insightsLoader: async () => null,
    });

    try {
      await flushMicrotasks();
      politeSpy.mockClear();

      const searchInput = handle.element.querySelector<HTMLInputElement>(
        "#inp-name-explorer-search",
      )!;
      searchInput.focus();
      const expectedMsg = t("modals.explorer.noMatches");

      // Rapidly typing unmatched characters debounces into a single announcement
      searchInput.value = "zz";
      searchInput.dispatchEvent(new Event("input", { bubbles: true }));
      vi.advanceTimersByTime(150);
      expect(politeSpy).not.toHaveBeenCalled();

      searchInput.value = "zzz";
      searchInput.dispatchEvent(new Event("input", { bubbles: true }));
      vi.advanceTimersByTime(150);
      expect(politeSpy).not.toHaveBeenCalled();

      expect(handle.element.querySelector("#name-explorer-no-matches")?.textContent).toBe(
        expectedMsg,
      );
      expect(document.activeElement).toBe(searchInput);

      vi.advanceTimersByTime(150);
      expect(politeSpy).toHaveBeenCalledTimes(1);
      expect(politeSpy).toHaveBeenLastCalledWith(expectedMsg);
      const activeScope = getActiveAnnouncerElement();
      expect(activeScope).not.toBeNull();
      expect(handle.element.contains(activeScope)).toBe(true);
      expect(activeScope?.textContent).toContain(expectedMsg);
      expect(document.activeElement).toBe(searchInput);

      // Additional unmatched keystrokes while still in zero-match state do not re-announce
      searchInput.value = "zzzz";
      searchInput.dispatchEvent(new Event("input", { bubbles: true }));
      vi.advanceTimersByTime(500);
      expect(politeSpy).toHaveBeenCalledTimes(1);

      // Matching query resets zero-match guard so next empty transition announces again
      searchInput.value = "Noah";
      searchInput.dispatchEvent(new Event("input", { bubbles: true }));
      expect(handle.element.querySelector("#name-explorer-no-matches")).toBeNull();

      searchInput.value = "qqq";
      searchInput.dispatchEvent(new Event("input", { bubbles: true }));
      vi.advanceTimersByTime(300);
      expect(politeSpy).toHaveBeenCalledTimes(2);
      expect(politeSpy).toHaveBeenLastCalledWith(expectedMsg);

      // Clearing query resets zero-match guard
      searchInput.value = "";
      searchInput.dispatchEvent(new Event("input", { bubbles: true }));
      searchInput.value = "vvv";
      searchInput.dispatchEvent(new Event("input", { bubbles: true }));
      vi.advanceTimersByTime(300);
      expect(politeSpy).toHaveBeenCalledTimes(3);

      // Switching country resets zero-match guard
      handle.element
        .querySelector<HTMLButtonElement>("#btn-name-explorer-country-trigger")
        ?.click();
      handle.element.querySelector<HTMLButtonElement>("#btn-name-explorer-country-IL")?.click();
      await flushMicrotasks();
      politeSpy.mockClear();

      searchInput.value = "ששש";
      searchInput.dispatchEvent(new Event("input", { bubbles: true }));
      vi.advanceTimersByTime(300);
      expect(politeSpy).toHaveBeenCalledTimes(1);
      expect(politeSpy).toHaveBeenLastCalledWith(expectedMsg);

      // Closing modal while debounce timer is pending cancels announcement
      searchInput.value = "";
      searchInput.dispatchEvent(new Event("input", { bubbles: true }));
      politeSpy.mockClear();
      searchInput.value = "שששש";
      searchInput.dispatchEvent(new Event("input", { bubbles: true }));
      vi.advanceTimersByTime(100);
      handle.close();
      vi.advanceTimersByTime(500);
      expect(politeSpy).not.toHaveBeenCalled();
    } finally {
      handle.close();
      vi.useRealTimers();
    }
  });

  it("uses type=text with search hints, toggles custom clear button with localized aria-label, and resets bidi/focus/suggestions on clear", async () => {
    await setLocale("en");
    const handle = openNameExplorerModal(root, {
      country: "IL",
      loadDatabase: async (country) => MOCK_DBS[country],
      insightsLoader: async (rawName, country) => {
        const count = MOCK_DBS[country].getCountForKey(rawName) ?? 0;
        return count > 0 ? buildMockInsights(rawName, country, count) : null;
      },
    });
    await flushMicrotasks();

    const searchInput = handle.element.querySelector<HTMLInputElement>("#inp-name-explorer-search");
    const clearBtn = handle.element.querySelector<HTMLButtonElement>("#btn-name-explorer-clear");
    expect(searchInput).not.toBeNull();
    expect(clearBtn).not.toBeNull();

    expect(searchInput?.type).toBe("text");
    expect(searchInput?.getAttribute("inputmode")).toBe("search");
    expect(searchInput?.getAttribute("enterkeyhint")).toBe("search");
    expect(searchInput?.className).toContain("ps-10");
    expect(searchInput?.className).toContain("pe-12");

    expect(clearBtn?.className).toContain("end-1");
    expect(clearBtn?.className).toContain("min-h-[44px]");
    expect(clearBtn?.className).toContain("min-w-[44px]");
    expect(clearBtn?.getAttribute("aria-label")).toBe(t("modals.explorer.clearSearchAria"));
    expect(clearBtn?.hidden).toBe(true);

    // Empty input follows EN UI locale direction
    expect(searchInput?.getAttribute("dir")).toBe("ltr");
    expect(searchInput?.getAttribute("lang")).toBe("en");

    // Typing Hebrew switches input direction to IL script and reveals custom clear button
    if (searchInput) {
      searchInput.value = "נועם";
      searchInput.dispatchEvent(new Event("input", { bubbles: true }));
    }
    expect(searchInput?.getAttribute("dir")).toBe("rtl");
    expect(searchInput?.getAttribute("lang")).toBe("he");
    expect(clearBtn?.hidden).toBe(false);

    // Activating custom clear button empties input, resets bidi to UI locale, focuses input, and restores default suggestions
    clearBtn?.click();
    expect(searchInput?.value).toBe("");
    expect(searchInput?.getAttribute("dir")).toBe("ltr");
    expect(searchInput?.getAttribute("lang")).toBe("en");
    expect(clearBtn?.hidden).toBe(true);
    expect(document.activeElement).toBe(searchInput);
    expect(handle.element.querySelectorAll("[data-explorer-suggestion]")).toHaveLength(8);

    handle.close();

    // Verify Hebrew UI localized aria-label with US dataset
    await setLocale("he");
    const heHandle = openNameExplorerModal(root, {
      country: "US",
      loadDatabase: async (country) => MOCK_DBS[country],
      insightsLoader: async () => null,
    });
    await flushMicrotasks();
    const heClearBtn = heHandle.element.querySelector<HTMLButtonElement>(
      "#btn-name-explorer-clear",
    );
    expect(heClearBtn?.getAttribute("aria-label")).toBe(t("modals.explorer.clearSearchAria"));
    expect(heClearBtn?.getAttribute("aria-label")).toBe("ניקוי חיפוש");
    heHandle.close();
  });

  it("syncs search input wrapper dir (without lang) across empty state, cross-script typing, clear, country switch, and initialName", async () => {
    // 1. EN UI + IL dataset: empty -> ltr, typing Hebrew -> rtl, clear -> ltr
    await setLocale("en");
    const enIlHandle = openNameExplorerModal(root, {
      country: "IL",
      loadDatabase: async (country) => MOCK_DBS[country],
      insightsLoader: async () => null,
    });
    const enIlInput = enIlHandle.element.querySelector<HTMLInputElement>(
      "#inp-name-explorer-search",
    )!;
    const enIlWrapper = enIlInput.parentElement!;
    const enIlClear = enIlHandle.element.querySelector<HTMLButtonElement>(
      "#btn-name-explorer-clear",
    )!;

    expect(enIlInput.getAttribute("dir")).toBe("ltr");
    expect(enIlWrapper.getAttribute("dir")).toBe("ltr");
    expect(enIlWrapper.getAttribute("lang")).toBeNull();

    enIlInput.value = "נועם";
    enIlInput.dispatchEvent(new Event("input", { bubbles: true }));
    expect(enIlInput.getAttribute("dir")).toBe("rtl");
    expect(enIlInput.getAttribute("lang")).toBe("he");
    expect(enIlWrapper.getAttribute("dir")).toBe("rtl");
    expect(enIlWrapper.getAttribute("lang")).toBeNull();

    enIlClear.click();
    expect(enIlInput.value).toBe("");
    expect(enIlInput.getAttribute("dir")).toBe("ltr");
    expect(enIlWrapper.getAttribute("dir")).toBe("ltr");
    expect(enIlWrapper.getAttribute("lang")).toBeNull();
    enIlHandle.close();

    // 2. HE UI + US dataset: empty -> rtl, typing Latin -> ltr, switching country to IL -> rtl, clearing -> rtl
    await setLocale("he");
    const heUsHandle = openNameExplorerModal(root, {
      country: "US",
      loadDatabase: async (country) => MOCK_DBS[country],
      insightsLoader: async () => null,
    });
    await flushMicrotasks();

    const heUsInput = heUsHandle.element.querySelector<HTMLInputElement>(
      "#inp-name-explorer-search",
    )!;
    const heUsWrapper = heUsInput.parentElement!;
    expect(heUsInput.getAttribute("dir")).toBe("rtl");
    expect(heUsWrapper.getAttribute("dir")).toBe("rtl");
    expect(heUsWrapper.getAttribute("lang")).toBeNull();

    heUsInput.value = "Noah";
    heUsInput.dispatchEvent(new Event("input", { bubbles: true }));
    expect(heUsInput.getAttribute("dir")).toBe("ltr");
    expect(heUsInput.getAttribute("lang")).toBe("en");
    expect(heUsWrapper.getAttribute("dir")).toBe("ltr");
    expect(heUsWrapper.getAttribute("lang")).toBeNull();

    // Switching country to IL carries query and flips wrapper back to rtl
    heUsHandle.element
      .querySelector<HTMLButtonElement>("#btn-name-explorer-country-trigger")
      ?.click();
    heUsHandle.element.querySelector<HTMLButtonElement>("#btn-name-explorer-country-IL")?.click();
    await flushMicrotasks();
    expect(heUsInput.getAttribute("dir")).toBe("rtl");
    expect(heUsWrapper.getAttribute("dir")).toBe("rtl");
    expect(heUsWrapper.getAttribute("lang")).toBeNull();

    // Clearing via input event keeps wrapper in HE UI rtl even after switching back to US
    heUsInput.value = "";
    heUsInput.dispatchEvent(new Event("input", { bubbles: true }));
    heUsHandle.element
      .querySelector<HTMLButtonElement>("#btn-name-explorer-country-trigger")
      ?.click();
    heUsHandle.element.querySelector<HTMLButtonElement>("#btn-name-explorer-country-US")?.click();
    await flushMicrotasks();
    expect(heUsInput.getAttribute("dir")).toBe("rtl");
    expect(heUsWrapper.getAttribute("dir")).toBe("rtl");
    expect(heUsWrapper.getAttribute("lang")).toBeNull();
    heUsHandle.close();

    // 3. Pre-populated initialName opens with wrapper synced immediately on mount
    const preloadedHeUs = openNameExplorerModal(root, {
      country: "US",
      initialName: "Noah",
      loadDatabase: async (country) => MOCK_DBS[country],
      insightsLoader: async () => null,
    });
    const preloadedInput = preloadedHeUs.element.querySelector<HTMLInputElement>(
      "#inp-name-explorer-search",
    )!;
    expect(preloadedInput.getAttribute("dir")).toBe("ltr");
    expect(preloadedInput.parentElement?.getAttribute("dir")).toBe("ltr");
    expect(preloadedInput.parentElement?.getAttribute("lang")).toBeNull();
    preloadedHeUs.close();
  });

  it("hides stale insights card on zero-match query, renders compact empty-state card with Clear search and Surprise me, and closes on Escape with typed text", async () => {
    await setLocale("en");
    const handle = openNameExplorerModal(root, {
      country: "IL",
      loadDatabase: async (country) => MOCK_DBS[country],
      insightsLoader: async (rawName, country) => {
        const count = MOCK_DBS[country].getCountForKey(rawName) ?? 0;
        return count > 0 ? buildMockInsights(rawName, country, count) : null;
      },
      random: () => 0.25,
    });
    await flushMicrotasks();

    const searchInput = handle.element.querySelector<HTMLInputElement>("#inp-name-explorer-search");
    const insightsSlot = handle.element.querySelector<HTMLElement>("#name-explorer-insights-slot");
    expect(insightsSlot?.hidden).toBe(false);
    expect(handle.element.querySelector("#name-explorer-insights-card")).not.toBeNull();

    // Typing a zero-match query hides stale insights card and renders compact empty-state card
    if (searchInput) {
      searchInput.value = "zzzznotaname999";
      searchInput.dispatchEvent(new Event("input", { bubbles: true }));
    }
    expect(insightsSlot?.hidden).toBe(true);
    expect(handle.element.querySelector("#name-explorer-empty-state")).not.toBeNull();
    expect(handle.element.querySelector("#name-explorer-no-matches")?.textContent).toBe(
      t("modals.explorer.noMatches"),
    );

    const emptyClearBtn = handle.element.querySelector<HTMLButtonElement>(
      "#btn-name-explorer-empty-clear",
    );
    const emptySurpriseBtn = handle.element.querySelector<HTMLButtonElement>(
      "#btn-name-explorer-empty-surprise",
    );
    expect(emptyClearBtn).not.toBeNull();
    expect(emptySurpriseBtn).not.toBeNull();

    // Clicking empty-state Clear search restores input focus, default suggestions, and insights card
    emptyClearBtn?.click();
    expect(searchInput?.value).toBe("");
    expect(document.activeElement).toBe(searchInput);
    expect(insightsSlot?.hidden).toBe(false);
    expect(handle.element.querySelector("#name-explorer-empty-state")).toBeNull();
    expect(handle.element.querySelectorAll("[data-explorer-suggestion]")).toHaveLength(8);

    // Re-enter zero-match state and click empty-state Surprise me -> picks a name and restores insights card
    if (searchInput) {
      searchInput.value = "zzzznotaname999";
      searchInput.dispatchEvent(new Event("input", { bubbles: true }));
    }
    expect(insightsSlot?.hidden).toBe(true);
    handle.element.querySelector<HTMLButtonElement>("#btn-name-explorer-empty-surprise")?.click();
    await flushMicrotasks();

    expect(searchInput?.value).not.toBe("zzzznotaname999");
    expect(searchInput?.value.length).toBeGreaterThan(0);
    expect(insightsSlot?.hidden).toBe(false);
    expect(handle.element.querySelector("#name-explorer-empty-state")).toBeNull();

    // With non-empty text and focus in search input (and picker closed), cancel event closes the modal
    searchInput?.focus();
    const cancelEvent = new Event("cancel", { cancelable: true });
    handle.element.dispatchEvent(cancelEvent);
    expect(root.querySelector("#name-explorer-modal")).toBeNull();
  });

  it("invokes searchNameDatabaseSuggestions only once on Enter when the query already matches the top suggestion or has zero matches", async () => {
    await setLocale("en");
    const handle = openNameExplorerModal(root, {
      country: "US",
      loadDatabase: async (country) => MOCK_DBS[country],
      insightsLoader: async () => null,
    });
    await flushMicrotasks();

    const searchInput = handle.element.querySelector<HTMLInputElement>(
      "#inp-name-explorer-search",
    )!;
    const searchSpy = vi.spyOn(nameExplorerSearch, "searchNameDatabaseSuggestions");

    // Pressing Enter when query already equals the top suggestion ("Noah") calls search once
    searchInput.value = "Noah";
    searchSpy.mockClear();
    searchInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expect(searchSpy).toHaveBeenCalledTimes(1);
    expect(searchInput.value).toBe("Noah");

    // Pressing Enter on a zero-match query also calls search only once
    searchInput.value = "Zzznotfound";
    searchSpy.mockClear();
    searchInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expect(searchSpy).toHaveBeenCalledTimes(1);
    expect(searchInput.value).toBe("Zzznotfound");

    handle.close();
  });

  it("schedules idle index pre-warming on dataset load and cancels pending idle callbacks on country switch and close", async () => {
    await setLocale("en");
    const idleCallbacks = new Map<number, (deadline: { timeRemaining: () => number }) => void>();
    let nextIdleId = 1;
    const requestIdleSpy = vi.fn((cb: (deadline: { timeRemaining: () => number }) => void) => {
      const id = nextIdleId++;
      idleCallbacks.set(id, cb);
      return id;
    });
    const cancelIdleSpy = vi.fn((id: number) => {
      idleCallbacks.delete(id);
    });

    const originalReq = (globalThis as Record<string, unknown>).requestIdleCallback;
    const originalCancel = (globalThis as Record<string, unknown>).cancelIdleCallback;
    (globalThis as Record<string, unknown>).requestIdleCallback = requestIdleSpy;
    (globalThis as Record<string, unknown>).cancelIdleCallback = cancelIdleSpy;

    try {
      const freshFrDb = createNameDatabase(
        { Céline: 168400, Celestine: 15970, "Jean-Luc": 135600 },
        { country: "FR" },
      );
      const freshChDb = createNameDatabase(
        { Maria: 73705, Jürgen: 2369, Angèle: 426 },
        { country: "CH" },
      );

      const handle = openNameExplorerModal(root, {
        country: "FR",
        loadDatabase: async (country) => (country === "CH" ? freshChDb : freshFrDb),
        insightsLoader: async () => null,
      });
      await flushMicrotasks();

      expect(requestIdleSpy).toHaveBeenCalledTimes(1);
      const firstId = requestIdleSpy.mock.results[0]?.value as number;
      expect(idleCallbacks.has(firstId)).toBe(true);

      // Switching countries cancels the pending FR idle warmup and schedules CH idle warmup
      handle.element
        .querySelector<HTMLButtonElement>("#btn-name-explorer-country-trigger")
        ?.click();
      handle.element.querySelector<HTMLButtonElement>("#btn-name-explorer-country-CH")?.click();
      await flushMicrotasks();

      expect(cancelIdleSpy).toHaveBeenCalledWith(firstId);
      expect(requestIdleSpy).toHaveBeenCalledTimes(2);
      const secondId = requestIdleSpy.mock.results[1]?.value as number;
      expect(idleCallbacks.has(secondId)).toBe(true);

      // Closing the modal cancels the pending CH idle warmup
      handle.close();
      expect(cancelIdleSpy).toHaveBeenCalledWith(secondId);
      expect(idleCallbacks.size).toBe(0);
    } finally {
      if (originalReq === undefined) {
        delete (globalThis as Record<string, unknown>).requestIdleCallback;
      } else {
        (globalThis as Record<string, unknown>).requestIdleCallback = originalReq;
      }
      if (originalCancel === undefined) {
        delete (globalThis as Record<string, unknown>).cancelIdleCallback;
      } else {
        (globalThis as Record<string, unknown>).cancelIdleCallback = originalCancel;
      }
    }
  });
});

describe("Daily Summary clickable answers and Home/Header integration", () => {
  let root: HTMLElement;

  beforeEach(async () => {
    history.replaceState({}, "", "/");
    localStorage.clear();
    markHowToPlaySeen();
    await ensureDeferredHebrewCatalog();
    await ensureDeferredEnglishCatalog();
    root = document.createElement("div");
    document.body.appendChild(root);
  });

  afterEach(() => {
    resetI18nForTests();
    localStorage.clear();
    root.remove();
    vi.restoreAllMocks();
  });

  it("renders submitted answers in openDailySummaryModal as buttons (excluding no_submission) and invokes onInspectName", async () => {
    await setLocale("en");
    const details: DailyRoundDetail[] = [
      {
        constraintId: "none",
        submittedName: "נועם",
        canonicalName: "נועם",
        count: 42810,
        status: "valid",
        points: 100,
        outcome: "familiar",
      },
      {
        constraintId: "unisex",
        submittedName: "",
        canonicalName: "",
        count: 0,
        status: "no_submission",
        points: 0,
        outcome: "miss",
      },
    ];
    const result: DailyChallengeResult = {
      dateKey: "2026-03-15",
      puzzleNumber: 364,
      score: 100,
      rank: 2,
      rounds: ["familiar", "miss"],
      roundDetails: details,
      completedAt: Date.UTC(2026, 2, 15, 10, 0, 0),
    };
    const onInspectName = vi.fn();

    const modal = openDailySummaryModal(root, {
      result,
      currentStreak: 1,
      bestStreak: 1,
      shareUrl: "https://namesis.app/",
      country: "IL",
      locale: "en",
      onNotify: vi.fn(),
      onInspectName,
    });

    modal.element.querySelector<HTMLButtonElement>("#btn-daily-modal-review-toggle")?.click();

    const row1Btn = modal.element.querySelector<HTMLButtonElement>(
      '[data-daily-review-round="1"] button[data-daily-review-inspect-name]',
    );
    const row2Btn = modal.element.querySelector<HTMLButtonElement>(
      '[data-daily-review-round="2"] button[data-daily-review-inspect-name]',
    );
    expect(row1Btn).not.toBeNull();
    expect(row1Btn?.dataset.dailyReviewInspectName).toBe("נועם");
    // WCAG 2.2 SC 3.1.2: inspect button inherits active UI locale (en); dataset lang/dir stay scoped to inner <bdi>
    expect(row1Btn?.getAttribute("lang")).toBeNull();
    expect(row1Btn?.getAttribute("dir")).toBeNull();
    const innerBdi = row1Btn?.querySelector("bdi");
    expect(innerBdi?.getAttribute("lang")).toBe("he");
    expect(innerBdi?.getAttribute("dir")).toBe("rtl");
    expect(innerBdi?.textContent).toBe("נועם");
    expect(row2Btn).toBeNull();

    row1Btn?.click();
    expect(onInspectName).toHaveBeenCalledWith("נועם", "IL", 1);

    modal.close();
  });

  it("shows Explore Names on Home/Header, hides it inside an active Solo match, and restores Daily Summary focus on close", async () => {
    await setLocale("en");
    const todayKey = getDailyDateKey(undefined, "IL");
    recordDailyChallengeResult(
      {
        dateKey: todayKey,
        puzzleNumber: 366,
        score: 220,
        rank: 1,
        rounds: ["very_rare", "miss"],
        roundDetails: [
          {
            constraintId: "none",
            submittedName: "נועם",
            canonicalName: "נועם",
            count: 42810,
            status: "valid",
            points: 220,
            outcome: "very_rare",
          },
          {
            constraintId: "unisex",
            submittedName: "",
            canonicalName: "",
            count: 0,
            status: "no_submission",
            points: 0,
            outcome: "miss",
          },
        ],
      },
      undefined,
      "IL",
    );

    const dispose = mountNamesisApp(root);
    try {
      const headerExploreBtn = root.querySelector<HTMLButtonElement>("#btn-explore-names");
      const homeExploreBtn = root.querySelector<HTMLButtonElement>("#btn-home-explore-names");
      expect(headerExploreBtn).not.toBeNull();
      expect(headerExploreBtn?.hidden).toBe(false);
      expect(homeExploreBtn).toBeNull();

      // Opening from header button launches Name Explorer modal
      headerExploreBtn?.click();
      await flushMicrotasks();
      const explorerDialog = root.querySelector<HTMLDialogElement>("#name-explorer-modal");
      expect(explorerDialog).not.toBeNull();
      explorerDialog?.querySelector<HTMLButtonElement>(".namesis-dialog-close-btn")?.click();
      expect(root.querySelector("#name-explorer-modal")).toBeNull();

      // Opening Daily Summary -> clicking submitted answer -> opens Name Explorer pre-loaded -> closing restores Daily Summary & focus
      root.querySelector<HTMLButtonElement>("#btn-daily-challenge")?.click();
      await flushMicrotasks();
      const summaryModal = root.querySelector<HTMLDialogElement>("#daily-summary-modal");
      expect(summaryModal).not.toBeNull();
      summaryModal?.querySelector<HTMLButtonElement>("#btn-daily-modal-review-toggle")?.click();
      const answerBtn = summaryModal?.querySelector<HTMLButtonElement>(
        '[data-daily-review-round="1"] button[data-daily-review-inspect-name="נועם"]',
      );
      expect(answerBtn).not.toBeNull();
      answerBtn?.click();
      await flushMicrotasks();

      const preloadedExplorer = root.querySelector<HTMLDialogElement>("#name-explorer-modal");
      expect(preloadedExplorer).not.toBeNull();
      expect(
        preloadedExplorer?.querySelector<HTMLInputElement>("#inp-name-explorer-search")?.value,
      ).toBe("נועם");

      // Closing via close button restores Daily Summary with review expanded and focus on round 1 answer button
      preloadedExplorer?.querySelector<HTMLButtonElement>(".namesis-dialog-close-btn")?.click();
      await flushMicrotasks();

      const reopenedSummary = root.querySelector<HTMLDialogElement>("#daily-summary-modal");
      expect(reopenedSummary).not.toBeNull();
      const reopenedPanel = reopenedSummary?.querySelector<HTMLElement>(
        "#daily-modal-review-panel",
      );
      expect(reopenedPanel?.classList.contains("hidden")).toBe(false);
      const restoredBtn = reopenedSummary?.querySelector<HTMLButtonElement>(
        '[data-daily-review-round="1"] button[data-daily-review-inspect-name="נועם"]',
      );
      expect(document.activeElement).toBe(restoredBtn);

      reopenedSummary?.querySelector<HTMLButtonElement>(".namesis-dialog-close-btn")?.click();

      // Entering a Solo match hides header Explore Names button and blocks modal launch
      root.querySelector<HTMLButtonElement>("#btn-solo-quick-play")?.click();
      await flushMicrotasks(10);

      expect(headerExploreBtn?.hidden).toBe(true);
      // Even if clicked programmatically while in a room, modal does not open
      headerExploreBtn?.click();
      await flushMicrotasks();
      expect(root.querySelector("#name-explorer-modal")).toBeNull();
    } finally {
      dispose();
    }
  });

  it("offers a one-click cached fallback country button alongside Retry on offline load failure and updates live", async () => {
    await setLocale("en", { persist: false, includeDeferred: true });
    const root = document.createElement("div");
    document.body.appendChild(root);

    const loadDatabase = vi.fn(async (country: GameCountry) => {
      if (country === "US") {
        throw new Error("offline network failure");
      }
      return MOCK_DBS[country];
    });
    const onDatasetLoaded = vi.fn();

    const modal = openNameExplorerModal(root, {
      country: "US",
      isOffline: true,
      offlinePackReadiness: {
        IL: true,
        US: false,
        GB: true,
        FR: false,
        CA: false,
        IE: false,
        CH: false,
        AT: false,
      },
      loadDatabase,
      insightsLoader: async () => null,
      onDatasetLoaded,
    });
    await flushMicrotasks(6);

    // Priority order matches Home syncOfflineNotice: DEFAULT_COUNTRY_CODE (IL) first
    const errorEl = modal.element.querySelector<HTMLElement>("#name-explorer-error");
    const retryBtn = modal.element.querySelector<HTMLButtonElement>("#btn-name-explorer-retry");
    const switchBtn = modal.element.querySelector<HTMLButtonElement>(
      "#btn-name-explorer-offline-switch",
    );
    expect(errorEl).not.toBeNull();
    expect(retryBtn).not.toBeNull();
    expect(switchBtn).not.toBeNull();
    expect(switchBtn?.dataset["fallbackCountry"]).toBe("IL");
    expect(switchBtn?.className).toContain("min-h-[44px]");
    expect(switchBtn?.textContent).toContain("Israel");

    // Live readiness update without IL falls back to next cached country (GB)
    modal.setOfflineStatus({
      offline: true,
      readiness: {
        IL: false,
        US: false,
        GB: true,
        FR: false,
        CA: false,
        IE: false,
        CH: false,
        AT: false,
      },
    });
    const updatedSwitchBtn = modal.element.querySelector<HTMLButtonElement>(
      "#btn-name-explorer-offline-switch",
    );
    expect(updatedSwitchBtn?.dataset["fallbackCountry"]).toBe("GB");
    expect(updatedSwitchBtn?.textContent).toContain("UK");

    // Clicking the fallback button switches country and loads the cached GB dataset in one click
    updatedSwitchBtn?.click();
    await flushMicrotasks(6);

    expect(loadDatabase).toHaveBeenCalledWith("GB");
    expect(onDatasetLoaded).toHaveBeenCalledWith("GB");
    expect(modal.element.querySelector("#name-explorer-error")).toBeNull();
    expect(
      modal.element.querySelector<HTMLButtonElement>("#btn-name-explorer-country-trigger")?.dataset[
        "explorerCountry"
      ],
    ).toBe("GB");

    // Picker badges reflect cached status
    const gbBadge = modal.element.querySelector<HTMLElement>(
      '#btn-name-explorer-country-GB [data-country-offline-badge="ready"]',
    );
    const usBadge = modal.element.querySelector<HTMLElement>(
      '#btn-name-explorer-country-US [data-country-offline-badge="needs-internet"]',
    );
    expect(gbBadge).not.toBeNull();
    expect(usBadge).not.toBeNull();

    modal.close();
  });
});
