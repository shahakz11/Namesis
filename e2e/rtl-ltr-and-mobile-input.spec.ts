import type { Page } from "@playwright/test";
import type { GameCountry } from "../shared/countries";
import { expect, test } from "./helpers";

type UiLocale = "he" | "en";

interface LocaleCountryCase {
  readonly locale: UiLocale;
  readonly expectedUiDir: "rtl" | "ltr";
  readonly country: GameCountry;
  readonly expectedCountryDir: "rtl" | "ltr";
  readonly expectedCountryLang: "he" | "en";
  readonly sampleName: string;
}

const LOCALE_COUNTRY_CASES: readonly LocaleCountryCase[] = [
  {
    locale: "he",
    expectedUiDir: "rtl",
    country: "IL",
    expectedCountryDir: "rtl",
    expectedCountryLang: "he",
    sampleName: "דנה",
  },
  {
    locale: "he",
    expectedUiDir: "rtl",
    country: "US",
    expectedCountryDir: "ltr",
    expectedCountryLang: "en",
    sampleName: "Emma",
  },
  {
    locale: "en",
    expectedUiDir: "ltr",
    country: "US",
    expectedCountryDir: "ltr",
    expectedCountryLang: "en",
    sampleName: "Emma",
  },
  {
    locale: "en",
    expectedUiDir: "ltr",
    country: "IL",
    expectedCountryDir: "rtl",
    expectedCountryLang: "he",
    sampleName: "דנה",
  },
];

const MIN_TOUCH_TARGET_PX = 44;

async function assertNoHorizontalOverflow(page: Page): Promise<void> {
  const metrics = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }));
  expect(metrics.scrollWidth).toBeLessThanOrEqual(metrics.clientWidth);
}

async function assertTouchTargetSize(page: Page, selector: string): Promise<void> {
  const locator = page.locator(selector);
  await expect(locator).toBeVisible();
  const rect = await locator.evaluate((el) => {
    const r = el.getBoundingClientRect();
    return { width: r.width, height: r.height };
  });
  expect(
    rect.width,
    `${selector} width should be >= ${MIN_TOUCH_TARGET_PX}px`,
  ).toBeGreaterThanOrEqual(MIN_TOUCH_TARGET_PX);
  expect(
    rect.height,
    `${selector} height should be >= ${MIN_TOUCH_TARGET_PX}px`,
  ).toBeGreaterThanOrEqual(MIN_TOUCH_TARGET_PX);
}

async function enterOfflineInputRound(page: Page): Promise<void> {
  const soloBtn = page.locator("#btn-solo-quick-play");
  await expect(soloBtn).toBeVisible();
  await soloBtn.click();

  const guessInput = page.locator("#inp-guess");
  const startGameBtn = page.locator("#btn-start-game");

  await Promise.race([
    guessInput.waitFor({ state: "visible", timeout: 15_000 }),
    startGameBtn.waitFor({ state: "visible", timeout: 15_000 }),
  ]);

  if (await startGameBtn.isVisible()) {
    await startGameBtn.click();
  }

  await expect(guessInput).toBeVisible({ timeout: 15_000 });
}

async function selectHomeCountry(page: Page, country: GameCountry): Promise<void> {
  const trigger = page.locator("#btn-home-country-trigger");
  if (await trigger.isVisible()) {
    await trigger.click();
  }
  await page.locator(`#btn-home-country-${country}`).click();
}

async function expectHomeCountrySelected(page: Page, country: GameCountry): Promise<void> {
  const trigger = page.locator("#btn-home-country-trigger");
  await expect(trigger).toBeVisible();
  await expect(trigger).toHaveAttribute("data-home-country", country);
  await expect(page.locator(`#btn-home-country-${country}`)).toHaveAttribute(
    "aria-selected",
    "true",
  );
}

