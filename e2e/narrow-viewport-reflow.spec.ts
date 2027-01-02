import type { Page } from "@playwright/test";
import { expect, test } from "./helpers";

const NARROW_VIEWPORT = { width: 320, height: 568 } as const;
const DESKTOP_VIEWPORT = { width: 1280, height: 800 } as const;
const MIN_TOUCH_TARGET_PX = 44;

const HOME_HEADER_BUTTON_SELECTORS = [
  "#btn-lang-switcher",
  "#btn-explore-names",
  "#btn-how-to-play",
  "#btn-mute",
  "#btn-fullscreen",
] as const;

const DRAWER_PRESET_BUTTON_SELECTORS = [
  "#btn-save-custom-preset",
  "#btn-copy-custom-preset-link",
  "#btn-custom-preset-share-more",
] as const;

async function assertNoHorizontalOverflow(page: Page, contextLabel: string): Promise<void> {
  const metrics = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  expect(
    metrics.scrollWidth,
    `${contextLabel}: expected scrollWidth (${metrics.scrollWidth}) <= innerWidth (${metrics.innerWidth})`,
  ).toBeLessThanOrEqual(metrics.innerWidth);
}

async function getElementBounds(
  page: Page,
  selector: string,
): Promise<{
  left: number;
  right: number;
  top: number;
  bottom: number;
  width: number;
  height: number;
}> {
  const locator = page.locator(selector);
  await expect(locator, `${selector} should be visible`).toBeVisible();
  return locator.evaluate((el) => {
    const r = el.getBoundingClientRect();
    return {
      left: r.left,
      right: r.right,
      top: r.top,
      bottom: r.bottom,
      width: r.width,
      height: r.height,
    };
  });
}

async function assertWithinViewportAndTouchTarget(
  page: Page,
  selector: string,
  viewportWidth: number,
  contextLabel: string,
): Promise<{
  left: number;
  right: number;
  top: number;
  bottom: number;
  width: number;
  height: number;
}> {
  const rect = await getElementBounds(page, selector);
  expect(
    rect.left,
    `${contextLabel} ${selector}: left (${rect.left}) should be >= 0`,
  ).toBeGreaterThanOrEqual(-0.5);
  expect(
    rect.right,
    `${contextLabel} ${selector}: right (${rect.right}) should be <= ${viewportWidth}`,
  ).toBeLessThanOrEqual(viewportWidth + 0.5);
  expect(
    rect.width,
    `${contextLabel} ${selector}: width (${rect.width}) should be >= ${MIN_TOUCH_TARGET_PX}px`,
  ).toBeGreaterThanOrEqual(MIN_TOUCH_TARGET_PX);
  expect(
    rect.height,
    `${contextLabel} ${selector}: height (${rect.height}) should be >= ${MIN_TOUCH_TARGET_PX}px`,
  ).toBeGreaterThanOrEqual(MIN_TOUCH_TARGET_PX);
  return rect;
}

