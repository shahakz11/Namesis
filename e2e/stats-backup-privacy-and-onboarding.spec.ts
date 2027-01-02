import {
  getDailyChallengeStorageKey,
  getSoloCareerStatsStorageKey,
  HOW_TO_PLAY_SEEN_STORAGE_KEY,
  TELEMETRY_OPT_OUT_STORAGE_KEY,
  UI_LANG_STORAGE_KEY,
} from "../src/network/storageKeys";
import { advanceThroughCountdownToInput, expect, test } from "./helpers";

const FIXED_TEST_TIME = new Date("2026-06-15T10:00:00.000Z");

const IL_SOLO_KEY = getSoloCareerStatsStorageKey("IL");
const US_SOLO_KEY = getSoloCareerStatsStorageKey("US");
const IL_DAILY_KEY = getDailyChallengeStorageKey("IL");

const SEEDED_IL_SOLO_STATS = {
  version: 1,
  gamesPlayed: 4,
  wins: 3,
  currentStreak: 2,
  bestStreak: 3,
  bestScore: 320,
  rarestName: { name: "דוד", count: 1200 },
  updatedAt: FIXED_TEST_TIME.getTime(),
};

const SEEDED_US_SOLO_STATS = {
  version: 1,
  gamesPlayed: 2,
  wins: 1,
  currentStreak: 1,
  bestStreak: 1,
  bestScore: 180,
  rarestName: { name: "Liam", count: 5000 },
  updatedAt: FIXED_TEST_TIME.getTime(),
};

const SEEDED_IL_DAILY_STATE = {
  version: 1,
  currentStreak: 2,
  bestStreak: 2,
  lastCompletedDateKey: "2026-06-15",
  history: {
    "2026-06-14": {
      dateKey: "2026-06-14",
      puzzleNumber: 100,
      score: 210,
      rank: 2,
      rounds: ["rare", "very_rare", "familiar", "rare", "legendary"],
      completedAt: FIXED_TEST_TIME.getTime() - 86_400_000,
    },
    "2026-06-15": {
      dateKey: "2026-06-15",
      puzzleNumber: 101,
      score: 260,
      rank: 1,
      rounds: ["legendary", "rare", "rare", "very_rare", "rare"],
      completedAt: FIXED_TEST_TIME.getTime(),
    },
  },
  updatedAt: FIXED_TEST_TIME.getTime(),
};

async function openBackupModalFromHome(page: import("@playwright/test").Page): Promise<void> {
  await page.locator("#btn-home-privacy").click();
  await expect(page.locator("#modal-privacy-notice")).toBeVisible();
  await page.locator("#btn-privacy-erase-trigger").click();
  await page.locator("#btn-privacy-erase-export-backup").click();
  await expect(page.locator("#stats-backup-modal")).toBeVisible();
}