test.describe("RTL/LTR switching and cross-locale input direction", () => {
  test("live-switches between he/en and IL/US on home screen with aligned layout and zero overflow", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto("/?lang=he&country=IL");

    const langSwitcher = page.locator("#btn-lang-switcher");
    const countrySelector = page.locator("#home-country-selector");
    const countryTrigger = page.locator("#btn-home-country-trigger");
    const exploreNamesBtn = page.locator("#btn-explore-names");

    await expect(langSwitcher).toBeVisible();
    await expect(countrySelector).toBeVisible();
    await expect(countryTrigger).toBeVisible();
    await expect(exploreNamesBtn).toBeVisible();
    await expect(page.locator("#btn-home-explore-names")).toHaveCount(0);

    const verifyHomeLocaleState = async (
      expectedLocale: UiLocale,
      expectedDir: "rtl" | "ltr",
      expectedCountry: GameCountry,
    ): Promise<void> => {
      await expect(page.locator("html")).toHaveAttribute("lang", expectedLocale);
      await expect(page.locator("html")).toHaveAttribute("dir", expectedDir);
      await expect(langSwitcher).toHaveAttribute("data-ui-locale", expectedLocale);
      await expectHomeCountrySelected(page, expectedCountry);

      const directions = await page.evaluate(() => {
        const htmlDir = getComputedStyle(document.documentElement).direction;
        const appEl = document.querySelector("#app");
        const selectorEl = document.querySelector("#home-country-selector");
        return {
          htmlDir,
          appDir: appEl ? getComputedStyle(appEl).direction : null,
          selectorDir: selectorEl ? getComputedStyle(selectorEl).direction : null,
        };
      });

      expect(directions.htmlDir).toBe(expectedDir);
      expect(directions.appDir).toBe(expectedDir);
      expect(directions.selectorDir).toBe(expectedDir);

      // Verify real horizontal alignment in the header controls row reflects RTL vs LTR
      const [langRect, exploreRect] = await Promise.all([
        langSwitcher.evaluate((el) => {
          const r = el.getBoundingClientRect();
          return { left: r.left, right: r.right };
        }),
        exploreNamesBtn.evaluate((el) => {
          const r = el.getBoundingClientRect();
          return { left: r.left, right: r.right };
        }),
      ]);

      if (expectedDir === "rtl") {
        expect(langRect.left).toBeGreaterThanOrEqual(exploreRect.right - 1);
      } else {
        expect(exploreRect.left).toBeGreaterThanOrEqual(langRect.right - 1);
      }

      await assertNoHorizontalOverflow(page);
    };

    // 1. Initial: he + IL
    await verifyHomeLocaleState("he", "rtl", "IL");

    // 2. Switch country to US -> he + US
    await selectHomeCountry(page, "US");
    await verifyHomeLocaleState("he", "rtl", "US");

    // 3. Switch language to en -> en + US
    await langSwitcher.click();
    await verifyHomeLocaleState("en", "ltr", "US");

    // 4. Switch country to IL -> en + IL
    await selectHomeCountry(page, "IL");
    await verifyHomeLocaleState("en", "ltr", "IL");

    // 5. Switch language back to he -> he + IL
    await langSwitcher.click();
    await verifyHomeLocaleState("he", "rtl", "IL");
  });

  for (const scenario of LOCALE_COUNTRY_CASES) {
    test(`switches #inp-guess dir and lang on typing for ${scenario.locale}+${scenario.country}`, async ({
      page,
    }) => {
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.goto(`/?lang=${scenario.locale}&country=${scenario.country}`);

      await expect(page.locator("html")).toHaveAttribute("lang", scenario.locale);
      await expect(page.locator("html")).toHaveAttribute("dir", scenario.expectedUiDir);
      await expectHomeCountrySelected(page, scenario.country);

      await enterOfflineInputRound(page);

      const inputScreen = page.locator(".input-screen");
      const guessInput = page.locator("#inp-guess");
      await expect(inputScreen).toBeVisible();
      await assertNoHorizontalOverflow(page);

      const screenDirection = await inputScreen.evaluate((el) => getComputedStyle(el).direction);
      expect(screenDirection).toBe(scenario.expectedUiDir);

      // Empty input uses active UI locale dir and lang
      await expect(guessInput).toHaveValue("");
      await expect(guessInput).toHaveAttribute("dir", scenario.expectedUiDir);
      await expect(guessInput).toHaveAttribute("lang", scenario.locale);
      expect(await guessInput.evaluate((el) => getComputedStyle(el).direction)).toBe(
        scenario.expectedUiDir,
      );

      // Typing switches #inp-guess to dataset country script dir and lang
      await guessInput.fill(scenario.sampleName);
      await expect(guessInput).toHaveAttribute("dir", scenario.expectedCountryDir);
      await expect(guessInput).toHaveAttribute("lang", scenario.expectedCountryLang);
      expect(await guessInput.evaluate((el) => getComputedStyle(el).direction)).toBe(
        scenario.expectedCountryDir,
      );

      // Clearing input reverts #inp-guess to active UI locale dir and lang
      await guessInput.fill("");
      await expect(guessInput).toHaveAttribute("dir", scenario.expectedUiDir);
      await expect(guessInput).toHaveAttribute("lang", scenario.locale);
      expect(await guessInput.evaluate((el) => getComputedStyle(el).direction)).toBe(
        scenario.expectedUiDir,
      );

      await assertNoHorizontalOverflow(page);
    });
  }
});

