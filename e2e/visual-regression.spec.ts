import { expect, type Locator, type Page, test } from "@playwright/test";

const FIXED_NOW_ISO = "2026-06-15T10:00:00.000Z";
const FIXED_NOW_MS = Date.parse(FIXED_NOW_ISO);

const DESKTOP_VIEWPORT = { width: 1280, height: 800 } as const;
const MOBILE_PORTRAIT_VIEWPORT = { width: 390, height: 844 } as const;
const MOBILE_LANDSCAPE_VIEWPORT = { width: 844, height: 390 } as const;

const DYNAMIC_MASK_SELECTORS = [
  "#timer-pill",
  "#timer-bar-fill",
  "#home-daily-countdown",
  "#podium-daily-countdown",
  "#daily-modal-countdown",
  "#btn-room-invite",
] as const;

const SEEDED_PROFILE = {
  nickname: "דנה",
  avatar: {
    emoji: "🦊",
    color: "amber",
  },
} as const;

const SEEDED_SOLO_CAREER_STATS = {
  version: 1,
  gamesPlayed: 12,
  wins: 7,
  currentStreak: 3,
  bestStreak: 4,
  bestScore: 340,
  rarestName: {
    name: "ירדנה",
    count: 11,
  },
  updatedAt: FIXED_NOW_MS - 3_600_000,
} as const;

const SEEDED_DAILY_CHALLENGE = {
  version: 1,
  currentStreak: 4,
  bestStreak: 6,
  lastCompletedDateKey: "2026-06-14",
  updatedAt: FIXED_NOW_MS - 7_200_000,
  history: {
    "2026-06-11": {
      dateKey: "2026-06-11",
      puzzleNumber: 162,
      score: 265,
      rank: 2,
      rounds: ["rare", "very_rare", "familiar", "rare", "legendary"],
      completedAt: Date.parse("2026-06-11T17:30:00.000Z"),
    },
    "2026-06-12": {
      dateKey: "2026-06-12",
      puzzleNumber: 163,
      score: 310,
      rank: 1,
      rounds: ["legendary", "rare", "very_rare", "rare", "familiar"],
      completedAt: Date.parse("2026-06-12T18:10:00.000Z"),
    },
    "2026-06-13": {
      dateKey: "2026-06-13",
      puzzleNumber: 164,
      score: 290,
      rank: 1,
      rounds: ["very_rare", "rare", "rare", "legendary", "familiar"],
      completedAt: Date.parse("2026-06-13T16:45:00.000Z"),
    },
    "2026-06-14": {
      dateKey: "2026-06-14",
      puzzleNumber: 165,
      score: 335,
      rank: 1,
      rounds: ["legendary", "very_rare", "rare", "legendary", "rare"],
      completedAt: Date.parse("2026-06-14T19:00:00.000Z"),
    },
  },
} as const;

