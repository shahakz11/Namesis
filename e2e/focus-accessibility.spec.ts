import { expect, test } from "@playwright/test";
import { attachE2eTelemetry } from "./helpers";

test.describe("Keyboard focus preservation across modals and team roster", () => {
  test("Name Explorer keeps keyboard focus on suggestion pill when activated", async ({ page }) => {
    const telemetry = await attachE2eTelemetry(page);
    await page.goto("/", { waitUntil: "domcontentloaded" });

    const exploreBtn = page.locator("#btn-home-explore-names");
    await expect(exploreBtn).toBeVisible();
    await exploreBtn.click();

    const modal = page.locator("#name-explorer-modal");
    await expect(modal).toBeVisible();

    const firstPill = modal.locator("[data-explorer-suggestion]").first();
    await expect(firstPill).toBeVisible();
    await firstPill.focus();
    await page.keyboard.press("Enter");

    const activeState = await page.evaluate(() => {
      const active = document.activeElement as HTMLElement | null;
      const dialog = document.querySelector("#name-explorer-modal");
      return {
        isBody: active === document.body,
        inDialog: Boolean(dialog && active && dialog.contains(active)),
        isSuggestion: Boolean(active?.hasAttribute("data-explorer-suggestion")),
      };
    });
    expect(activeState).toEqual({ isBody: false, inDialog: true, isSuggestion: true });
    telemetry.expectNoPageErrors();
  });

  test("Stats Backup modal opens with focus inside dialog and erasure panel keeps focus", async ({
    page,
  }) => {
    const telemetry = await attachE2eTelemetry(page);
    await page.goto("/", { waitUntil: "domcontentloaded" });

    await page.locator("#btn-home-privacy").click();
    await expect(page.locator("#modal-privacy-notice")).toBeVisible();

    await page.locator("#btn-privacy-erase-trigger").click();
    await page.locator("#btn-privacy-erase-export-backup").click();

    const backupModal = page.locator("#stats-backup-modal");
    await expect(backupModal).toBeVisible();

    const backupFocus = await page.evaluate(() => {
      const active = document.activeElement as HTMLElement | null;
      const dialog = document.querySelector("#stats-backup-modal");
      return {
        isBody: active === document.body,
        inDialog: Boolean(dialog && active && dialog.contains(active)),
        isDisabled: Boolean(
          active && "disabled" in active && (active as HTMLButtonElement).disabled,
        ),
      };
    });
    expect(backupFocus).toEqual({ isBody: false, inDialog: true, isDisabled: false });

    await backupModal.locator("#btn-backup-erase-trigger").click();
    const confirmPanel = backupModal.locator("#backup-erase-confirm-panel");
    await expect(confirmPanel).toBeVisible();
    await expect(confirmPanel).toHaveAttribute("tabindex", "-1");
    telemetry.expectNoPageErrors();
  });

  test("Team rename save and cancel restore focus to [data-rename-team-id] in lobby", async ({
    page,
  }) => {
    const telemetry = await attachE2eTelemetry(page);
    await page.goto("/", { waitUntil: "domcontentloaded" });

    await page.locator("#btn-create-room").click();
    await expect(page.locator("#lobby-room-code")).toBeVisible();

    const teamModeBtn = page.locator("#btn-play-format-team");
    if (!(await teamModeBtn.isVisible())) {
      const summary = page.locator("details summary").first();
      if (await summary.isVisible()) {
        await summary.click();
      }
    }
    await expect(teamModeBtn).toBeVisible();
    await teamModeBtn.click();
    await page.locator("#btn-add-bot").click();

    const renameBtn = page.locator("[data-rename-team-id]").first();
    await expect(renameBtn).toBeVisible();
    const teamId = await renameBtn.getAttribute("data-rename-team-id");
    expect(teamId).toBeTruthy();

    await renameBtn.focus();
    await renameBtn.click();
    const renameInput = page.locator(`#inp-rename-team-${teamId}`);
    await expect(renameInput).toBeFocused();
    await renameInput.fill("Team Alpha");
    await page.keyboard.press("Enter");
    await expect(page.locator(`[data-rename-team-id="${teamId}"]`)).toBeFocused();

    await page.locator(`[data-rename-team-id="${teamId}"]`).click();
    await expect(page.locator(`#inp-rename-team-${teamId}`)).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(page.locator(`[data-rename-team-id="${teamId}"]`)).toBeFocused();
    telemetry.expectNoPageErrors();
  });

  test("Compact country picker Tab reaches mobile sheetCloseBtn and never drops focus on desktop", async ({
    page,
  }) => {
    const telemetry = await attachE2eTelemetry(page);

    // 1. Mobile viewport: Tab cycles between active option and sheetCloseBtn
    await page.setViewportSize({ width: 375, height: 812 });
    await page.goto("/", { waitUntil: "domcontentloaded" });
    await page.locator("#btn-create-room").click();
    await expect(page.locator("#lobby-room-code")).toBeVisible();

    const trigger = page.locator('[data-country-picker-trigger="true"]').first();
    await expect(trigger).toBeVisible();
    await trigger.click();

    const popup = page.locator('[data-country-picker-popup="true"]').first();
    const closeBtn = popup.locator('[data-country-picker-close="true"]');
    await expect(popup).toBeVisible();
    await expect(closeBtn).toBeVisible();

    await page.keyboard.press("Tab");
    await expect(closeBtn).toBeFocused();
    await page.keyboard.press("Shift+Tab");
    await expect(popup.locator('[role="option"][tabindex="0"]')).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(closeBtn).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(popup).toBeHidden();
    await expect(trigger).toBeFocused();

    // 2. Desktop viewport: Tab closes popover cleanly without dropping focus to document.body
    await page.setViewportSize({ width: 1280, height: 800 });
    await trigger.click();
    await expect(popup).toBeVisible();
    await page.keyboard.press("Tab");
    await expect(popup).toBeHidden();
    const activeIsBody = await page.evaluate(() => document.activeElement === document.body);
    expect(activeIsBody).toBe(false);
    telemetry.expectNoPageErrors();
  });
});
