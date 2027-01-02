// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getCountryCalibration } from "@/engine/calibration";
import { generateSoloConstraints } from "@/engine/daily";
import { createRoomState } from "@/engine/room";
import {
  generateSoloSeed,
  isValidSoloChallengeConstraintMode,
  normalizeSoloSeed,
} from "@/engine/soloSeedFormat";
import { registerEnCatalog, setLocale } from "@/i18n";
import { deferredEnCatalog } from "@/i18n/deferredEn";
import { buildSoloChallengeUrl, extractSoloChallengeFromUrl } from "@/network/soloChallengeUrl";
import { loadSoloCheckpoint, type SavedSoloDailyCheckpoint } from "@/network/storage/checkpoints";
import { loadHostSettings, saveHostSettings } from "@/network/storage/hostSettings";
import { getSoloCheckpointStorageKey } from "@/network/storageKeys";
import { mountNamesisApp } from "@/ui/app";
import { createSoloChallengeBanner } from "@/ui/components/soloChallengeBanner";
import { createPodiumScreen } from "@/ui/screens/podium";
import { createPodiumShare } from "@/ui/screens/podium/podiumShare";
import { buildSoloChallengeGameSettings } from "@/ui/session/soloChallengeHelpers";
import { normalizeShareUrl } from "@/ui/share/shareSummary";
import { parseInitialUrlDeepLinks } from "@/ui/shell/urlAndTitle";