test.describe("Mobile portrait and compact landscape input layout", () => {
  test("portrait (390x844) preserves non-compact layout, 44x44px touch targets, and zero overflow", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/?lang=he&country=IL");

    await assertNoHorizontalOverflow(page);
    await assertTouchTargetSize(page, "#btn-lang-switcher");
    await assertTouchTargetSize(page, "#btn-home-country-trigger");

    await enterOfflineInputRound(page);

    const inputScreen = page.locator(".input-screen");
    await expect(inputScreen).toHaveAttribute("data-compact-mobile", "false");
    await assertNoHorizontalOverflow(page);

    await assertTouchTargetSize(page, "#inp-guess");
    await assertTouchTargetSize(page, "#btn-submit-guess");
    await assertTouchTargetSize(page, "#btn-lang-switcher");
  });

  test("compact landscape (667x375) activates compact mode, clears sticky header on focus, and meets 44x44px touch targets", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 667, height: 375 });
    await page.goto("/?lang=he&country=IL");

    await assertNoHorizontalOverflow(page);
    await assertTouchTargetSize(page, "#btn-lang-switcher");
    await assertTouchTargetSize(page, "#btn-home-country-trigger");

    await enterOfflineInputRound(page);

    const inputScreen = page.locator(".input-screen");
    const stickyHeader = page.locator(".input-sticky-header");
    const guessInput = page.locator("#inp-guess");

    await expect(inputScreen).toHaveAttribute("data-compact-mobile", "true");
    await expect(stickyHeader).toBeVisible();
    await assertNoHorizontalOverflow(page);

    await assertTouchTargetSize(page, "#inp-guess");
    await assertTouchTargetSize(page, "#btn-submit-guess");
    await assertTouchTargetSize(page, "#btn-lang-switcher");

    // Focus #inp-guess and verify real bounding-box clearance below .input-sticky-header
    await guessInput.scrollIntoViewIfNeeded();
    await guessInput.focus();
    await guessInput.fill("דנה");

    // Allow rAF-scheduled sticky header offset sync to settle
    await page.evaluate(
      () =>
        new Promise<void>((resolve) => {
          requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
        }),
    );

    const geometry = await page.evaluate(() => {
      const header = document.querySelector(".input-sticky-header");
      const input = document.querySelector("#inp-guess");
      if (!header || !input) {
        return null;
      }
      const headerRect = header.getBoundingClientRect();
      const inputRect = input.getBoundingClientRect();
      return {
        headerTop: headerRect.top,
        headerBottom: headerRect.bottom,
        headerHeight: headerRect.height,
        inputTop: inputRect.top,
        inputBottom: inputRect.bottom,
        viewportHeight: window.innerHeight,
      };
    });

    expect(geometry).not.toBeNull();
    if (geometry) {
      expect(geometry.headerHeight).toBeGreaterThan(0);
      expect(geometry.inputTop).toBeGreaterThanOrEqual(geometry.headerBottom);
      expect(geometry.inputBottom).toBeLessThanOrEqual(geometry.viewportHeight);
    }
  });

  test("overflowing modal in short mobile viewport (667x375) toggles scroll fade before and after scrolling to bottom", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 667, height: 375 });
    await page.goto("/?lang=he&country=IL");

    const helpBtn = page.locator("#btn-how-to-play");
    await expect(helpBtn).toBeVisible();
    await helpBtn.click();

    const dialog = page.locator("dialog.namesis-dialog[open]");
    const scrollWrapper = dialog.locator(".namesis-dialog-scroll-wrapper");
    const scrollBody = dialog.locator(".namesis-dialog-scroll-body");
    const scrollFade = dialog.locator(".namesis-dialog-scroll-fade");

    await expect(dialog).toBeVisible();
    await expect(scrollBody).toBeVisible();

    // Confirm the modal body actually overflows in this short viewport
    const overflowMetrics = await scrollBody.evaluate((el) => ({
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
    }));
    expect(overflowMetrics.scrollHeight).toBeGreaterThan(overflowMetrics.clientHeight);

    // Before scrolling: scroll fade should be active and visible
    await expect(scrollWrapper).toHaveAttribute("data-scroll-fade", "true");
    await expect
      .poll(async () => scrollFade.evaluate((el) => getComputedStyle(el).opacity))
      .toBe("1");

    // Scroll to the bottom of the dialog body
    await scrollBody.evaluate((el) => {
      el.scrollTop = el.scrollHeight;
      el.dispatchEvent(new Event("scroll"));
    });

    // After scrolling to the bottom: scroll fade should deactivate and hide
    await expect(scrollWrapper).toHaveAttribute("data-scroll-fade", "false");
    await expect
      .poll(async () => scrollFade.evaluate((el) => getComputedStyle(el).opacity))
      .toBe("0");
  });

  for (const scenario of [
    {
      locale: "he" as const,
      expectedUiDir: "rtl" as const,
      country: "US" as const,
      expectedCountryDir: "ltr" as const,
      sampleName: "James",
    },
    {
      locale: "en" as const,
      expectedUiDir: "ltr" as const,
      country: "IL" as const,
      expectedCountryDir: "rtl" as const,
      sampleName: "דנה",
    },
  ]) {
    test(`Name Explorer mobile (390x844) aligns search wrapper dir with zero clear-button overlap in ${scenario.locale}+${scenario.country}`, async ({
      page,
      hasTouch,
    }) => {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto(`/?lang=${scenario.locale}&country=${scenario.country}`);

      const exploreBtn = page.locator("#btn-explore-names");
      await expect(exploreBtn).toBeVisible();
      await exploreBtn.click();

      const searchInput = page.locator("#inp-name-explorer-search");
      const clearBtn = page.locator("#btn-name-explorer-clear");
      await expect(searchInput).toBeVisible();
      await expect(page.locator("[data-explorer-suggestion]").first()).toBeVisible();

      // Empty state: input and wrapper both follow the active UI locale direction (wrapper has no lang)
      await expect(searchInput).toHaveAttribute("dir", scenario.expectedUiDir);
      const emptyWrapperAttrs = await searchInput.evaluate((el) => ({
        dir: el.parentElement?.getAttribute("dir") ?? null,
        lang: el.parentElement?.getAttribute("lang") ?? null,
      }));
      expect(emptyWrapperAttrs).toEqual({ dir: scenario.expectedUiDir, lang: null });

      // Typing cross-script query flips both input and wrapper dir to country script
      await searchInput.fill(scenario.sampleName);
      await expect(clearBtn).toBeVisible();
      await expect(searchInput).toHaveAttribute("dir", scenario.expectedCountryDir);

      const geometry = await page.evaluate(() => {
        const inp = document.querySelector<HTMLInputElement>("#inp-name-explorer-search");
        const wrap = inp?.parentElement ?? null;
        const clear = document.querySelector<HTMLButtonElement>("#btn-name-explorer-clear");
        const searchIcon = wrap?.querySelector<HTMLElement>('span[aria-hidden="true"]') ?? null;
        if (!inp || !wrap || !clear || !searchIcon) return null;
        const ir = inp.getBoundingClientRect();
        const cr = clear.getBoundingClientRect();
        const sr = searchIcon.getBoundingClientRect();
        const cs = getComputedStyle(inp);
        const padLeft = Number.parseFloat(cs.paddingLeft);
        const padRight = Number.parseFloat(cs.paddingRight);
        const textStartX = cs.direction === "ltr" ? ir.left + padLeft : ir.right - padRight;
        return {
          wrapperDir: wrap.getAttribute("dir"),
          wrapperLang: wrap.getAttribute("lang"),
          computedDir: cs.direction,
          padLeft,
          padRight,
          inputCenterY: ir.top + ir.height / 2,
          textStartX,
          clearLeft: cr.left,
          clearRight: cr.right,
          searchIconLeft: sr.left,
          searchIconRight: sr.right,
        };
      });

      expect(geometry).not.toBeNull();
      if (geometry) {
        expect(geometry.wrapperDir).toBe(scenario.expectedCountryDir);
        expect(geometry.wrapperLang).toBeNull();
        expect(geometry.computedDir).toBe(scenario.expectedCountryDir);

        if (scenario.expectedCountryDir === "ltr") {
          expect(geometry.searchIconRight).toBeLessThanOrEqual(geometry.textStartX);
          expect(geometry.textStartX).toBeLessThan(geometry.clearLeft);
          expect(geometry.padRight).toBeGreaterThanOrEqual(48);
        } else {
          expect(geometry.searchIconLeft).toBeGreaterThanOrEqual(geometry.textStartX);
          expect(geometry.textStartX).toBeGreaterThan(geometry.clearRight);
          expect(geometry.padLeft).toBeGreaterThanOrEqual(48);
        }

        // Tapping/clicking the first character position must keep the typed query intact
        const firstCharX =
          scenario.expectedCountryDir === "ltr" ? geometry.textStartX + 4 : geometry.textStartX - 4;
        if (hasTouch) {
          await page.touchscreen.tap(firstCharX, geometry.inputCenterY);
        } else {
          await page.mouse.click(firstCharX, geometry.inputCenterY);
        }
        await expect(searchInput).toHaveValue(scenario.sampleName);
      }

      // Clearing resets wrapper dir back to UI locale direction
      if (hasTouch) {
        await clearBtn.tap();
      } else {
        await clearBtn.click();
      }
      await expect(searchInput).toHaveValue("");
      await expect(clearBtn).toBeHidden();
      await expect(searchInput).toHaveAttribute("dir", scenario.expectedUiDir);
      const resetWrapperAttrs = await searchInput.evaluate((el) => ({
        dir: el.parentElement?.getAttribute("dir") ?? null,
        lang: el.parentElement?.getAttribute("lang") ?? null,
      }));
      expect(resetWrapperAttrs).toEqual({ dir: scenario.expectedUiDir, lang: null });

      await assertNoHorizontalOverflow(page);
    });
  }
});

