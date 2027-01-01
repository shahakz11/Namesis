import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getCountryMeta } from "@/data/countryMeta";
import { resetI18nForTests, setLocale } from "@/i18n";
import { type CountryPickerOption, createCountryPicker } from "./countryPicker";
import { createCompactCountryPickerShell, HOME_COMPACT_TRIGGER_CLASS } from "./countryPickerInline";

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
});
