import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getCountryMeta } from "@/data/countryMeta";
import { resetI18nForTests, setLocale } from "@/i18n";
import { GAME_COUNTRIES } from "@/types";
import { type CountryPickerOption, createCountryPicker } from "./countryPicker";
import { createCompactCountryPickerShell, HOME_COMPACT_TRIGGER_CLASS } from "./countryPickerInline";
import { normalizeCountrySearchText } from "./countryPickerSearch";

const TWO_COUNTRIES: readonly CountryPickerOption<string>[] = [
  { code: "IL", flag: "🇮🇱", shortLabel: "ישראל" },
  { code: "US", flag: "🇺🇸", shortLabel: "ארה״ב" },
];

const THREE_COUNTRIES: readonly CountryPickerOption<string>[] = [
  { code: "IL", flag: "🇮🇱", shortLabel: "Israel" },
  { code: "US", flag: "🇺🇸", shortLabel: "USA" },
  { code: "GB", flag: "🇬🇧", shortLabel: "UK" },
];

const EIGHT_COUNTRIES: readonly CountryPickerOption<string>[] = [
  { code: "IL", flag: "🇮🇱", shortLabel: "Israel" },
  { code: "US", flag: "🇺🇸", shortLabel: "USA" },
  { code: "GB", flag: "🇬🇧", shortLabel: "UK" },
  { code: "CA", flag: "🇨🇦", shortLabel: "Canada" },
  { code: "AU", flag: "🇦🇺", shortLabel: "Australia" },
  { code: "FR", flag: "🇫🇷", shortLabel: "France" },
  { code: "DE", flag: "🇩🇪", shortLabel: "Germany" },
  { code: "JP", flag: "🇯🇵", shortLabel: "Japan" },
];