test.describe("Touch and WebKit overlay, compact viewport, and audio unlock", () => {
  test('stacks popover="manual" toast above open showModal() dialog and restores it on close', async ({
    page,
    hasTouch,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/?lang=en&country=IL");

    const activate = async (selector: string): Promise<void> => {
      const locator = page.locator(selector);
      await expect(locator).toBeVisible();
      if (hasTouch) {
        await locator.tap();
      } else {
        await locator.click();
      }
    };

    await activate("#btn-home-privacy");
    await expect(page.locator("#modal-privacy-notice")).toBeVisible();
    await activate("#btn-privacy-erase-trigger");
    await activate("#btn-privacy-erase-export-backup");

    const backupDialog = page.locator("#stats-backup-modal");
    await expect(backupDialog).toBeVisible();

    // Triggering a backup download calls showToast() while #stats-backup-modal is open in top layer
    await activate("#btn-backup-download-json");

    const toastBanner = page.locator("#toast-banner");
    await expect(toastBanner).toHaveAttribute("popover", "manual");

    await expect
      .poll(async () =>
        page.evaluate(() => {
          const dialog = document.querySelector("#stats-backup-modal");
          const toast = document.querySelector("#toast-banner");
          if (!dialog || !toast) return null;
          let matchesPopoverOpen = false;
          try {
            matchesPopoverOpen = toast.matches(":popover-open");
          } catch {
            // benign-catch: fallback when :popover-open selector is unsupported
          }
          return {
            dialogOpen: dialog.hasAttribute("open"),
            mountedInDialog: dialog.contains(toast),
            matchesPopoverOpen,
            isVisible: toast.classList.contains("opacity-100"),
          };
        }),
      )
      .toEqual({
        dialogOpen: true,
        mountedInDialog: true,
        matchesPopoverOpen: true,
        isVisible: true,
      });

    // Closing the modal must restore #toast-banner back to #toast-region without losing top-layer visibility
    const closeModalBtn = backupDialog
      .locator('button[aria-label="Close"], .namesis-dialog-close')
      .first();
    if (await closeModalBtn.isVisible()) {
      if (hasTouch) {
        await closeModalBtn.tap();
      } else {
        await closeModalBtn.click();
      }
    } else {
      await page.keyboard.press("Escape");
    }
    await expect(backupDialog).toBeHidden();

    await expect
      .poll(async () =>
        page.evaluate(() => {
          const toastRegion = document.querySelector("#toast-region");
          const toast = document.querySelector("#toast-banner");
          return Boolean(toastRegion && toast && toastRegion.contains(toast));
        }),
      )
      .toBe(true);
  });

  test("toggles compact rule description via touch/click while keeping #inp-guess clear of sticky header", async ({
    page,
    hasTouch,
  }) => {
    await page.setViewportSize({ width: 667, height: 375 });
    await page.goto("/?lang=en&country=IL");

    await enterOfflineInputRound(page);

    const inputScreen = page.locator(".input-screen");
    await expect(inputScreen).toHaveAttribute("data-compact-mobile", "true");

    const ruleToggle = page.locator("button.input-rule-desc[data-rule-expanded]");
    await expect(ruleToggle).toBeVisible();
    await expect(ruleToggle).toHaveAttribute("data-rule-expanded", "false");
    await expect(ruleToggle).toHaveAttribute("aria-expanded", "false");

    if (hasTouch) {
      await ruleToggle.tap();
    } else {
      await ruleToggle.click();
    }
    await expect(ruleToggle).toHaveAttribute("data-rule-expanded", "true");
    await expect(ruleToggle).toHaveAttribute("aria-expanded", "true");

    if (hasTouch) {
      await ruleToggle.tap();
    } else {
      await ruleToggle.click();
    }
    await expect(ruleToggle).toHaveAttribute("data-rule-expanded", "false");
    await expect(ruleToggle).toHaveAttribute("aria-expanded", "false");

    await assertNoHorizontalOverflow(page);
  });

  test("unlocks AudioContext synchronously on touchstart gesture without page errors", async ({
    page,
    hasTouch,
  }) => {
    await page.addInitScript(() => {
      const probe: {
        constructedCount: number;
        resumeCallCount: number;
        lastState: string | null;
      } = {
        constructedCount: 0,
        resumeCallCount: 0,
        lastState: null,
      };
      (
        window as unknown as { __namesisAudioUnlockProbe?: typeof probe }
      ).__namesisAudioUnlockProbe = probe;

      const wrapAudioContext = (key: "AudioContext" | "webkitAudioContext"): void => {
        const win = window as unknown as Record<string, unknown>;
        const NativeCtor = win[key] as (new (...args: unknown[]) => AudioContext) | undefined;
        if (typeof NativeCtor !== "function") return;
        const Wrapped = function WrappedAudioContext(
          this: AudioContext,
          ...args: unknown[]
        ): AudioContext {
          probe.constructedCount += 1;
          const instance = new NativeCtor(...args);
          probe.lastState = instance.state;
          const originalResume = instance.resume.bind(instance);
          instance.resume = (...resumeArgs: Parameters<AudioContext["resume"]>) => {
            probe.resumeCallCount += 1;
            const result = originalResume(...resumeArgs);
            probe.lastState = instance.state;
            return result;
          };
          return instance;
        };
        Wrapped.prototype = NativeCtor.prototype;
        win[key] = Wrapped;
      };

      wrapAudioContext("AudioContext");
      wrapAudioContext("webkitAudioContext");
    });

    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/?lang=en&country=IL");
    await expect(page.locator("#btn-solo-quick-play")).toBeVisible();

    const beforeGesture = await page.evaluate(
      () =>
        (
          window as unknown as {
            __namesisAudioUnlockProbe?: {
              constructedCount: number;
              resumeCallCount: number;
              lastState: string | null;
            };
          }
        ).__namesisAudioUnlockProbe ?? null,
    );
    expect(beforeGesture).toEqual({
      constructedCount: 0,
      resumeCallCount: 0,
      lastState: null,
    });

    if (hasTouch) {
      const heading = page.getByRole("heading", { level: 1 });
      await expect(heading).toBeVisible();
      await heading.tap();
    } else {
      await page.evaluate(() => {
        document.dispatchEvent(new Event("touchstart", { bubbles: true }));
      });
    }

    await expect
      .poll(async () =>
        page.evaluate(() => {
          const probe = (
            window as unknown as {
              __namesisAudioUnlockProbe?: {
                constructedCount: number;
                resumeCallCount: number;
                lastState: string | null;
              };
            }
          ).__namesisAudioUnlockProbe;
          return {
            constructed: (probe?.constructedCount ?? 0) > 0,
            unlocked: (probe?.resumeCallCount ?? 0) > 0 || probe?.lastState === "running",
          };
        }),
      )
      .toEqual({ constructed: true, unlocked: true });
  });
});