test.describe("Stats Backup, Privacy opt-out, local erasure, and modal auto-pause E2E", () => {
  test("Stats Backup generates NMS1-... code, previews stats, and persists Merge and Replace All restores across reload", async ({
    page,
  }) => {
    await page.goto("/?lang=en", { waitUntil: "domcontentloaded" });

    // Seed Device A stats (IL solo + IL daily)
    await page.evaluate(
      ({ ilSoloKey, ilDailyKey, soloStats, dailyState }) => {
        window.localStorage.setItem(ilSoloKey, JSON.stringify(soloStats));
        window.localStorage.setItem(ilDailyKey, JSON.stringify(dailyState));
      },
      {
        ilSoloKey: IL_SOLO_KEY,
        ilDailyKey: IL_DAILY_KEY,
        soloStats: SEEDED_IL_SOLO_STATS,
        dailyState: SEEDED_IL_DAILY_STATE,
      },
    );

    await page.reload({ waitUntil: "domcontentloaded" });
    await openBackupModalFromHome(page);

    // Wait for NMS1-... transfer code generation
    const codeValueEl = page.locator("#backup-transfer-code-value");
    await expect(codeValueEl).toHaveText(/^NMS1-[A-Za-z0-9_-]+$/);
    await expect(page.locator("#btn-backup-copy-code")).toBeEnabled();
    const transferCode = (await codeValueEl.textContent())?.trim() ?? "";
    expect(transferCode.startsWith("NMS1-")).toBe(true);

    // Simulate Device B: clear IL stats and seed distinct US solo stats
    await page.evaluate(
      ({ ilSoloKey, ilDailyKey, usSoloKey, usStats }) => {
        window.localStorage.removeItem(ilSoloKey);
        window.localStorage.removeItem(ilDailyKey);
        window.localStorage.setItem(usSoloKey, JSON.stringify(usStats));
      },
      {
        ilSoloKey: IL_SOLO_KEY,
        ilDailyKey: IL_DAILY_KEY,
        usSoloKey: US_SOLO_KEY,
        usStats: SEEDED_US_SOLO_STATS,
      },
    );

    await page.reload({ waitUntil: "domcontentloaded" });
    await openBackupModalFromHome(page);

    // Paste NMS1-... code and preview
    const restoreInput = page.locator("#backup-restore-code-input");
    await restoreInput.fill(transferCode);
    await page.locator("#btn-backup-preview-restore").click();

    const previewCard = page.locator("#backup-preview-card");
    await expect(previewCard).toBeVisible();
    await expect(page.locator("#backup-preview-daily-count")).toHaveText("2");
    await expect(page.locator("#backup-preview-best-streak")).toHaveText("2");
    await expect(page.locator("#backup-preview-solo-games")).toHaveText("4");

    // 1. Merge restore (default mode) keeps both restored IL stats and existing US stats
    await expect(page.locator("#btn-backup-mode-merge")).toHaveAttribute("aria-checked", "true");
    await page.locator("#btn-backup-confirm-restore").click();
    await expect(page.locator("#backup-success-banner")).toBeVisible();

    await page.reload({ waitUntil: "domcontentloaded" });
    const afterMerge = await page.evaluate(
      ({ ilSoloKey, ilDailyKey, usSoloKey }) => ({
        ilSolo: window.localStorage.getItem(ilSoloKey),
        ilDaily: window.localStorage.getItem(ilDailyKey),
        usSolo: window.localStorage.getItem(usSoloKey),
      }),
      { ilSoloKey: IL_SOLO_KEY, ilDailyKey: IL_DAILY_KEY, usSoloKey: US_SOLO_KEY },
    );
    expect(JSON.parse(afterMerge.ilSolo ?? "null")?.gamesPlayed).toBe(4);
    expect(Object.keys(JSON.parse(afterMerge.ilDaily ?? "null")?.history ?? {})).toHaveLength(2);
    expect(JSON.parse(afterMerge.usSolo ?? "null")?.gamesPlayed).toBe(2);

    // 2. Replace All restore overwrites local stats with the backup (clearing extra US stats)
    await openBackupModalFromHome(page);
    await page.locator("#backup-restore-code-input").fill(transferCode);
    await page.locator("#btn-backup-preview-restore").click();
    await expect(previewCard).toBeVisible();

    await page.locator("#btn-backup-mode-replace").click();
    await expect(page.locator("#btn-backup-mode-replace")).toHaveAttribute("aria-checked", "true");
    await expect(page.locator("#backup-replace-warning")).toBeVisible();

    await page.locator("#btn-backup-confirm-restore").click();
    await expect(page.locator("#backup-success-banner")).toBeVisible();

    await page.reload({ waitUntil: "domcontentloaded" });
    const afterReplace = await page.evaluate(
      ({ ilSoloKey, ilDailyKey, usSoloKey }) => ({
        ilSolo: window.localStorage.getItem(ilSoloKey),
        ilDaily: window.localStorage.getItem(ilDailyKey),
        usSolo: window.localStorage.getItem(usSoloKey),
      }),
      { ilSoloKey: IL_SOLO_KEY, ilDailyKey: IL_DAILY_KEY, usSoloKey: US_SOLO_KEY },
    );
    expect(JSON.parse(afterReplace.ilSolo ?? "null")?.gamesPlayed).toBe(4);
    expect(Object.keys(JSON.parse(afterReplace.ilDaily ?? "null")?.history ?? {})).toHaveLength(2);
    expect(afterReplace.usSolo).toBeNull();
  });

  test("Privacy Notice persists telemetry opt-out and performs two-step local erasure in preserve-preferences and full modes", async ({
    page,
  }) => {
    // Use clean "/" URL so reload after full erasure does not re-apply ?lang=en from query params
    await page.goto("/", { waitUntil: "domcontentloaded" });

    await page.evaluate(
      ({ uiLangKey, ilSoloKey, soloStats }) => {
        window.localStorage.setItem(uiLangKey, "en");
        window.localStorage.setItem(ilSoloKey, JSON.stringify(soloStats));
      },
      {
        uiLangKey: UI_LANG_STORAGE_KEY,
        ilSoloKey: IL_SOLO_KEY,
        soloStats: SEEDED_IL_SOLO_STATS,
      },
    );
    await page.reload({ waitUntil: "domcontentloaded" });

    // Open Privacy Notice and toggle telemetry opt-out
    await page.locator("#btn-home-privacy").click();
    await expect(page.locator("#modal-privacy-notice")).toBeVisible();

    const telemetrySwitch = page.locator("#btn-toggle-telemetry");
    const statusBadge = page.locator("#privacy-telemetry-status-badge");
    await expect(telemetrySwitch).toHaveAttribute("aria-checked", "true");
    await expect(statusBadge).toHaveAttribute("data-telemetry-status", "on");

    await telemetrySwitch.click();
    await expect(telemetrySwitch).toHaveAttribute("aria-checked", "false");
    await expect(statusBadge).toHaveAttribute("data-telemetry-status", "off");

    // Reload and verify telemetry opt-out persisted
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.locator("#btn-home-privacy").click();
    await expect(page.locator("#modal-privacy-notice")).toBeVisible();
    await expect(page.locator("#btn-toggle-telemetry")).toHaveAttribute("aria-checked", "false");
    await expect(page.locator("#privacy-telemetry-status-badge")).toHaveAttribute(
      "data-telemetry-status",
      "off",
    );

    // 1. Two-step erasure with preserve-preferences checked
    await page.locator("#btn-privacy-erase-trigger").click();
    const confirmPanel = page.locator("#privacy-erase-confirm-panel");
    await expect(confirmPanel).toBeVisible();

    await page.locator("#privacy-erase-preserve-prefs").check();
    await Promise.all([
      page.waitForEvent("load"),
      page.locator("#btn-privacy-erase-confirm").click(),
    ]);
    await expect(page.locator("#btn-home-privacy")).toBeVisible();

    const afterPreserveErase = await page.evaluate(
      ({ ilSoloKey, uiLangKey, telemetryKey }) => ({
        ilSolo: window.localStorage.getItem(ilSoloKey),
        uiLang: window.localStorage.getItem(uiLangKey),
        telemetryOptOut: window.localStorage.getItem(telemetryKey),
      }),
      {
        ilSoloKey: IL_SOLO_KEY,
        uiLangKey: UI_LANG_STORAGE_KEY,
        telemetryKey: TELEMETRY_OPT_OUT_STORAGE_KEY,
      },
    );
    expect(afterPreserveErase.ilSolo).toBeNull();
    expect(afterPreserveErase.uiLang).toBe("en");
    expect(afterPreserveErase.telemetryOptOut).toBe("true");

    // 2. Two-step full erasure (preserve-preferences unchecked) clears stats and preferences
    await page.evaluate(
      ({ ilSoloKey, soloStats }) => {
        window.localStorage.setItem(ilSoloKey, JSON.stringify(soloStats));
      },
      { ilSoloKey: IL_SOLO_KEY, soloStats: SEEDED_IL_SOLO_STATS },
    );

    await page.locator("#btn-home-privacy").click();
    await expect(page.locator("#modal-privacy-notice")).toBeVisible();
    await page.locator("#btn-privacy-erase-trigger").click();
    await expect(page.locator("#privacy-erase-confirm-panel")).toBeVisible();
    await expect(page.locator("#privacy-erase-preserve-prefs")).not.toBeChecked();

    await Promise.all([
      page.waitForEvent("load"),
      page.locator("#btn-privacy-erase-confirm").click(),
    ]);
    await expect(page.locator("#btn-home-privacy")).toBeVisible();

    const afterFullErase = await page.evaluate(
      ({ ilSoloKey, uiLangKey, telemetryKey }) => ({
        ilSolo: window.localStorage.getItem(ilSoloKey),
        uiLang: window.localStorage.getItem(uiLangKey),
        telemetryOptOut: window.localStorage.getItem(telemetryKey),
      }),
      {
        ilSoloKey: IL_SOLO_KEY,
        uiLangKey: UI_LANG_STORAGE_KEY,
        telemetryKey: TELEMETRY_OPT_OUT_STORAGE_KEY,
      },
    );
    expect(afterFullErase.ilSolo).toBeNull();
    expect(afterFullErase.uiLang).toBeNull();
    expect(afterFullErase.telemetryOptOut).toBeNull();
  });

  test("Opening How to Play during a timed Solo input round auto-pauses the timer and resumes on close", async ({
    page,
  }) => {
    await page.clock.install({ time: FIXED_TEST_TIME });

    await page.goto("/?lang=en", { waitUntil: "domcontentloaded" });
    await page.locator("#btn-solo-quick-play").click();
    await expect(page.locator("#solo-setup-card")).toBeVisible();

    await page.locator('label:has(input[name="lobby-rounds"][value="3"])').click();
    await page.locator('label:has(input[name="lobby-timer"][value="30"])').click();
    await page.locator("#btn-mode-none").click();

    await page.locator("#btn-start-game").click();
    await advanceThroughCountdownToInput(page);

    // Let timer tick down by 3 seconds before opening How to Play
    const initialSec = Number(await page.locator("#timer-seconds").textContent());
    await page.clock.runFor(3_000);
    const beforeModalSec = Number(await page.locator("#timer-seconds").textContent());
    expect(beforeModalSec).toBeLessThan(initialSec);

    // Open How to Play from header bar -> Solo round must auto-pause
    await page.locator("#btn-how-to-play").click();
    const htpModal = page.locator("#modal-how-to-play");
    await expect(htpModal).toBeVisible();

    const timerStrip = htpModal.locator("#modal-round-timer-strip");
    await expect(timerStrip).toBeVisible();
    await expect(timerStrip).toHaveAttribute("data-timer-state", "paused");

    const frozenModalSec = await htpModal.locator("#modal-round-timer-seconds").textContent();
    expect(Number(frozenModalSec)).toBeGreaterThan(0);

    // Virtual clock advances while modal is open, but paused round timer remains frozen
    await page.clock.runFor(6_000);
    await expect(htpModal.locator("#modal-round-timer-seconds")).toHaveText(frozenModalSec ?? "");

    // Close modal -> round resumes and timer continues counting down
    await htpModal.locator("button.btn-primary-glow").click();
    await expect(htpModal).toBeHidden();

    const resumedSec = Number(await page.locator("#timer-seconds").textContent());
    await page.clock.runFor(4_000);
    const afterResumeSec = Number(await page.locator("#timer-seconds").textContent());
    expect(afterResumeSec).toBeLessThan(resumedSec);
  });
});