describe("shared countryPicker component", () => {
  beforeEach(() => {
    document.body.innerHTML = "";
    resetI18nForTests();
  });

  afterEach(() => {
    document.body.innerHTML = "";
    resetI18nForTests();
  });

  it("renders direct inline toggle buttons when countries.length <= 2 preserving IDs and data attributes", () => {
    const onChange = vi.fn();
    const picker = createCountryPicker({
      id: "home-country-selector",
      ariaLabel: "Choose country",
      countries: TWO_COUNTRIES,
      selected: "IL",
      variant: "home",
      datasetAttr: "homeCountry",
      buttonIdPrefix: "btn-home-country",
      onChange,
    });
    document.body.appendChild(picker.element);

    expect(picker.isCompact()).toBe(false);
    expect(picker.element.id).toBe("home-country-selector");
    expect(picker.element.getAttribute("role")).toBe("group");

    const ilBtn = picker.element.querySelector<HTMLButtonElement>("#btn-home-country-IL");
    const usBtn = picker.element.querySelector<HTMLButtonElement>("#btn-home-country-US");
    expect(ilBtn).not.toBeNull();
    expect(usBtn).not.toBeNull();
    expect(ilBtn?.dataset["homeCountry"]).toBe("IL");
    expect(usBtn?.dataset["homeCountry"]).toBe("US");
    expect(ilBtn?.getAttribute("aria-pressed")).toBe("true");
    expect(usBtn?.getAttribute("aria-pressed")).toBe("false");
    expect(ilBtn?.className).toContain("min-h-[44px]");

    usBtn!.click();
    expect(onChange).toHaveBeenCalledWith("US");
    expect(usBtn?.getAttribute("aria-pressed")).toBe("true");
    expect(ilBtn?.getAttribute("aria-pressed")).toBe("false");

    picker.dispose();
  });

  it("renders compact trigger and accessible listbox for 3 and 8 countries with keyboard navigation and focus restoration", () => {
    for (const countryList of [THREE_COUNTRIES, EIGHT_COUNTRIES]) {
      document.body.innerHTML = "";
      const onChange = vi.fn();
      const picker = createCountryPicker({
        id: "lobby-country-selector",
        ariaLabel: "Dataset country",
        countries: countryList,
        selected: "IL",
        variant: "lobby",
        datasetAttr: "lobbyCountry",
        buttonIdPrefix: "btn-lobby-country",
        onChange,
      });
      document.body.appendChild(picker.element);

      expect(picker.isCompact()).toBe(true);
      expect(picker.element.id).toBe("lobby-country-selector");

      const trigger = picker.element.querySelector<HTMLButtonElement>("#btn-lobby-country-trigger");
      expect(trigger).not.toBeNull();
      expect(trigger?.className).toContain("min-h-[44px]");
      expect(trigger?.getAttribute("aria-haspopup")).toBe("listbox");
      expect(trigger?.getAttribute("aria-expanded")).toBe("false");
      expect(trigger?.dataset["lobbyCountry"]).toBe("IL");
      expect(trigger?.textContent).toContain("Israel");

      // Open with Enter key
      trigger!.focus();
      trigger!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      expect(picker.isOpen()).toBe(true);
      expect(trigger?.getAttribute("aria-expanded")).toBe("true");

      const listbox = picker.element.querySelector<HTMLElement>('[role="listbox"]');
      const options = Array.from(
        picker.element.querySelectorAll<HTMLButtonElement>('[role="option"]'),
      );
      expect(listbox).not.toBeNull();
      expect(options).toHaveLength(countryList.length);
      expect(options.every((opt) => opt.className.includes("min-h-[44px]"))).toBe(true);
      expect(options[0]?.getAttribute("aria-selected")).toBe("true");
      expect(document.activeElement).toBe(options[0]);

      // ArrowDown moves focus to next option; Enter selects and restores focus to trigger
      listbox!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
      expect(document.activeElement).toBe(options[1]);
      listbox!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
      expect(document.activeElement).toBe(options[2]);
      listbox!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }));
      expect(document.activeElement).toBe(options[1]);

      listbox!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      expect(onChange).toHaveBeenCalledWith("US");
      expect(picker.isOpen()).toBe(false);
      expect(trigger?.getAttribute("aria-expanded")).toBe("false");
      expect(trigger?.dataset["lobbyCountry"]).toBe("US");
      expect(trigger?.textContent).toContain("USA");
      expect(document.activeElement).toBe(trigger);

      // Space opens again, Escape closes and restores focus to trigger
      trigger!.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true }));
      expect(picker.isOpen()).toBe(true);
      listbox!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      expect(picker.isOpen()).toBe(false);
      expect(document.activeElement).toBe(trigger);

      // Tab closes popup cleanly
      trigger!.click();
      expect(picker.isOpen()).toBe(true);
      listbox!.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true }));
      expect(picker.isOpen()).toBe(false);

      // Click outside dismisses popup
      trigger!.click();
      expect(picker.isOpen()).toBe(true);
      const outside = document.createElement("button");
      document.body.appendChild(outside);
      outside.dispatchEvent(new Event("pointerdown", { bubbles: true }));
      expect(picker.isOpen()).toBe(false);

      picker.dispose();
    }
  });

  it("renders a compact trigger shell matching home geometry with a hidden toggleable fallback list", () => {
    const onChange = vi.fn();
    const shell = createCompactCountryPickerShell({
      id: "home-country-selector",
      ariaLabel: "Choose country",
      countries: THREE_COUNTRIES,
      selected: "IL",
      variant: "home",
      datasetAttr: "homeCountry",
      buttonIdPrefix: "btn-home-country",
      onChange,
    });
    document.body.appendChild(shell.element);

    expect(shell.element.id).toBe("home-country-selector");
    expect(shell.element.className).toBe("relative inline-block max-w-full");
    expect(shell.element.dataset["countryPickerMode"]).toBe("compact");
    expect(shell.element.dataset["countryPickerShell"]).toBe("true");
    expect(shell.isOpen?.()).toBe(false);

    const trigger = shell.element.querySelector<HTMLButtonElement>("#btn-home-country-trigger");
    expect(trigger).not.toBeNull();
    expect(trigger?.className).toBe(HOME_COMPACT_TRIGGER_CLASS);
    expect(trigger?.className).toContain("min-h-[44px]");
    expect(trigger?.getAttribute("aria-haspopup")).toBe("listbox");
    expect(trigger?.getAttribute("aria-expanded")).toBe("false");
    expect(trigger?.dataset["homeCountry"]).toBe("IL");
    expect(shell.getFocusTarget()).toBe(trigger);

    const fallback = shell.element.querySelector<HTMLElement>("#home-country-selector-fallback");
    expect(fallback).not.toBeNull();
    expect(fallback?.hidden).toBe(true);

    const ilBtn = shell.element.querySelector<HTMLButtonElement>("#btn-home-country-IL");
    const usBtn = shell.element.querySelector<HTMLButtonElement>("#btn-home-country-US");
    expect(ilBtn?.getAttribute("aria-pressed")).toBe("true");
    expect(usBtn?.getAttribute("aria-pressed")).toBe("false");

    // Clicking trigger opens fallback list without shifting layout
    trigger!.click();
    expect(shell.isOpen?.()).toBe(true);
    expect(fallback?.hidden).toBe(false);
    expect(trigger?.getAttribute("aria-expanded")).toBe("true");

    // Selecting a fallback option updates trigger, closes fallback list, and notifies caller
    usBtn!.click();
    expect(onChange).toHaveBeenCalledWith("US");
    expect(shell.isOpen?.()).toBe(false);
    expect(fallback?.hidden).toBe(true);
    expect(trigger?.getAttribute("aria-expanded")).toBe("false");
    expect(trigger?.dataset["homeCountry"]).toBe("US");
    expect(trigger?.textContent).toContain("USA");
    expect(usBtn?.getAttribute("aria-pressed")).toBe("true");
    expect(ilBtn?.getAttribute("aria-pressed")).toBe("false");

    // External setSelected keeps trigger and fallback buttons in sync
    shell.setSelected("GB");
    expect(trigger?.dataset["homeCountry"]).toBe("GB");
    expect(trigger?.textContent).toContain("UK");
    expect(
      shell.element
        .querySelector<HTMLButtonElement>("#btn-home-country-GB")
        ?.getAttribute("aria-pressed"),
    ).toBe("true");

    shell.dispose?.();
  });

  it("exposes complete metadata-driven CountryMetadata fields in both Hebrew and English", async () => {
    for (const locale of ["he", "en"] as const) {
      await setLocale(locale, { persist: false, includeDeferred: true });
      const ilMeta = getCountryMeta("IL", locale);
      const usMeta = getCountryMeta("US", locale);

      expect(ilMeta.defaultUiLocale).toBe("he");
      expect(usMeta.defaultUiLocale).toBe("en");
      expect(ilMeta.hasSectors).toBe(true);
      expect(usMeta.hasSectors).toBe(false);
      expect(ilMeta.defaultYearRange).toBe("1949–2024");
      expect(usMeta.defaultYearRange).toBe("1880–2025");
      expect(ilMeta.insightsSourceLabel.length).toBeGreaterThan(0);
      expect(usMeta.insightsSourceLabel.length).toBeGreaterThan(0);
      expect(ilMeta.insightsShortSource.length).toBeGreaterThan(0);
      expect(usMeta.insightsShortSource.length).toBeGreaterThan(0);
      expect(ilMeta.formatInsightsTotal("1,234")).toContain("1,234");
      expect(usMeta.formatInsightsTotal("5,678", "1880–2025")).toContain("5,678");
      expect(ilMeta.lobbyModePresets.classicPreview.length).toBeGreaterThan(0);
      expect(usMeta.lobbyModePresets.classicPreview.length).toBeGreaterThan(0);
      expect(ilMeta.lobbyModePresets.classicPreview).not.toBe(
        usMeta.lobbyModePresets.classicPreview,
      );
    }
  });

  it('has zero remaining literal === "US" or === "IL" UI branches in targeted modules', () => {
    const targetedModules = [
      "src/ui/screens/home.ts",
      "src/ui/screens/lobby/hostSettingsPanel.ts",
      "src/ui/screens/lobby/modePresets.ts",
      "src/ui/components/nameInsights/insightsBody.ts",
      "src/ui/components/nameInsights/nameInsightsCard.ts",
      "src/ui/screens/podium/podiumInsightsController.ts",
      "src/ui/session/databaseCache.ts",
      "src/i18n/index.ts",
    ];
    const literalCountryBranch = /[!=]==\s*["'](?:US|IL)["']/;
    for (const relPath of targetedModules) {
      const content = readFileSync(resolve(process.cwd(), relPath), "utf8");
      expect(content, `${relPath} must not hardcode === "US" or === "IL"`).not.toMatch(
        literalCountryBranch,
      );
    }
  });

  it("shows search automatically when countries.length > 6 or enableSearch is true, filters by label and ISO code, shows empty state, and resets on close", async () => {
    await setLocale("en", { persist: false });

    // <= 6 countries without enableSearch hides search input
    const smallPicker = createCountryPicker({
      id: "small-country-selector",
      ariaLabel: "Choose country",
      countries: THREE_COUNTRIES,
      selected: "IL",
      variant: "home",
      datasetAttr: "homeCountry",
      buttonIdPrefix: "btn-small-country",
      onChange: vi.fn(),
    });
    expect(smallPicker.element.querySelector("[data-country-picker-search]")).toBeNull();
    smallPicker.dispose();

    // > 6 countries enables search automatically
    const onChange = vi.fn();
    const picker = createCountryPicker({
      id: "home-country-selector",
      ariaLabel: "Choose country",
      countries: EIGHT_COUNTRIES,
      selected: "IL",
      variant: "home",
      datasetAttr: "homeCountry",
      buttonIdPrefix: "btn-home-country",
      onChange,
    });
    document.body.appendChild(picker.element);

    picker.open();
    const searchInput = picker.element.querySelector<HTMLInputElement>(
      "[data-country-picker-search]",
    );
    const emptyEl = picker.element.querySelector<HTMLElement>("[data-country-picker-empty]");
    expect(searchInput).not.toBeNull();
    expect(searchInput?.className).toContain("min-h-[44px]");
    expect(emptyEl?.hidden).toBe(true);

    // Filter by localized label
    searchInput!.value = "germ";
    searchInput!.dispatchEvent(new Event("input", { bubbles: true }));
    const visibleAfterLabel = Array.from(
      picker.element.querySelectorAll<HTMLButtonElement>('[role="option"]'),
    ).filter((btn) => !btn.hidden);
    expect(visibleAfterLabel.map((b) => b.dataset["homeCountry"])).toEqual(["DE"]);
    expect(emptyEl?.hidden).toBe(true);

    // Filter by ISO code
    searchInput!.value = "jp";
    searchInput!.dispatchEvent(new Event("input", { bubbles: true }));
    const visibleAfterCode = Array.from(
      picker.element.querySelectorAll<HTMLButtonElement>('[role="option"]'),
    ).filter((btn) => !btn.hidden);
    expect(visibleAfterCode.map((b) => b.dataset["homeCountry"])).toEqual(["JP"]);

    // Non-matching query displays empty state
    searchInput!.value = "zzzz";
    searchInput!.dispatchEvent(new Event("input", { bubbles: true }));
    expect(emptyEl?.hidden).toBe(false);
    expect(emptyEl?.textContent).toBe("No matching countries");

    // Pressing Enter from search input with a match selects the first match and resets filter
    searchInput!.focus();
    searchInput!.value = "ca";
    searchInput!.dispatchEvent(new Event("input", { bubbles: true }));
    searchInput!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expect(onChange).toHaveBeenCalledWith("CA");
    expect(picker.isOpen()).toBe(false);
    expect(searchInput?.value).toBe("");
    expect(
      Array.from(picker.element.querySelectorAll<HTMLButtonElement>('[role="option"]')).every(
        (btn) => !btn.hidden,
      ),
    ).toBe(true);

    picker.dispose();
  });

  it("supports printable-character keyboard typeahead in the listbox and cycles repeated keys", () => {
    const picker = createCountryPicker({
      id: "typeahead-country-selector",
      ariaLabel: "Choose country",
      countries: EIGHT_COUNTRIES,
      selected: "IL",
      variant: "lobby",
      datasetAttr: "lobbyCountry",
      buttonIdPrefix: "btn-lobby-country",
      onChange: vi.fn(),
    });
    document.body.appendChild(picker.element);

    picker.open();
    const listbox = picker.element.querySelector<HTMLElement>('[role="listbox"]')!;
    const jpBtn = picker.element.querySelector<HTMLButtonElement>("#btn-lobby-country-JP");
    const usBtn = picker.element.querySelector<HTMLButtonElement>("#btn-lobby-country-US");
    const gbBtn = picker.element.querySelector<HTMLButtonElement>("#btn-lobby-country-GB");

    listbox.dispatchEvent(new KeyboardEvent("keydown", { key: "j", bubbles: true }));
    expect(document.activeElement).toBe(jpBtn);

    // Clear buffer via fresh single-letter cycling: "u" -> USA, "u" -> UK
    vi.useFakeTimers();
    try {
      vi.advanceTimersByTime(700);
      listbox.dispatchEvent(new KeyboardEvent("keydown", { key: "u", bubbles: true }));
      expect(document.activeElement).toBe(usBtn);
      listbox.dispatchEvent(new KeyboardEvent("keydown", { key: "u", bubbles: true }));
      expect(document.activeElement).toBe(gbBtn);
    } finally {
      vi.useRealTimers();
    }

    picker.dispose();
  });

  it("toggles the bottom scroll-overflow cue based on listbox scroll metrics", () => {
    const picker = createCountryPicker({
      id: "scroll-country-selector",
      ariaLabel: "Choose country",
      countries: EIGHT_COUNTRIES,
      selected: "IL",
      variant: "home",
      datasetAttr: "homeCountry",
      buttonIdPrefix: "btn-home-country",
      onChange: vi.fn(),
    });
    document.body.appendChild(picker.element);

    const listbox = picker.element.querySelector<HTMLElement>('[role="listbox"]')!;
    const scrollCue = picker.element.querySelector<HTMLElement>("[data-country-picker-scroll-cue]");
    expect(scrollCue).not.toBeNull();

    Object.defineProperty(listbox, "scrollHeight", { value: 400, configurable: true });
    Object.defineProperty(listbox, "clientHeight", { value: 240, configurable: true });
    Object.defineProperty(listbox, "scrollTop", { value: 0, writable: true, configurable: true });

    picker.open();
    expect(scrollCue?.hidden).toBe(false);

    listbox.scrollTop = 160;
    listbox.dispatchEvent(new Event("scroll"));
    expect(scrollCue?.hidden).toBe(true);

    picker.dispose();
  });

  it("renders offline status badges in option accessible names and updates live via setOfflineStatus", async () => {
    await setLocale("en", { persist: false });
    const picker = createCountryPicker({
      id: "offline-country-selector",
      ariaLabel: "Choose country",
      countries: THREE_COUNTRIES,
      selected: "IL",
      variant: "home",
      datasetAttr: "homeCountry",
      buttonIdPrefix: "btn-home-country",
      enableSearch: true,
      isOffline: true,
      offlineReadiness: { IL: true, US: false, GB: false },
      onChange: vi.fn(),
    });
    document.body.appendChild(picker.element);
    picker.open();

    const ilBtn = picker.element.querySelector<HTMLButtonElement>("#btn-home-country-IL")!;
    const usBtn = picker.element.querySelector<HTMLButtonElement>("#btn-home-country-US")!;
    expect(ilBtn.querySelector('[data-country-offline-badge="ready"]')?.textContent).toBe(
      "Offline ready",
    );
    expect(usBtn.querySelector('[data-country-offline-badge="needs-internet"]')?.textContent).toBe(
      "Needs internet",
    );
    // Badge text is part of the option button text (accessible name)
    expect(ilBtn.textContent).toContain("Israel");
    expect(ilBtn.textContent).toContain("Offline ready");
    expect(usBtn.textContent).toContain("USA");
    expect(usBtn.textContent).toContain("Needs internet");

    // Live readiness update after US finishes caching
    picker.setOfflineStatus({ offline: true, readiness: { IL: true, US: true, GB: false } });
    expect(usBtn.querySelector('[data-country-offline-badge="ready"]')?.textContent).toBe(
      "Offline ready",
    );

    // Online with all cached hides redundant badges
    picker.setOfflineStatus({ offline: false, readiness: { IL: true, US: true, GB: true } });
    expect(ilBtn.querySelector<HTMLElement>("[data-country-offline-badge]")?.hidden).toBe(true);
    expect(usBtn.querySelector<HTMLElement>("[data-country-offline-badge]")?.hidden).toBe(true);

    picker.dispose();
  });

  it("normalizes quotes, Hebrew Gershayim/Geresh, Latin diacritics, and whitespace in search text", () => {
    expect(normalizeCountrySearchText('ארה"ב')).toBe("ארהב");
    expect(normalizeCountrySearchText("ארה״ב")).toBe("ארהב");
    expect(normalizeCountrySearchText("ארה׳ב")).toBe("ארהב");
    expect(normalizeCountrySearchText("  “United   States”  ")).toBe("united states");
    expect(normalizeCountrySearchText("Österreich")).toBe("osterreich");
    expect(normalizeCountrySearchText("Éire")).toBe("eire");
    expect(normalizeCountrySearchText('"')).toBe("");
    expect(normalizeCountrySearchText("״")).toBe("");
    expect(normalizeCountrySearchText("'")).toBe("");
  });

  it("filters all GameCountry entries across Hebrew and English locales using normalized quotes, diacritics, native names, and bilingual aliases", async () => {
    const runSearch = (
      pickerEl: HTMLElement,
      searchInput: HTMLInputElement,
      query: string,
    ): string[] => {
      searchInput.value = query;
      searchInput.dispatchEvent(new Event("input", { bubbles: true }));
      return Array.from(pickerEl.querySelectorAll<HTMLButtonElement>('[role="option"]'))
        .filter((btn) => !btn.hidden)
        .map((btn) => btn.dataset["homeCountry"] ?? "");
    };

    // Hebrew locale
    await setLocale("he", { persist: false });
    const heCountries: readonly CountryPickerOption[] = GAME_COUNTRIES.map((code) => ({
      code,
      flag: getCountryMeta(code, "he").flag,
      shortLabel: getCountryMeta(code, "he").shortLabel,
    }));
    const hePicker = createCountryPicker({
      id: "he-country-selector",
      ariaLabel: "בחירת מדינה",
      countries: heCountries,
      selected: "IL",
      variant: "home",
      datasetAttr: "homeCountry",
      buttonIdPrefix: "btn-he-country",
      onChange: vi.fn(),
    });
    document.body.appendChild(hePicker.element);
    hePicker.open();
    const heSearch = hePicker.element.querySelector<HTMLInputElement>(
      "[data-country-picker-search]",
    )!;
    const heEmpty = hePicker.element.querySelector<HTMLElement>("[data-country-picker-empty]")!;

    expect(runSearch(hePicker.element, heSearch, 'ארה"ב')).toEqual(["US"]);
    expect(runSearch(hePicker.element, heSearch, "ארה״ב")).toEqual(["US"]);
    expect(runSearch(hePicker.element, heSearch, "ארהב")).toEqual(["US"]);
    expect(runSearch(hePicker.element, heSearch, "ארצות הברית")).toEqual(["US"]);
    expect(runSearch(hePicker.element, heSearch, "UK")).toEqual(["GB"]);
    expect(runSearch(hePicker.element, heSearch, "United Kingdom")).toEqual(["GB"]);
    expect(runSearch(hePicker.element, heSearch, "France")).toEqual(["FR"]);
    expect(runSearch(hePicker.element, heSearch, "Israel")).toEqual(["IL"]);
    expect(runSearch(hePicker.element, heSearch, "Österreich")).toEqual(["AT"]);
    expect(runSearch(hePicker.element, heSearch, "Osterreich")).toEqual(["AT"]);
    expect(runSearch(hePicker.element, heSearch, "Suisse")).toEqual(["CH"]);
    expect(runSearch(hePicker.element, heSearch, "Schweiz")).toEqual(["CH"]);
    expect(runSearch(hePicker.element, heSearch, "Svizzera")).toEqual(["CH"]);
    expect(runSearch(hePicker.element, heSearch, "Éire")).toEqual(["IE"]);
    expect(runSearch(hePicker.element, heSearch, "Eire")).toEqual(["IE"]);
    expect(runSearch(hePicker.element, heSearch, '"')).toEqual([]);
    expect(heEmpty.hidden).toBe(false);
    hePicker.dispose();

    // English locale
    document.body.innerHTML = "";
    await setLocale("en", { persist: false });
    const enOnChange = vi.fn();
    const enCountries: readonly CountryPickerOption[] = GAME_COUNTRIES.map((code) => ({
      code,
      flag: getCountryMeta(code, "en").flag,
      shortLabel: getCountryMeta(code, "en").shortLabel,
    }));
    const enPicker = createCountryPicker({
      id: "en-country-selector",
      ariaLabel: "Choose country",
      countries: enCountries,
      selected: "IL",
      variant: "home",
      datasetAttr: "homeCountry",
      buttonIdPrefix: "btn-en-country",
      onChange: enOnChange,
    });
    document.body.appendChild(enPicker.element);
    enPicker.open();
    const enSearch = enPicker.element.querySelector<HTMLInputElement>(
      "[data-country-picker-search]",
    )!;

    expect(runSearch(enPicker.element, enSearch, "United States")).toEqual(["US"]);
    expect(runSearch(enPicker.element, enSearch, "United Kingdom")).toEqual(["GB"]);
    expect(runSearch(enPicker.element, enSearch, "Österreich")).toEqual(["AT"]);
    expect(runSearch(enPicker.element, enSearch, "Osterreich")).toEqual(["AT"]);
    expect(runSearch(enPicker.element, enSearch, "Suisse")).toEqual(["CH"]);
    expect(runSearch(enPicker.element, enSearch, "ישראל")).toEqual(["IL"]);
    expect(runSearch(enPicker.element, enSearch, 'ארה"ב')).toEqual(["US"]);
    expect(runSearch(enPicker.element, enSearch, "ארהב")).toEqual(["US"]);

    // Preserve ca -> CA precedence without mid-word alias collisions
    expect(runSearch(enPicker.element, enSearch, "ca")).toEqual(["CA"]);
    enSearch.focus();
    enSearch.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expect(enOnChange).toHaveBeenCalledWith("CA");
    enPicker.dispose();
  });

  it("supports custom searchTerms and normalized keyboard typeahead with quotes, diacritics, and aliases", async () => {
    await setLocale("he", { persist: false });
    const countries: readonly CountryPickerOption<string>[] = [
      ...GAME_COUNTRIES.map((code) => ({
        code,
        flag: getCountryMeta(code, "he").flag,
        shortLabel: getCountryMeta(code, "he").shortLabel,
      })),
      { code: "JP", flag: "🇯🇵", shortLabel: "יפן", searchTerms: ["Nippon", "Japan"] },
    ];
    const picker = createCountryPicker({
      id: "alias-typeahead-selector",
      ariaLabel: "בחירת מדינה",
      countries,
      selected: "IL",
      variant: "lobby",
      datasetAttr: "lobbyCountry",
      buttonIdPrefix: "btn-alias-country",
      onChange: vi.fn(),
    });
    document.body.appendChild(picker.element);
    picker.open();

    const searchInput = picker.element.querySelector<HTMLInputElement>(
      "[data-country-picker-search]",
    )!;
    const listbox = picker.element.querySelector<HTMLElement>('[role="listbox"]')!;
    const ilBtn = picker.element.querySelector<HTMLButtonElement>("#btn-alias-country-IL")!;
    const usBtn = picker.element.querySelector<HTMLButtonElement>("#btn-alias-country-US")!;
    const gbBtn = picker.element.querySelector<HTMLButtonElement>("#btn-alias-country-GB")!;
    const atBtn = picker.element.querySelector<HTMLButtonElement>("#btn-alias-country-AT")!;
    const jpBtn = picker.element.querySelector<HTMLButtonElement>("#btn-alias-country-JP")!;

    // Custom searchTerms work in search input
    searchInput.value = "nippon";
    searchInput.dispatchEvent(new Event("input", { bubbles: true }));
    expect(
      Array.from(picker.element.querySelectorAll<HTMLButtonElement>('[role="option"]'))
        .filter((btn) => !btn.hidden)
        .map((btn) => btn.dataset["lobbyCountry"]),
    ).toEqual(["JP"]);
    searchInput.value = "";
    searchInput.dispatchEvent(new Event("input", { bubbles: true }));

    // Focus IL option, then press standalone ASCII quote: must ignore without moving focus
    vi.useFakeTimers();
    try {
      gbBtn.focus();
      expect(document.activeElement).toBe(gbBtn);
      const quoteEvent = new KeyboardEvent("keydown", {
        key: '"',
        bubbles: true,
        cancelable: true,
      });
      listbox.dispatchEvent(quoteEvent);
      expect(document.activeElement).toBe(gbBtn);
      expect(quoteEvent.defaultPrevented).toBe(false);

      // Typeahead with Hebrew ASCII quote: ארה"ב -> focuses US
      ilBtn.focus();
      for (const key of ["א", "ר", "ה", '"', "ב"]) {
        listbox.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
      }
      expect(document.activeElement).toBe(usBtn);

      // Typeahead with cross-locale alias: uk -> focuses GB
      vi.advanceTimersByTime(700);
      listbox.dispatchEvent(new KeyboardEvent("keydown", { key: "u", bubbles: true }));
      listbox.dispatchEvent(new KeyboardEvent("keydown", { key: "k", bubbles: true }));
      expect(document.activeElement).toBe(gbBtn);

      // Typeahead with native diacritic: ö -> focuses AT (Österreich)
      vi.advanceTimersByTime(700);
      listbox.dispatchEvent(new KeyboardEvent("keydown", { key: "ö", bubbles: true }));
      expect(document.activeElement).toBe(atBtn);

      // Typeahead with custom searchTerms: ni -> focuses JP (Nippon)
      vi.advanceTimersByTime(700);
      listbox.dispatchEvent(new KeyboardEvent("keydown", { key: "n", bubbles: true }));
      listbox.dispatchEvent(new KeyboardEvent("keydown", { key: "i", bubbles: true }));
      expect(document.activeElement).toBe(jpBtn);
    } finally {
      vi.useRealTimers();
    }

    picker.dispose();
  });
});