describe("Solo challenge seed format & deterministic constraints", () => {
  it("generates 6-char unambiguous uppercase alphanumeric seeds", () => {
    for (let i = 0; i < 30; i += 1) {
      const seed = generateSoloSeed();
      expect(seed).toMatch(/^[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{6}$/);
      expect(normalizeSoloSeed(seed)).toBe(seed);
    }
  });

  it("validates and normalizes seeds and constraint modes strictly", () => {
    expect(normalizeSoloSeed("  k7m4p2  ")).toBe("K7M4P2");
    expect(normalizeSoloSeed("ABCD")).toBe("ABCD");
    expect(normalizeSoloSeed("A1B2C3D4E5F6")).toBe("A1B2C3D4E5F6");
    expect(normalizeSoloSeed("ABC")).toBeNull();
    expect(normalizeSoloSeed("A1B2C3D4E5F67")).toBeNull();
    expect(normalizeSoloSeed("K7M4-2")).toBeNull();
    expect(normalizeSoloSeed("<script>")).toBeNull();
    expect(normalizeSoloSeed(123456)).toBeNull();

    expect(isValidSoloChallengeConstraintMode("classic")).toBe(true);
    expect(isValidSoloChallengeConstraintMode("spicy")).toBe(true);
    expect(isValidSoloChallengeConstraintMode("none")).toBe(true);
    expect(isValidSoloChallengeConstraintMode("custom")).toBe(false);
    expect(isValidSoloChallengeConstraintMode("invalid")).toBe(false);
  });

  it("derives identical round constraints for two separate runs with the same seed and settings", () => {
    const first = generateSoloConstraints("K7M4P2", {
      country: "IL",
      roundsCount: 5,
      constraintMode: "classic",
    });
    const second = generateSoloConstraints("k7m4p2", {
      country: "IL",
      roundsCount: 5,
      constraintMode: "classic",
    });
    expect(first).toEqual(second);
    expect(first).toHaveLength(5);
    expect(new Set(first).size).toBe(5);

    const usFirst = generateSoloConstraints("K7M4P2", {
      country: "US",
      roundsCount: 7,
      constraintMode: "spicy",
    });
    const usSecond = generateSoloConstraints("K7M4P2", {
      country: "US",
      roundsCount: 7,
      constraintMode: "spicy",
    });
    expect(usFirst).toEqual(usSecond);
    expect(usFirst).toHaveLength(7);
    expect(new Set(usFirst).size).toBe(7);

    const noneMode = generateSoloConstraints("K7M4P2", {
      country: "IL",
      roundsCount: 3,
      constraintMode: "none",
    });
    expect(noneMode).toEqual(["none", "none", "none"]);
  });

  it("varies constraints across distinct seeds", () => {
    const seeds = ["K7M4P2", "Q9X3W8", "B4N6T5", "H2J8R4", "V5C9Z7"];
    const sequences = new Set(
      seeds.map((seed) =>
        generateSoloConstraints(seed, {
          country: "IL",
          roundsCount: 5,
          constraintMode: "classic",
        }).join(","),
      ),
    );
    expect(sequences.size).toBeGreaterThan(1);
  });
});

describe("Solo challenge URL encoding, validation & deep-link precedence", () => {
  it("builds and extracts a full Solo challenge deep link cleanly", () => {
    const built = buildSoloChallengeUrl("https://namesis.app/", {
      seed: "k7m4p2",
      country: "US",
      roundsCount: 5,
      constraintMode: "spicy",
      targetScore: 425,
      challengerName: "Maya",
      locale: "en",
    });
    expect(built).toBe("https://namesis.app/?solo=K7M4P2&c=US&r=5&m=spicy&target=425&by=Maya");

    const parsed = extractSoloChallengeFromUrl(built ?? "");
    expect(parsed).toEqual({
      seed: "K7M4P2",
      country: "US",
      roundsCount: 5,
      constraintMode: "spicy",
      targetScore: 425,
      challengerName: "Maya",
    });

    // Cross-locale link (IL dataset + English UI) preserves explicit &lang=en
    const crossLocale = buildSoloChallengeUrl("https://namesis.app/", {
      seed: "K7M4P2",
      country: "IL",
      roundsCount: 5,
      constraintMode: "classic",
      targetScore: 300,
      locale: "en",
    });
    expect(crossLocale).toBe(
      "https://namesis.app/?solo=K7M4P2&c=IL&r=5&m=classic&target=300&lang=en",
    );
  });

  it("omits lang=he for default Hebrew locale and handles anonymous challengers", () => {
    const built = buildSoloChallengeUrl("https://namesis.app/", {
      seed: "Q9X3W8",
      country: "IL",
      roundsCount: 3,
      constraintMode: "classic",
      targetScore: 180,
      locale: "he",
    });
    expect(built).toBe("https://namesis.app/?solo=Q9X3W8&c=IL&r=3&m=classic&target=180");
    expect(extractSoloChallengeFromUrl(built ?? "")).toEqual({
      seed: "Q9X3W8",
      country: "IL",
      roundsCount: 3,
      constraintMode: "classic",
      targetScore: 180,
    });
  });

  it("rejects tampered, malformed, or out-of-range Solo challenge URLs", () => {
    expect(extractSoloChallengeFromUrl("?solo=BAD!&c=IL&r=5&m=classic&target=300")).toBeNull();
    expect(extractSoloChallengeFromUrl("?solo=K7M4P2&c=DE&r=5&m=classic&target=300")).toBeNull();
    expect(extractSoloChallengeFromUrl("?solo=K7M4P2&c=IL&r=4&m=classic&target=300")).toBeNull();
    expect(extractSoloChallengeFromUrl("?solo=K7M4P2&c=IL&r=5&m=custom&target=300")).toBeNull();
    expect(extractSoloChallengeFromUrl("?solo=K7M4P2&c=IL&r=5&m=classic&target=-10")).toBeNull();
    expect(
      extractSoloChallengeFromUrl("?solo=K7M4P2&c=IL&r=5&m=classic&target=9999999"),
    ).toBeNull();
    expect(extractSoloChallengeFromUrl("?solo=K7M4P2&c=IL&r=5&m=classic")).toBeNull();
  });

  it("respects ?room= > ?daily= > ?preset= > ?solo= > ?mode= precedence", () => {
    const withRoom = parseInitialUrlDeepLinks(
      "?room=ABCD&solo=K7M4P2&c=IL&r=5&m=classic&target=300",
    );
    expect(withRoom.urlRoomCode).toBe("ABCD");
    expect(withRoom.hasSoloQuery).toBe(false);

    const withDaily = parseInitialUrlDeepLinks(
      "?daily=2026-04-01&c=IL&target=200&solo=K7M4P2&r=5&m=classic",
    );
    expect(withDaily.initialDailyChallenge).not.toBeNull();
    expect(withDaily.hasSoloQuery).toBe(false);

    const withSoloAndMode = parseInitialUrlDeepLinks(
      "?solo=K7M4P2&c=US&r=3&m=spicy&target=210&mode=solo",
    );
    expect(withSoloAndMode.hasSoloQuery).toBe(true);
    expect(withSoloAndMode.urlLaunchMode).toBeNull();

    const invalidSolo = parseInitialUrlDeepLinks("?solo=bad!&c=IL&r=99&m=custom&target=-5");
    expect(invalidSolo.hasSoloQuery).toBe(true);
    expect(extractSoloChallengeFromUrl("?solo=bad!&c=IL&r=99&m=custom&target=-5")).toBeNull();
  });
});

describe("Solo challenge Home banner, App wiring, and Podium UI", () => {
  beforeAll(() => {
    registerEnCatalog(deferredEnCatalog);
  });

  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    window.history.replaceState({}, "", "/");
    setLocale("he");
  });

  afterEach(() => {
    document.body.innerHTML = "";
    window.history.replaceState({}, "", "/");
    setLocale("he");
  });

  it("renders Solo challenge banner in Hebrew and English and invokes callbacks", () => {
    const onAccept = vi.fn();
    const onDismiss = vi.fn();
    const challenge = {
      seed: "K7M4P2",
      country: "US" as const,
      roundsCount: 5 as const,
      constraintMode: "classic" as const,
      targetScore: 342,
      challengerName: "Maya",
    };

    setLocale("en");
    const bannerEn = createSoloChallengeBanner({ challenge, onAccept, onDismiss });
    expect(bannerEn.querySelector("#home-solo-challenge-heading")?.textContent).toContain("Maya");
    expect(bannerEn.querySelector("#home-solo-challenge-target")?.textContent).toContain("342");
    expect(bannerEn.querySelector("#home-solo-challenge-seed")?.textContent).toBe("#K7M4P2");

    bannerEn.querySelector<HTMLButtonElement>("#btn-accept-solo-challenge")?.click();
    expect(onAccept).toHaveBeenCalledWith(challenge);

    bannerEn.querySelector<HTMLButtonElement>("#btn-dismiss-solo-challenge")?.click();
    expect(onDismiss).toHaveBeenCalledWith(bannerEn);

    setLocale("he");
    const bannerHe = createSoloChallengeBanner({
      challenge: { ...challenge, challengerName: undefined },
      onAccept,
      onDismiss,
    });
    expect(bannerHe.querySelector("#home-solo-challenge-heading")?.textContent).toContain(
      "הוזמנת לאתגר סולו",
    );
  });

  it("mounts Home with valid ?solo= deep link and starts seeded Solo match on accept", () => {
    window.history.replaceState(
      {},
      "",
      "/?solo=K7M4P2&c=US&r=3&m=classic&target=280&by=Maya&lang=en",
    );
    setLocale("en");
    const root = document.createElement("div");
    document.body.appendChild(root);

    const dispose = mountNamesisApp(root, { locale: "en" });
    try {
      const banner = root.querySelector("#home-solo-challenge-banner");
      expect(banner).not.toBeNull();
      expect(banner?.textContent).toContain("Maya");
      expect(banner?.textContent).toContain("280");
      expect(banner?.textContent).toContain("#K7M4P2");

      // Country selector automatically switches to US for the US challenge
      const usBtn = root.querySelector<HTMLButtonElement>("#btn-home-country-US");
      expect(usBtn?.getAttribute("aria-pressed")).toBe("true");

      // Accepting launches directly into Round 1 countdown/input with deterministic Round 1 constraint
      root.querySelector<HTMLButtonElement>("#btn-accept-solo-challenge")?.click();
      expect(window.location.search).not.toContain("solo=");
      expect(dispose.hasActiveRoomSession()).toBe(true);
    } finally {
      dispose();
    }
  });

  it("shows a polite toast and falls back to normal Home on invalid ?solo= link", () => {
    window.history.replaceState({}, "", "/?solo=!!!&c=ZZ&r=99&target=-1");
    setLocale("he");
    const root = document.createElement("div");
    document.body.appendChild(root);

    const dispose = mountNamesisApp(root, { locale: "he" });
    try {
      expect(root.querySelector("#home-solo-challenge-banner")).toBeNull();
      expect(window.location.search).not.toContain("solo=");
      const toastRegion = root.querySelector("#toast-region");
      expect(toastRegion?.textContent).toContain("קישור אתגר הסולו אינו תקין");
    } finally {
      dispose();
    }
  });

  it("renders Solo Podium seed badge, challenge share card, and head-to-head comparison outcomes", () => {
    setLocale("en");
    const room = createRoomState("SOLO", {
      country: "US",
      roundsCount: 5,
      constraintMode: "classic",
      hostPlays: true,
    });
    room.phase = "podium";
    room.players["p1"] = {
      id: "p1",
      nickname: "Dana",
      score: 360,
      isBot: false,
      isHost: true,
      connected: true,
      joinedMidRound: false,
      streak: 2,
      validRounds: 5,
      firstPlaceCount: 3,
      bestRarityCount: 14,
    };

    const winView = createPodiumScreen(
      room,
      "host",
      "p1",
      "https://namesis.app/",
      {
        onPlayAgain: vi.fn(),
        onReturnHome: vi.fn(),
        onNotify: vi.fn(),
        onPlayCue: vi.fn(),
      },
      {
        soloMode: true,
        locale: "en",
        suppressCelebration: true,
        soloChallenge: {
          seed: "K7M4P2",
          roundsCount: 5,
          constraintMode: "classic",
          challenger: {
            seed: "K7M4P2",
            country: "US",
            roundsCount: 5,
            constraintMode: "classic",
            targetScore: 342,
            challengerName: "Maya",
          },
        },
      },
    );

    expect(winView.element.querySelector("#podium-solo-seed-badge")?.textContent).toContain(
      "#K7M4P2",
    );
    const comparison = winView.element.querySelector<HTMLElement>(
      "#podium-solo-challenge-comparison",
    );
    expect(comparison).not.toBeNull();
    expect(comparison?.dataset.challengeOutcome).toBe("win");
    expect(comparison?.textContent).toContain("Maya");

    const shareCard = winView.element.querySelector<HTMLElement>("#podium-solo-challenge-card");
    expect(shareCard).not.toBeNull();
    expect(shareCard?.dataset.soloSeed).toBe("K7M4P2");
    expect(shareCard?.dataset.soloTargetScore).toBe("360");
    expect(shareCard?.querySelector("#btn-share-summary")).not.toBeNull();
    expect(shareCard?.querySelector("#btn-share-scorecard-image")).not.toBeNull();

    // Tie outcome
    const tieView = createPodiumScreen(
      room,
      "host",
      "p1",
      "https://namesis.app/",
      {
        onPlayAgain: vi.fn(),
        onReturnHome: vi.fn(),
        onNotify: vi.fn(),
        onPlayCue: vi.fn(),
      },
      {
        soloMode: true,
        locale: "en",
        suppressCelebration: true,
        soloChallenge: {
          seed: "K7M4P2",
          roundsCount: 5,
          constraintMode: "classic",
          challenger: {
            seed: "K7M4P2",
            country: "US",
            roundsCount: 5,
            constraintMode: "classic",
            targetScore: 360,
            challengerName: "Maya",
          },
        },
      },
    );
    expect(
      tieView.element.querySelector<HTMLElement>("#podium-solo-challenge-comparison")?.dataset
        .challengeOutcome,
    ).toBe("tie");

    // Loss outcome
    const lossView = createPodiumScreen(
      room,
      "host",
      "p1",
      "https://namesis.app/",
      {
        onPlayAgain: vi.fn(),
        onReturnHome: vi.fn(),
        onNotify: vi.fn(),
        onPlayCue: vi.fn(),
      },
      {
        soloMode: true,
        locale: "en",
        suppressCelebration: true,
        soloChallenge: {
          seed: "K7M4P2",
          roundsCount: 5,
          constraintMode: "classic",
          challenger: {
            seed: "K7M4P2",
            country: "US",
            roundsCount: 5,
            constraintMode: "classic",
            targetScore: 410,
            challengerName: "Maya",
          },
        },
      },
    );
    expect(
      lossView.element.querySelector<HTMLElement>("#podium-solo-challenge-comparison")?.dataset
        .challengeOutcome,
    ).toBe("loss");

    winView.dispose?.();
    tieView.dispose?.();
    lossView.dispose?.();
  });
});