test.describe("First-visit How to Play onboarding", () => {
  test.use({ skipMarkHowToPlaySeen: true });

  test("renders dismissible inline rarity strip on first visit without blocking modal and persists dismissal across reload", async ({
    page,
  }) => {
    await page.goto("/?lang=en", { waitUntil: "domcontentloaded" });

    // No blocking auto-open modal on first visit
    const htpModal = page.locator("#modal-how-to-play");
    await expect(htpModal).toHaveCount(0);

    // Inline rarity strip renders with 3 unclipped example cards
    const strip = page.locator("#home-rarity-strip");
    await expect(strip).toBeVisible();
    await expect(strip.locator("[data-rarity-example-name]")).toHaveCount(3);
    await expect(strip.locator("[data-rarity-example-count]")).toHaveCount(3);
    await expect(strip.locator("[data-rarity-example-badge]")).toHaveCount(3);

    // Dismiss button has >= 44x44px touch target
    const dismissBtn = strip.locator("#btn-rarity-strip-dismiss");
    const box = await dismissBtn.boundingBox();
    expect(box?.width ?? 0).toBeGreaterThanOrEqual(44);
    expect(box?.height ?? 0).toBeGreaterThanOrEqual(44);

    // No horizontal overflow
    const hasHorizontalOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
    );
    expect(hasHorizontalOverflow).toBe(false);

    // Clicking Full rules opens #modal-how-to-play manually
    await strip.locator("#btn-rarity-strip-rules").click();
    await expect(htpModal).toBeVisible();
    await htpModal.locator("button.btn-primary-glow").click();
    await expect(htpModal).toBeHidden();

    // Dismiss inline strip and verify persistence
    await dismissBtn.click();
    await expect(strip).toHaveCount(0);

    const seenFlag = await page.evaluate(
      (key) => window.localStorage.getItem(key),
      HOW_TO_PLAY_SEEN_STORAGE_KEY,
    );
    expect(seenFlag).toBe("1");

    // Reloading the page keeps both strip and modal hidden
    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(page.locator("#btn-solo-quick-play")).toBeVisible();
    await expect(strip).toHaveCount(0);
    await expect(htpModal).toHaveCount(0);
  });
});