function createSeededSoloCheckpoint(phase: "input" | "results") {
  const isResults = phase === "results";
  const round = isResults ? 3 : 2;
  const players = {
    "player-human": {
      id: "player-human",
      nickname: "דנה",
      score: isResults ? 290 : 120,
      isBot: false,
      isHost: true,
      avatarEmoji: "🦊",
      avatarColor: "amber",
      connected: true,
      joinedMidRound: false,
      streak: isResults ? 2 : 1,
      validRounds: isResults ? 3 : 1,
      firstPlaceCount: isResults ? 2 : 1,
      bestRarityCount: 11,
    },
    "bot-1": {
      id: "bot-1",
      nickname: "אורי (בוט)",
      score: isResults ? 215 : 70,
      isBot: true,
      isHost: false,
      botEmoji: "🤖",
      botTag: "חכם",
      botDifficulty: "medium",
      avatarColor: "cyan",
      connected: true,
      joinedMidRound: false,
      streak: 0,
      validRounds: isResults ? 3 : 1,
      firstPlaceCount: 0,
      bestRarityCount: 42,
    },
    "bot-2": {
      id: "bot-2",
      nickname: "נועה (בוט)",
      score: isResults ? 145 : 50,
      isBot: true,
      isHost: false,
      botEmoji: "🧠",
      botTag: "נועז",
      botDifficulty: "medium",
      avatarColor: "fuchsia",
      connected: true,
      joinedMidRound: false,
      streak: 0,
      validRounds: isResults ? 2 : 1,
      firstPlaceCount: 0,
      bestRarityCount: 128,
    },
  };

  const roundResults = isResults
    ? {
        3: [
          {
            playerId: "player-human",
            nickname: "דנה",
            submittedName: "אביגיל",
            canonicalName: "אביגיל",
            count: 11,
            status: "valid",
            rank: 1,
            basePoints: 100,
            rarityBonus: 20,
            multiplier: 2,
            points: 240,
            rarityTier: "legendary",
            rarityPct: 96,
            source: "local_db",
          },
          {
            playerId: "bot-1",
            nickname: "אורי (בוט)",
            submittedName: "איתמר",
            canonicalName: "איתמר",
            count: 42,
            status: "valid",
            rank: 2,
            basePoints: 70,
            rarityBonus: 0,
            multiplier: 2,
            points: 140,
            rarityTier: "very_rare",
            rarityPct: 82,
            source: "local_db",
          },
          {
            playerId: "bot-2",
            nickname: "נועה (בוט)",
            submittedName: "אדם",
            canonicalName: "אדם",
            count: 128,
            status: "valid",
            rank: 3,
            basePoints: 50,
            rarityBonus: 0,
            multiplier: 2,
            points: 100,
            rarityTier: "rare",
            rarityPct: 68,
            source: "local_db",
          },
        ],
      }
    : {};

  return {
    version: 1,
    kind: "solo",
    country: "IL",
    hostNickname: "דנה",
    localPlayerId: "player-human",
    roundRemainingMs: isResults ? 0 : 24_000,
    completedRoundOutcomes: isResults ? ["rare", "very_rare", "legendary"] : ["rare"],
    savedAt: FIXED_NOW_MS - 5_000,
    room: {
      code: "VIS01",
      phase,
      round,
      constraint: "starts_alef",
      usedConstraints: ["none", "starts_alef"],
      roundConstraints: {
        1: "none",
        2: "starts_alef",
        3: "starts_alef",
      },
      settings: {
        country: "IL",
        roundsCount: 3,
        roundDurationSec: 30,
        constraintMode: "classic",
        customConstraintId: "none",
        botDifficulty: "medium",
        hostPlays: true,
        resultsAutoAdvanceSec: 0,
        allowSpectators: false,
        friendlyNicknames: false,
        finalRoundMultiplier: true,
        countdownSec: 3,
      },
      phaseStartedAt: FIXED_NOW_MS - 6_000,
      roundEndsAt: isResults ? null : FIXED_NOW_MS + 24_000,
      roundRemainingMs: isResults ? 0 : 24_000,
      roundTotalDurationMs: 30_000,
      isPaused: false,
      isLocked: false,
      roundToken: round,
      isFinalizingRound: false,
      players,
      submissions: {},
      submittedPlayerIds: isResults ? ["player-human", "bot-1", "bot-2"] : ["bot-1"],
      roundResults,
      rarestOverall: {
        name: "אביגיל",
        count: 11,
        playerId: "player-human",
        nickname: "דנה",
        round: 3,
      },
      mostCommonOverall: {
        name: "אדם",
        count: 128,
        playerId: "bot-2",
        nickname: "נועה (בוט)",
        round: 3,
      },
      mostConsistentPlayer: {
        playerId: "player-human",
        nickname: "דנה",
        validRounds: 3,
        firstPlaceCount: 2,
        bestRarityCount: 11,
      },
      totalDuplicateCollisions: 0,
      version: 10 + round,
      updatedAt: FIXED_NOW_MS - 5_000,
    },
  };
}

interface PreparePageOptions {
  viewport: { width: number; height: number };
  lang: "he" | "en";
  soloCheckpointPhase?: "input" | "results";
}