test.describe("Narrow viewport (320x568) reflow — WCAG 2.2 SC 1.4.10", () => {
  for (const locale of ["he", "en"] as const) {
    const dir = locale === "he" ? "rtl" : "ltr";

    test(`Home header, Audio Popover, and Custom Rules Drawer reflow cleanly at 320x568 in ${locale} (${dir})`, async ({
      page,
    }) => {
      await page.setViewportSize(NARROW_VIEWPORT);
      await page.goto(`/?lang=${locale}&country=IL`, { waitUntil: "domcontentloaded" });

      await expect(page.locator("html")).toHaveAttribute("lang", locale);
      await expect(page.locator("html")).toHaveAttribute("dir", dir);
      await expect(page.locator("#btn-solo-quick-play")).toBeVisible();

      // 1. Home header: zero horizontal overflow, single row, >=44x44px touch targets, focusable & accessible
      await assertNoHorizontalOverflow(page, `Home (${locale})`);

      const fullscreenSupported = await page.evaluate(
        () =>
          Boolean(document.fullscreenEnabled) &&
          typeof document.documentElement?.requestFullscreen === "function",
      );
      const visibleHeaderSelectors = fullscreenSupported
        ? HOME_HEADER_BUTTON_SELECTORS
        : HOME_HEADER_BUTTON_SELECTORS.filter((selector) => selector !== "#btn-fullscreen");

      if (!fullscreenSupported) {
        await expect(page.locator("#btn-fullscreen")).toBeHidden();
      }

      const headerRects = [];
      for (const selector of visibleHeaderSelectors) {
        const rect = await assertWithinViewportAndTouchTarget(
          page,
          selector,
          NARROW_VIEWPORT.width,
          `Home (${locale})`,
        );
        headerRects.push({ selector, rect });

        const btn = page.locator(selector);
        await btn.focus();
        await expect(btn, `${selector} should be keyboard focusable`).toBeFocused();
        expect(
          await btn.getAttribute("title"),
          `${selector} should preserve its title attribute`,
        ).toBeTruthy();
      }

      // All visible header buttons render in a single row at 320px width
      const firstTop = headerRects[0]?.rect.top ?? 0;
      for (const { selector, rect } of headerRects) {
        expect(
          Math.abs(rect.top - firstTop),
          `Home (${locale}) ${selector} should align on the same single header row`,
        ).toBeLessThanOrEqual(2);
      }

      // Accessible names preserved when visual labels collapse below sm
      await expect(page.locator("#btn-how-to-play")).toHaveAttribute("aria-label", /.+/);
      await expect(page.locator("#btn-explore-names")).toHaveAttribute("aria-label", /.+/);
      if (fullscreenSupported) {
        await expect(page.locator("#btn-fullscreen")).toHaveAttribute("aria-label", /.+/);
      }
      await expect(page.locator("#btn-lang-switcher .sr-only")).toHaveText(/.+/);

      // 2. Audio Popover: zero horizontal overflow and stays within [0, 320]
      await page.locator("#btn-mute").click();
      const audioPopover = page.locator("#audio-popover");
      await expect(audioPopover).toBeVisible();
      await assertNoHorizontalOverflow(page, `Audio Popover (${locale})`);
      const popoverRect = await getElementBounds(page, "#audio-popover");
      expect(popoverRect.left).toBeGreaterThanOrEqual(-0.5);
      expect(popoverRect.right).toBeLessThanOrEqual(NARROW_VIEWPORT.width + 0.5);
      await page.locator("#btn-audio-popover-close").click();
      await expect(audioPopover).toBeHidden();

      // 3. Host Lobby -> Reaction Tray: all 6 buttons fit inside pill border at 320px with >=44x44px targets
      await page.locator("#btn-create-room").click();
      const hostPlaysToggle = page.locator("#btn-toggle-host-plays");
      await expect(hostPlaysToggle).toBeVisible();
      await hostPlaysToggle.click();

      const reactionTray = page.locator("#lobby-reaction-tray");
      await expect(reactionTray).toBeVisible();
      await reactionTray.scrollIntoViewIfNeeded();
      await assertNoHorizontalOverflow(page, `Host Lobby Reaction Tray (${locale})`);

      const trayMetrics = await reactionTray.evaluate((el) => {
        const trayRect = el.getBoundingClientRect();
        const style = window.getComputedStyle(el);
        const borderLeft = Number.parseFloat(style.borderLeftWidth) || 0;
        const borderRight = Number.parseFloat(style.borderRightWidth) || 0;
        const buttons = Array.from(el.querySelectorAll("button")).map((btn, index) => {
          const rect = btn.getBoundingClientRect();
          return {
            index,
            left: rect.left,
            right: rect.right,
            top: rect.top,
            bottom: rect.bottom,
            width: rect.width,
            height: rect.height,
          };
        });
        return {
          clientWidth: el.clientWidth,
          scrollWidth: el.scrollWidth,
          innerLeft: trayRect.left + borderLeft,
          innerRight: trayRect.right - borderRight,
          innerTop: trayRect.top,
          innerBottom: trayRect.bottom,
          buttons,
        };
      });

      expect(
        trayMetrics.scrollWidth,
        `Host Lobby Reaction Tray (${locale}): expected scrollWidth (${trayMetrics.scrollWidth}) <= clientWidth (${trayMetrics.clientWidth})`,
      ).toBeLessThanOrEqual(trayMetrics.clientWidth);
      expect(trayMetrics.buttons).toHaveLength(6);
      for (const btn of trayMetrics.buttons) {
        expect(
          btn.left,
          `Host Lobby Reaction Tray (${locale}) button[${btn.index}]: left (${btn.left}) should stay inside pill innerLeft (${trayMetrics.innerLeft})`,
        ).toBeGreaterThanOrEqual(trayMetrics.innerLeft - 0.5);
        expect(
          btn.right,
          `Host Lobby Reaction Tray (${locale}) button[${btn.index}]: right (${btn.right}) should stay inside pill innerRight (${trayMetrics.innerRight})`,
        ).toBeLessThanOrEqual(trayMetrics.innerRight + 0.5);
        expect(
          btn.width,
          `Host Lobby Reaction Tray (${locale}) button[${btn.index}]: width (${btn.width}) should be >= ${MIN_TOUCH_TARGET_PX}px`,
        ).toBeGreaterThanOrEqual(MIN_TOUCH_TARGET_PX);
        expect(
          btn.height,
          `Host Lobby Reaction Tray (${locale}) button[${btn.index}]: height (${btn.height}) should be >= ${MIN_TOUCH_TARGET_PX}px`,
        ).toBeGreaterThanOrEqual(MIN_TOUCH_TARGET_PX);
      }

      // 4. Host Lobby -> Custom Rules Drawer: preset action row wraps without clipping
      const customModeBtn = page.locator('[data-constraint-mode="custom"]');
      await expect(customModeBtn).toBeVisible();
      await customModeBtn.click();

      const presetsPanel = page.locator("#custom-presets-panel");
      await expect(presetsPanel).toBeVisible();
      await presetsPanel.scrollIntoViewIfNeeded();
      await assertNoHorizontalOverflow(page, `Custom Rules Drawer (${locale})`);

      for (const selector of DRAWER_PRESET_BUTTON_SELECTORS) {
        await assertWithinViewportAndTouchTarget(
          page,
          selector,
          NARROW_VIEWPORT.width,
          `Custom Rules Drawer (${locale})`,
        );
      }
    });
  }

  test("desktop viewport (1280x800) preserves expanded Home header labels", async ({ page }) => {
    await page.setViewportSize(DESKTOP_VIEWPORT);
    await page.goto("/?lang=en&country=IL", { waitUntil: "domcontentloaded" });
    await expect(page.locator("#btn-solo-quick-play")).toBeVisible();

    await expect(page.locator("#btn-how-to-play span")).toBeVisible();
    const langSegments = page.locator("#btn-lang-switcher > span:not(.sr-only)");
    await expect(langSegments).toHaveCount(3);
    for (let i = 0; i < 3; i += 1) {
      await expect(langSegments.nth(i)).toBeVisible();
    }
  });
});