describe("Solo challenge rule encoding, isolated settings, banner badges & checkpoint guard", () => {
  beforeAll(() => {
    registerEnCatalog(deferredEnCatalog);
  });

  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    window.history.replaceState({}, "", "/");
    setLocale("he");
  });

  afterEach(() => {
    document.body.innerHTML = "";
    window.history.replaceState({}, "", "/");
    setLocale("he");
  });

  function createSavedSoloCheckpointFixture(options?: {
    country?: "IL" | "US";
    seed?: string;
    roundsCount?: 3 | 5 | 7;
    constraintMode?: "classic" | "spicy" | "none";
    round?: number;
    score?: number;
    includeChallenger?: boolean;
  }): SavedSoloDailyCheckpoint {
    const country = options?.country ?? "US";
    const seed = options?.seed ?? "Q9X3W8";
    const roundsCount = options?.roundsCount ?? 5;
    const constraintMode = options?.constraintMode ?? "classic";
    const room = createRoomState("SL234", {
      country,
      roundsCount,
      roundDurationSec: 45,
      constraintMode,
      finalRoundMultiplier: false,
      hostPlays: true,
    });
    room.phase = "results";
    room.round = options?.round ?? 3;
    room.players["host-SL234"] = {
      id: "host-SL234",
      nickname: "Alex",
      score: options?.score ?? 240,
      isBot: false,
      isHost: true,
      connected: true,
      joinedMidRound: false,
      streak: 1,
      validRounds: 2,
      firstPlaceCount: 1,
      bestRarityCount: 18,
    };
    return {
      version: 1,
      kind: "solo",
      country,
      hostNickname: "Alex",
      localPlayerId: "host-SL234",
      room,
      roundRemainingMs: 0,
      completedRoundOutcomes: [],
      soloChallenge: {
        seed,
        country,
        roundsCount,
        constraintMode,
        constraints: Array.from({ length: roundsCount }, () => "none"),
        ...(options?.includeChallenger
          ? {
              challenger: {
                seed,
                country,
                roundsCount,
                constraintMode,
                targetScore: 310,
                challengerName: "Maya",
              },
            }
          : {}),
      },
      savedAt: Date.now(),
    };
  }

  it("encodes, decodes, and strictly validates roundDurationSec (t) and finalRoundMultiplier (x)", () => {
    for (const duration of [0, 20, 30, 45] as const) {
      for (const multiplier of [true, false] as const) {
        const built = buildSoloChallengeUrl("https://namesis.app/", {
          seed: "K7M4P2",
          country: "US",
          roundsCount: 5,
          constraintMode: "spicy",
          targetScore: 425,
          roundDurationSec: duration,
          finalRoundMultiplier: multiplier,
          challengerName: "Maya",
          locale: "en",
        });
        expect(built).toBe(
          `https://namesis.app/?solo=K7M4P2&c=US&r=5&m=spicy&target=425&t=${duration}&x=${multiplier ? "1" : "0"}&by=Maya`,
        );
        expect(extractSoloChallengeFromUrl(built ?? "")).toEqual({
          seed: "K7M4P2",
          country: "US",
          roundsCount: 5,
          constraintMode: "spicy",
          targetScore: 425,
          roundDurationSec: duration,
          finalRoundMultiplier: multiplier,
          challengerName: "Maya",
        });
      }
    }

    // Legacy link without t or x still parses cleanly
    expect(extractSoloChallengeFromUrl("?solo=K7M4P2&c=IL&r=5&m=classic&target=300")).toEqual({
      seed: "K7M4P2",
      country: "IL",
      roundsCount: 5,
      constraintMode: "classic",
      targetScore: 300,
    });

    // Rejects invalid t and x values strictly
    expect(
      extractSoloChallengeFromUrl("?solo=K7M4P2&c=IL&r=5&m=classic&target=300&t=15"),
    ).toBeNull();
    expect(
      extractSoloChallengeFromUrl("?solo=K7M4P2&c=IL&r=5&m=classic&target=300&t=60"),
    ).toBeNull();
    expect(extractSoloChallengeFromUrl("?solo=K7M4P2&c=IL&r=5&m=classic&target=300&t=")).toBeNull();
    expect(
      extractSoloChallengeFromUrl("?solo=K7M4P2&c=IL&r=5&m=classic&target=300&t=30s"),
    ).toBeNull();
    expect(
      extractSoloChallengeFromUrl("?solo=K7M4P2&c=IL&r=5&m=classic&target=300&x=2"),
    ).toBeNull();
    expect(
      extractSoloChallengeFromUrl("?solo=K7M4P2&c=IL&r=5&m=classic&target=300&x=true"),
    ).toBeNull();
    expect(extractSoloChallengeFromUrl("?solo=K7M4P2&c=IL&r=5&m=classic&target=300&x=")).toBeNull();

    // Rejects invalid values in buildSoloChallengeUrl as well
    expect(
      buildSoloChallengeUrl("https://namesis.app/", {
        seed: "K7M4P2",
        country: "IL",
        roundsCount: 5,
        constraintMode: "classic",
        targetScore: 300,
        roundDurationSec: 15 as unknown as 30,
      }),
    ).toBeNull();
    expect(
      buildSoloChallengeUrl("https://namesis.app/", {
        seed: "K7M4P2",
        country: "IL",
        roundsCount: 5,
        constraintMode: "classic",
        targetScore: 300,
        finalRoundMultiplier: "yes" as unknown as boolean,
      }),
    ).toBeNull();
  });

  it("passes and preserves roundDurationSec and finalRoundMultiplier in createPodiumShare and normalizeShareUrl", () => {
    setLocale("en");
    const room = createRoomState("SOLO", {
      country: "US",
      roundsCount: 5,
      roundDurationSec: 0,
      constraintMode: "spicy",
      finalRoundMultiplier: false,
      hostPlays: true,
    });
    room.phase = "podium";
    room.players["p1"] = {
      id: "p1",
      nickname: "Dana",
      score: 410,
      isBot: false,
      isHost: true,
      connected: true,
      joinedMidRound: false,
      streak: 1,
      validRounds: 5,
      firstPlaceCount: 2,
      bestRarityCount: 12,
    };

    const podiumShare = createPodiumShare({
      room,
      country: "US",
      calibration: getCountryCalibration("US"),
      localPlayerId: "p1",
      shareUrl: "https://namesis.app/",
      soloMode: true,
      locale: "en",
      dailyChallenge: null,
      soloChallenge: {
        seed: "K7M4P2",
        roundsCount: 5,
        constraintMode: "spicy",
      },
      onNotify: vi.fn(),
    });

    const payload = podiumShare.getSharePayload();
    expect(payload.url).toBe(
      "https://namesis.app/?solo=K7M4P2&c=US&r=5&m=spicy&target=410&t=0&x=0&by=Dana",
    );
    expect(payload.text).toContain(payload.url);

    // normalizeShareUrl preserves t and x and strips untrusted query params
    const normalized = normalizeShareUrl(
      "https://namesis.app/?solo=K7M4P2&c=US&r=5&m=spicy&target=410&t=20&x=0&by=Dana&evil=1",
      {
        preserveSoloChallengeParams: true,
        country: "US",
        locale: "en",
      },
    );
    expect(normalized).toBe(
      "https://namesis.app/?solo=K7M4P2&c=US&r=5&m=spicy&target=410&t=20&x=0&by=Dana",
    );
    podiumShare.dispose();
  });

  it("displays timer and final-round multiplier rule badges in createSoloChallengeBanner (EN & HE)", async () => {
    await setLocale("en");
    const customBannerEn = createSoloChallengeBanner({
      challenge: {
        seed: "K7M4P2",
        country: "US",
        roundsCount: 5,
        constraintMode: "spicy",
        targetScore: 425,
        roundDurationSec: 0,
        finalRoundMultiplier: false,
        challengerName: "Maya",
      },
      onAccept: vi.fn(),
      onDismiss: vi.fn(),
    });
    expect(customBannerEn.dataset.soloRoundDurationSec).toBe("0");
    expect(customBannerEn.dataset.soloFinalRoundMultiplier).toBe("false");
    expect(customBannerEn.querySelector("#home-solo-challenge-timer-badge")?.textContent).toContain(
      "No timer",
    );
    expect(
      customBannerEn.querySelector("#home-solo-challenge-multiplier-badge")?.textContent,
    ).toContain("Standard final");

    // Legacy challenge defaults to 30s and Final Round 2× with LTR <bdi> isolation
    await setLocale("he");
    const legacyBannerHe = createSoloChallengeBanner({
      challenge: {
        seed: "K7M4P2",
        country: "IL",
        roundsCount: 5,
        constraintMode: "classic",
        targetScore: 300,
      },
      onAccept: vi.fn(),
      onDismiss: vi.fn(),
    });
    expect(legacyBannerHe.dataset.soloRoundDurationSec).toBe("30");
    expect(legacyBannerHe.dataset.soloFinalRoundMultiplier).toBe("true");
    expect(legacyBannerHe.querySelector("#home-solo-challenge-timer-badge")?.textContent).toContain(
      "30 שנ׳ לסיבוב",
    );
    const multBadgeHe = legacyBannerHe.querySelector("#home-solo-challenge-multiplier-badge");
    expect(multBadgeHe?.textContent).toContain("סיבוב אחרון 2×");
    expect(multBadgeHe?.querySelector("bdi")?.getAttribute("dir")).toBe("ltr");
  });

  it("builds isolated Solo Challenge settings without spreading or overwriting savedHostSettings", () => {
    const customSettings = buildSoloChallengeGameSettings(
      {
        seed: "K7M4P2",
        country: "US",
        roundsCount: 3,
        constraintMode: "spicy",
        targetScore: 280,
        roundDurationSec: 20,
        finalRoundMultiplier: false,
      },
      "US",
    );
    expect(customSettings).toEqual({
      country: "US",
      hostPlays: true,
      roundsCount: 3,
      roundDurationSec: 20,
      constraintMode: "spicy",
      botDifficulty: "medium",
      finalRoundMultiplier: false,
      teamMode: false,
    });

    // Legacy link defaults: 30s, finalRoundMultiplier: true, botDifficulty: "medium"
    const legacySettings = buildSoloChallengeGameSettings(
      {
        seed: "K7M4P2",
        country: "IL",
        roundsCount: 5,
        constraintMode: "classic",
        targetScore: 300,
      },
      "IL",
    );
    expect(legacySettings.roundDurationSec).toBe(30);
    expect(legacySettings.finalRoundMultiplier).toBe(true);
    expect(legacySettings.botDifficulty).toBe("medium");

    // End-to-end accept does not overwrite recipient's savedHostSettings in localStorage
    saveHostSettings({
      country: "US",
      roundDurationSec: 45,
      finalRoundMultiplier: false,
      botDifficulty: "hard",
    });
    window.history.replaceState(
      {},
      "",
      "/?solo=K7M4P2&c=US&r=3&m=classic&target=280&t=20&x=1&by=Maya&lang=en",
    );
    setLocale("en");
    const root = document.createElement("div");
    document.body.appendChild(root);
    const dispose = mountNamesisApp(root, { locale: "en" });
    try {
      root.querySelector<HTMLButtonElement>("#btn-accept-solo-challenge")?.click();
      expect(dispose.hasActiveRoomSession()).toBe(true);
      expect(window.location.search).not.toContain("t=");
      expect(window.location.search).not.toContain("x=");
      // Recipient's saved host settings remain untouched
      const afterHostSettings = loadHostSettings("US");
      expect(afterHostSettings?.roundDurationSec).toBe(45);
      expect(afterHostSettings?.finalRoundMultiplier).toBe(false);
      expect(afterHostSettings?.botDifficulty).toBe("hard");
    } finally {
      dispose();
    }
  });

  it("guards a different saved Solo checkpoint with Cancel, Resume, and Replace flows", () => {
    const savedCheckpoint = createSavedSoloCheckpointFixture({
      country: "US",
      seed: "Q9X3W8",
      roundsCount: 5,
      constraintMode: "classic",
      round: 3,
      score: 240,
    });
    localStorage.setItem(getSoloCheckpointStorageKey("US"), JSON.stringify(savedCheckpoint));
    window.history.replaceState(
      {},
      "",
      "/?solo=K7M4P2&c=US&r=5&m=spicy&target=425&t=20&x=0&by=Maya&lang=en",
    );
    setLocale("en");

    // 1. Cancel leaves saved checkpoint intact and stays on Home with banner visible
    const root1 = document.createElement("div");
    document.body.appendChild(root1);
    const dispose1 = mountNamesisApp(root1, { locale: "en" });
    try {
      root1.querySelector<HTMLButtonElement>("#btn-accept-solo-challenge")?.click();
      const modal = root1.querySelector<HTMLElement>("#modal-solo-overwrite-confirm");
      expect(modal).not.toBeNull();
      expect(modal?.getAttribute("role")).toBe("alertdialog");
      expect(modal?.textContent).toContain("3/5");
      expect(modal?.textContent).toContain("240");
      expect(modal?.textContent).toContain("#K7M4P2");
      expect(dispose1.hasActiveRoomSession()).toBe(false);
      expect(loadSoloCheckpoint("US")).not.toBeNull();

      root1.querySelector<HTMLButtonElement>("#btn-solo-overwrite-cancel")?.click();
      expect(root1.querySelector("#modal-solo-overwrite-confirm")).toBeNull();
      expect(dispose1.hasActiveRoomSession()).toBe(false);
      expect(loadSoloCheckpoint("US")?.soloChallenge?.seed).toBe("Q9X3W8");
      expect(root1.querySelector("#home-solo-challenge-banner")).not.toBeNull();

      // 2. Resume restores the saved Solo match at its recorded round and score
      root1.querySelector<HTMLButtonElement>("#btn-accept-solo-challenge")?.click();
      root1.querySelector<HTMLButtonElement>("#btn-solo-overwrite-resume")?.click();
      expect(dispose1.hasActiveRoomSession()).toBe(true);
      expect(loadSoloCheckpoint("US")?.soloChallenge?.seed).toBe("Q9X3W8");
      expect(loadSoloCheckpoint("US")?.room.round).toBe(3);
    } finally {
      dispose1();
    }

    // 3. Replace clears the saved checkpoint and starts Round 1 of the accepted challenge
    localStorage.setItem(getSoloCheckpointStorageKey("US"), JSON.stringify(savedCheckpoint));
    window.history.replaceState(
      {},
      "",
      "/?solo=K7M4P2&c=US&r=5&m=spicy&target=425&t=20&x=0&by=Maya&lang=en",
    );
    const root2 = document.createElement("div");
    document.body.appendChild(root2);
    const dispose2 = mountNamesisApp(root2, { locale: "en" });
    try {
      root2.querySelector<HTMLButtonElement>("#btn-accept-solo-challenge")?.click();
      expect(root2.querySelector("#modal-solo-overwrite-confirm")).not.toBeNull();
      root2.querySelector<HTMLButtonElement>("#btn-solo-overwrite-replace")?.click();
      expect(root2.querySelector("#modal-solo-overwrite-confirm")).toBeNull();
      expect(dispose2.hasActiveRoomSession()).toBe(true);
      const replacedCheckpoint = loadSoloCheckpoint("US");
      expect(replacedCheckpoint?.soloChallenge?.seed).toBe("K7M4P2");
      expect(replacedCheckpoint?.room.round).toBe(1);
      expect(replacedCheckpoint?.room.settings.roundDurationSec).toBe(20);
      expect(replacedCheckpoint?.room.settings.finalRoundMultiplier).toBe(false);
    } finally {
      dispose2();
    }
  });

  it("auto-resumes immediately when the saved Solo checkpoint matches the incoming challenge link", () => {
    const matchingCheckpoint = createSavedSoloCheckpointFixture({
      country: "US",
      seed: "K7M4P2",
      roundsCount: 5,
      constraintMode: "spicy",
      round: 4,
      score: 315,
      includeChallenger: false,
    });
    localStorage.setItem(getSoloCheckpointStorageKey("US"), JSON.stringify(matchingCheckpoint));
    window.history.replaceState(
      {},
      "",
      "/?solo=K7M4P2&c=US&r=5&m=spicy&target=425&t=45&x=0&by=Maya&lang=en",
    );
    setLocale("en");
    const root = document.createElement("div");
    document.body.appendChild(root);
    const dispose = mountNamesisApp(root, { locale: "en" });
    try {
      root.querySelector<HTMLButtonElement>("#btn-accept-solo-challenge")?.click();
      // No overwrite modal shown
      expect(root.querySelector("#modal-solo-overwrite-confirm")).toBeNull();
      expect(dispose.hasActiveRoomSession()).toBe(true);
      const resumed = loadSoloCheckpoint("US");
      expect(resumed?.soloChallenge?.seed).toBe("K7M4P2");
      expect(resumed?.room.round).toBe(4);
      expect(resumed?.room.players["host-SL234"]?.score).toBe(315);
      // Challenger metadata attached when missing
      expect(resumed?.soloChallenge?.challenger?.targetScore).toBe(425);
      expect(resumed?.soloChallenge?.challenger?.challengerName).toBe("Maya");
    } finally {
      dispose();
    }
  });
});