async function prepareDeterministicPage(page: Page, options: PreparePageOptions): Promise<void> {
  await page.setViewportSize(options.viewport);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.clock.install({ time: new Date(FIXED_NOW_ISO) });
  await page.clock.setFixedTime(new Date(FIXED_NOW_ISO));

  // Block or stub external requests so visual runs stay offline-safe and deterministic.
  await page.route("**/*", async (route) => {
    const url = route.request().url();
    if (
      url.startsWith("http://127.0.0.1:") ||
      url.startsWith("http://localhost:") ||
      url.startsWith("data:") ||
      url.startsWith("blob:")
    ) {
      await route.continue();
      return;
    }

    if (url.startsWith("https://fonts.googleapis.com/")) {
      await route.fulfill({
        status: 200,
        contentType: "text/css; charset=utf-8",
        body: "",
      });
      return;
    }

    await route.abort("blockedbyclient");
  });

  const seededStorage: Record<string, string> = {
    namesis_ui_lang_v1: options.lang,
    namesis_home_country_v1: "IL",
    namesis_player_profile_v1: JSON.stringify(SEEDED_PROFILE),
    "namesis_solo_career_stats_v1:IL": JSON.stringify(SEEDED_SOLO_CAREER_STATS),
    "namesis_daily_challenge_v1:IL": JSON.stringify(SEEDED_DAILY_CHALLENGE),
  };

  if (options.soloCheckpointPhase) {
    seededStorage["namesis_solo_checkpoint_v1"] = JSON.stringify(
      createSeededSoloCheckpoint(options.soloCheckpointPhase),
    );
  }

  await page.addInitScript((entries: Record<string, string>) => {
    window.localStorage.clear();
    window.sessionStorage.clear();
    for (const [key, value] of Object.entries(entries)) {
      window.localStorage.setItem(key, value);
    }
  }, seededStorage);

  await page.goto(`/?lang=${options.lang}`, { waitUntil: "domcontentloaded" });
  await expect(page.locator("#btn-solo-quick-play")).toBeVisible();
  await waitForVisualStability(page);
}

async function waitForVisualStability(page: Page): Promise<void> {
  await page.evaluate(async () => {
    // Ensure async font stylesheets have finished toggling media or settled with fallback fonts.
    const fontLinks = Array.from(
      document.querySelectorAll<HTMLLinkElement>('link[href*="fonts.googleapis.com"]'),
    );
    for (const link of fontLinks) {
      if (link.media === "print") {
        link.media = "all";
      }
    }
    if (document.fonts) {
      await document.fonts.ready;
    }
    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => {
        requestAnimationFrame(() => resolve());
      });
    });
  });
}

async function collectVisibleMasks(page: Page): Promise<Locator[]> {
  const masks: Locator[] = [];
  for (const selector of DYNAMIC_MASK_SELECTORS) {
    const locator = page.locator(selector);
    if ((await locator.count()) > 0 && (await locator.first().isVisible())) {
      masks.push(locator.first());
    }
  }
  return masks;
}

async function expectVisualBaseline(page: Page, name: string): Promise<void> {
  await waitForVisualStability(page);
  const mask = await collectVisibleMasks(page);
  await expect(page).toHaveScreenshot(`${name}.png`, {
    animations: "disabled",
    caret: "hide",
    mask,
  });
}

test.describe("Namesis visual regression baselines", () => {
  test("home screen renders cleanly on desktop LTR (?lang=en)", async ({ page }) => {
    await prepareDeterministicPage(page, {
      viewport: DESKTOP_VIEWPORT,
      lang: "en",
    });

    await expect(page.locator("html")).toHaveAttribute("dir", "ltr");
    await expectVisualBaseline(page, "home-desktop-ltr");
  });

  test("home screen renders cleanly on desktop RTL (?lang=he)", async ({ page }) => {
    await prepareDeterministicPage(page, {
      viewport: DESKTOP_VIEWPORT,
      lang: "he",
    });

    await expect(page.locator("html")).toHaveAttribute("dir", "rtl");
    await expectVisualBaseline(page, "home-desktop-rtl");
  });

  test("home screen renders cleanly on mobile portrait", async ({ page }) => {
    await prepareDeterministicPage(page, {
      viewport: MOBILE_PORTRAIT_VIEWPORT,
      lang: "he",
    });

    await expectVisualBaseline(page, "home-mobile-portrait");
  });

  test("home screen renders cleanly on mobile landscape", async ({ page }) => {
    await prepareDeterministicPage(page, {
      viewport: MOBILE_LANDSCAPE_VIEWPORT,
      lang: "he",
    });

    await expectVisualBaseline(page, "home-mobile-landscape");
  });

  test("solo input screen renders cleanly on desktop RTL", async ({ page }) => {
    await prepareDeterministicPage(page, {
      viewport: DESKTOP_VIEWPORT,
      lang: "he",
      soloCheckpointPhase: "input",
    });

    await page.locator("#btn-resume-solo").click();
    await expect(page.locator("#inp-guess")).toBeVisible();
    await expectVisualBaseline(page, "solo-input-desktop-rtl");
  });

  test("solo input screen renders cleanly on mobile portrait", async ({ page }) => {
    await prepareDeterministicPage(page, {
      viewport: MOBILE_PORTRAIT_VIEWPORT,
      lang: "he",
      soloCheckpointPhase: "input",
    });

    await page.locator("#btn-resume-solo").click();
    await expect(page.locator("#inp-guess")).toBeVisible();
    await expectVisualBaseline(page, "solo-input-mobile-portrait");
  });

  test("results screen renders cleanly on desktop RTL", async ({ page }) => {
    await prepareDeterministicPage(page, {
      viewport: DESKTOP_VIEWPORT,
      lang: "he",
      soloCheckpointPhase: "results",
    });

    await page.locator("#btn-resume-solo").click();
    const skipReveal = page.locator("#btn-skip-reveal");
    if (await skipReveal.isVisible()) {
      await skipReveal.click();
    }
    await expect(page.locator("#btn-next-round")).toBeVisible();
    await expectVisualBaseline(page, "results-desktop-rtl");
  });

  test("podium screen renders cleanly on desktop RTL", async ({ page }) => {
    await prepareDeterministicPage(page, {
      viewport: DESKTOP_VIEWPORT,
      lang: "he",
      soloCheckpointPhase: "results",
    });

    await page.locator("#btn-resume-solo").click();
    const skipReveal = page.locator("#btn-skip-reveal");
    if (await skipReveal.isVisible()) {
      await skipReveal.click();
    }
    await page.locator("#btn-next-round").click();
    await expect(page.locator("#btn-play-again")).toBeVisible();
    await expectVisualBaseline(page, "podium-desktop-rtl");
  });

  test("daily archive modal renders cleanly on desktop RTL", async ({ page }) => {
    await prepareDeterministicPage(page, {
      viewport: DESKTOP_VIEWPORT,
      lang: "he",
    });

    await page.locator("#btn-daily-hub").click();
    const archiveTab = page.locator("#daily-hub-tab-archive");
    await expect(archiveTab).toBeVisible();
    await archiveTab.click();
    await expect(page.locator("#daily-hub-archive-grid")).toBeVisible();
    await expectVisualBaseline(page, "daily-archive-modal-desktop-rtl");
  });

  test("daily archive modal renders cleanly on mobile landscape", async ({ page }) => {
    await prepareDeterministicPage(page, {
      viewport: MOBILE_LANDSCAPE_VIEWPORT,
      lang: "he",
    });

    await page.locator("#btn-daily-hub").click();
    const archiveTab = page.locator("#daily-hub-tab-archive");
    await expect(archiveTab).toBeVisible();
    await archiveTab.click();
    await expect(page.locator("#daily-hub-archive-grid")).toBeVisible();
    await expectVisualBaseline(page, "daily-archive-modal-mobile-landscape");
  });
});
