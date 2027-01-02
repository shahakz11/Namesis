import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoomState } from "@/engine/room";
import { computeTeamPodium } from "@/engine/scoring";
import {
  isDeferredEnglishCatalogLoaded,
  isEnglishCatalogLoaded,
  resetI18nForTests,
  setLocale,
} from "@/i18n";
import { createScorecardShareButton } from "@/ui/components/scorecardShareButton";
import { openDailySummaryModal } from "@/ui/modals";
import { createPodiumScreen } from "@/ui/screens/podium";
import { fitCanvasText } from "@/ui/share/scorecardCanvas";
import { drawScorecardToCanvas, shareOrDownloadScorecard } from "@/ui/share/scorecardExport";
import {
  buildDailyScorecardModel,
  buildRoomScorecardModel,
  SCORECARD_HEIGHT,
  SCORECARD_WIDTH,
} from "@/ui/share/scorecardModel";
import { formatShareSummary } from "@/ui/share/shareSummary";

vi.mock("canvas-confetti", () => ({ default: vi.fn() }));

interface MockCanvasRecorder {
  ctx: CanvasRenderingContext2D;
  directions: string[];
  texts: string[];
}

function createMockCanvasContext(): MockCanvasRecorder {
  const directions: string[] = [];
  const texts: string[] = [];
  let currentDir: CanvasDirection = "inherit";

  const gradientStub = {
    addColorStop: vi.fn(),
  };

  const ctx = {
    get direction() {
      return currentDir;
    },
    set direction(val: CanvasDirection) {
      currentDir = val;
      directions.push(val);
    },
    fillStyle: "",
    strokeStyle: "",
    lineWidth: 1,
    lineCap: "butt",
    font: "",
    textAlign: "start",
    textBaseline: "alphabetic",
    save: vi.fn(),
    restore: vi.fn(),
    beginPath: vi.fn(),
    closePath: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    quadraticCurveTo: vi.fn(),
    arc: vi.fn(),
    fill: vi.fn(),
    stroke: vi.fn(),
    fillRect: vi.fn(),
    createLinearGradient: vi.fn(() => gradientStub),
    createRadialGradient: vi.fn(() => gradientStub),
    measureText: vi.fn((text: string) => ({ width: text.length * 14 })),
    fillText: vi.fn((text: string) => {
      texts.push(text);
    }),
  } as unknown as CanvasRenderingContext2D;

  return { ctx, directions, texts };
}

function createSamplePartyRoom() {
  const room = createRoomState("ROOM9", { roundsCount: 5 });
  room.phase = "podium";
  room.round = 5;
  room.players = {
    p1: {
      id: "p1",
      nickname: "מאיה",
      score: 420,
      isBot: false,
      isHost: true,
      connected: true,
      joinedMidRound: false,
      streak: 3,
      validRounds: 5,
      firstPlaceCount: 3,
      bestRarityCount: 42,
    },
    p2: {
      id: "p2",
      nickname: "דניאל",
      score: 350,
      isBot: false,
      isHost: false,
      connected: true,
      joinedMidRound: false,
      streak: 1,
      validRounds: 4,
      firstPlaceCount: 1,
      bestRarityCount: 120,
    },
    p3: {
      id: "p3",
      nickname: "נועה",
      score: 290,
      isBot: false,
      isHost: false,
      connected: true,
      joinedMidRound: false,
      streak: 0,
      validRounds: 4,
      firstPlaceCount: 1,
      bestRarityCount: 240,
    },
  };
  room.rarestOverall = {
    name: "זוהר",
    count: 42,
    nickname: "מאיה",
    playerId: "p1",
    round: 3,
  };
  return room;
}

describe("scorecardImage payload mapping & canvas rendering", () => {
  beforeEach(() => {
    resetI18nForTests();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetI18nForTests();
  });

  it("maps Party match data with podium ranks, rarest name, and clean share URL (no room code or query params)", () => {
    const room = createSamplePartyRoom();
    const model = buildRoomScorecardModel(
      room,
      "https://namesis.netlify.app/?room=ROOM9&secret=123#hash",
      undefined,
      "IL",
      "he",
    );

    expect(model.kind).toBe("party");
    expect(model.dir).toBe("rtl");
    expect(model.podium).toHaveLength(3);
    expect(model.podium[0]?.nickname).toBe("מאיה");
    expect(model.podium[0]?.rank).toBe(1);
    expect(model.rarestHighlight?.name).toBe("\u2068זוהר\u2069");
    expect(model.rarestHighlight?.detail).toContain("42");
    expect(model.displayUrl).toBe("namesis.netlify.app");
    expect(model.displayUrl).not.toContain("ROOM9");
    expect(model.displayUrl).not.toContain("secret");
    expect(model.shareText).not.toContain("ROOM9");
    expect(model.filename).toBe("namesis-scorecard.png");
  });

  it("maps Solo match data with rank, personal best badge, rarest highlight, and clean URL", () => {
    const room = createSamplePartyRoom();
    room.players["p2"]!.isBot = true;
    room.players["p3"]!.isBot = true;

    const model = buildRoomScorecardModel(
      room,
      "https://namesis.netlify.app/?room=ROOM9",
      {
        soloMode: true,
        soloPlayerId: "p1",
        soloRarestName: { name: "זוהר", count: 42 },
        isNewBestScore: true,
        locale: "en",
      },
      "IL",
      "en",
    );

    expect(model.kind).toBe("solo");
    expect(model.dir).toBe("ltr");
    expect(model.soloRankLine).toContain("#1");
    expect(model.isNewBestScore).toBe(true);
    expect(model.personalBestLabel).toBe("New Personal Best!");
    expect(model.rarestHighlight?.name).toBe("\u2068זוהר\u2069");
    expect(model.displayUrl).toBe("namesis.netlify.app");
    expect(model.displayUrl).not.toContain("ROOM9");
    expect(model.filename).toBe("namesis-solo-scorecard.png");
  });

  it("maps Daily Challenge strictly spoiler-free without ever printing literal player answers", () => {
    const room = createSamplePartyRoom();
    const secretAnswer = "זלמן-סודי";
    room.rarestOverall = {
      name: secretAnswer,
      count: 7,
      nickname: "מאיה",
      playerId: "p1",
      round: 1,
    };
    room.roundResults = {
      1: [
        {
          playerId: "p1",
          nickname: "מאיה",
          submittedName: secretAnswer,
          canonicalName: secretAnswer,
          count: 7,
          status: "valid",
          rank: 1,
          basePoints: 100,
          rarityBonus: 20,
          points: 120,
          rarityTier: "legendary",
          rarityPct: 98,
          source: "local_db",
        },
      ],
    };

    const model = buildRoomScorecardModel(
      room,
      "https://namesis.netlify.app/?daily=2026-12-29",
      {
        soloMode: true,
        soloPlayerId: "p1",
        dailyChallenge: {
          puzzleNumber: 42,
          streak: 5,
          rounds: ["legendary", "very_rare", "rare", "familiar", "miss"],
          score: 430,
          rank: 1,
        },
        locale: "he",
      },
      "IL",
      "he",
    );

    expect(model.kind).toBe("daily");
    expect(model.puzzleNumber).toBe(42);
    expect(model.dailyRounds).toEqual(["legendary", "very_rare", "rare", "familiar", "miss"]);
    expect(model.streakLabel).toContain("5");
    expect(model.rarestHighlight).toBeNull();
    expect(model.filename).toBe("namesis-daily-42.png");
    expect(JSON.stringify(model)).not.toContain(secretAnswer);

    const recorder = createMockCanvasContext();
    drawScorecardToCanvas(recorder.ctx, model, SCORECARD_WIDTH, SCORECARD_HEIGHT);
    expect(recorder.texts.join(" ")).not.toContain(secretAnswer);
    expect(recorder.texts).toContain("Namesis");
    expect(recorder.directions).toContain("rtl");
  });

  it("sets ctx.direction appropriately for Hebrew RTL vs English LTR canvas rendering", () => {
    const room = createSamplePartyRoom();

    const heModel = buildRoomScorecardModel(
      room,
      "https://namesis.netlify.app",
      undefined,
      "IL",
      "he",
    );
    const heRecorder = createMockCanvasContext();
    drawScorecardToCanvas(heRecorder.ctx, heModel);
    expect(heRecorder.directions).toContain("rtl");
    expect(heRecorder.texts).toContain("Namesis");
    expect(heRecorder.texts).toContain("פודיום המנצחים!");

    const enModel = buildRoomScorecardModel(
      room,
      "https://namesis.netlify.app",
      undefined,
      "IL",
      "en",
    );
    const enRecorder = createMockCanvasContext();
    drawScorecardToCanvas(enRecorder.ctx, enModel);
    expect(enRecorder.directions).not.toContain("rtl");
    expect(enRecorder.directions).toContain("ltr");
    expect(enRecorder.texts).toContain("Namesis");
    expect(enRecorder.texts).toContain("Winners Podium!");
  });

  it("formats Daily Challenge scorecard rank label with English ordinals while preserving Hebrew", async () => {
    const baseInput = {
      puzzleNumber: 42,
      score: 410,
      streak: 3,
      rank: 2,
      rounds: ["legendary", "very_rare", "rare", "familiar", "miss"] as const,
      shareUrl: "https://namesis.netlify.app",
    };

    const enFallbackModel = buildDailyScorecardModel(baseInput, "US", "en");
    expect(enFallbackModel.dailyRankLabel).toBe("2nd Place vs. bots");

    await setLocale("en");
    const enLoadedModel = buildDailyScorecardModel(baseInput, "US", "en");
    expect(enLoadedModel.dailyRankLabel).toBe("2nd Place vs. bots");

    const heModel = buildDailyScorecardModel(baseInput, "IL", "he");
    expect(heModel.dailyRankLabel).toBe("מקום 2 מול הבוטים");
  });

  it("renders all 18 EN_FALLBACK_STRINGS without raw translation keys when core en is loaded and deferredEn is unloaded", async () => {
    resetI18nForTests({ clearCatalogCache: true, clearExtraHeCatalog: true });
    await setLocale("en", { persist: false, includeDeferred: false });

    expect(isEnglishCatalogLoaded()).toBe(true);
    expect(isDeferredEnglishCatalogLoaded()).toBe(false);

    const partyRoom = createSamplePartyRoom();
    const partyModel = buildRoomScorecardModel(
      partyRoom,
      "https://namesis.netlify.app/?room=ROOM9",
      undefined,
      "IL",
      "en",
    );

    expect(partyModel.badge).toBe("Game Over • 5 rounds");
    expect(partyModel.title).toBe("Winners Podium!");
    expect(partyModel.podium[0]?.scoreLabel).toBe("420 pts");
    expect(partyModel.rarestHighlight?.label).toBe("RAREST NAME");
    expect(partyModel.rarestHighlight?.detail).toContain("Picked by \u2068מאיה\u2069");
    expect(partyModel.ctaText).toBe("Think you know rarer names?");
    expect(partyModel.shareTitle).toBe("Namesis — Game Summary!");

    const soloRoom = createSamplePartyRoom();
    soloRoom.players["p2"]!.isBot = true;
    soloRoom.players["p3"]!.isBot = true;
    const soloModel = buildRoomScorecardModel(
      soloRoom,
      "https://namesis.netlify.app/?room=ROOM9",
      {
        soloMode: true,
        soloPlayerId: "p1",
        soloRarestName: { name: "זוהר", count: 42 },
        isNewBestScore: true,
        locale: "en",
      },
      "IL",
      "en",
    );

    expect(soloModel.badge).toBe("Solo Challenge • 5 rounds");
    expect(soloModel.title).toBe("Solo Challenge!");
    expect(soloModel.soloRankLine).toBe("Finished #1 vs bots");
    expect(soloModel.soloScoreLabel).toBe("420 pts");
    expect(soloModel.personalBestLabel).toBe("New Personal Best!");
    expect(soloModel.rarestHighlight?.label).toBe("RAREST NAME");
    expect(soloModel.ctaText).toBe("Think you can beat my score?");
    expect(soloModel.shareTitle).toBe("Namesis — Solo Challenge!");

    const dailyModel = buildDailyScorecardModel(
      {
        puzzleNumber: 42,
        score: 410,
        streak: 3,
        rank: 2,
        rounds: ["legendary", "very_rare", "rare", "familiar", "miss"],
        shareUrl: "https://namesis.netlify.app",
      },
      "US",
      "en",
    );

    expect(dailyModel.badge).toBe("Daily Challenge #42");
    expect(dailyModel.title).toBe("Daily Challenge Summary");
    expect(dailyModel.dailyScoreLabel).toBe("410 pts");
    expect(dailyModel.dailySpoilerFreeNote).toBe("Spoiler-Free • 5 rounds");
    expect(dailyModel.dailyRankLabel).toBe("2nd Place vs. bots");
    expect(dailyModel.ctaText).toBe("Try to beat today's Daily Challenge:");

    const serialized = JSON.stringify([partyModel, soloModel, dailyModel]);
    expect(serialized).not.toMatch(/\bscorecard\.(?!png\b)\w+/);
    expect(serialized).not.toMatch(/\bpodium\.\w+/);
    expect(serialized).not.toMatch(/\bmodals\.daily\.\w+/);
  });

  it("renders archived Daily Challenge CTA and suppresses streak in English (fallback & loaded) and Hebrew", async () => {
    const archiveInput = {
      puzzleNumber: 19,
      score: 430,
      streak: 5,
      rank: 1,
      rounds: ["legendary", "very_rare", "rare", "familiar", "legendary"] as const,
      shareUrl: "https://namesis.netlify.app/?daily=2026-12-20",
      isArchive: true,
    };

    // 1. English fallback (deferredEn unloaded)
    resetI18nForTests({ clearCatalogCache: true, clearExtraHeCatalog: true });
    await setLocale("en", { persist: false, includeDeferred: false });
    expect(isDeferredEnglishCatalogLoaded()).toBe(false);

    const enFallback = buildDailyScorecardModel(archiveInput, "US", "en");
    expect(enFallback.ctaText).toBe("Try to beat this archived Daily Challenge:");
    expect(enFallback.streakLabel).toBeUndefined();
    expect(enFallback.shareText).toContain("Try to beat this archived Daily Challenge:");
    expect(enFallback.shareText).not.toContain("streak");

    // 2. English with deferred catalog loaded
    await setLocale("en", { persist: false, includeDeferred: true });
    expect(isDeferredEnglishCatalogLoaded()).toBe(true);

    const enLoaded = buildDailyScorecardModel(archiveInput, "US", "en");
    expect(enLoaded.ctaText).toBe("Try to beat this archived Daily Challenge:");
    expect(enLoaded.streakLabel).toBeUndefined();
    expect(enLoaded.shareText).toContain("Try to beat this archived Daily Challenge:");
    expect(enLoaded.shareText).not.toContain("streak");

    const enRecorder = createMockCanvasContext();
    drawScorecardToCanvas(enRecorder.ctx, enLoaded, SCORECARD_WIDTH, SCORECARD_HEIGHT);
    expect(enRecorder.texts).toContain("Try to beat this archived Daily Challenge:");
    expect(enRecorder.texts.join(" ")).not.toContain("streak");

    // 3. Hebrew RTL
    await setLocale("he", { persist: false, includeDeferred: true });
    const heArchive = buildDailyScorecardModel(archiveInput, "IL", "he");
    expect(heArchive.dir).toBe("rtl");
    expect(heArchive.ctaText).toBe("נסו לנצח את אתגר הארכיון הזה:");
    expect(heArchive.streakLabel).toBeUndefined();
    expect(heArchive.shareText).toContain("נסו לנצח את אתגר הארכיון הזה:");
    expect(heArchive.shareText).not.toContain("רצף");

    const heRecorder = createMockCanvasContext();
    drawScorecardToCanvas(heRecorder.ctx, heArchive, SCORECARD_WIDTH, SCORECARD_HEIGHT);
    expect(heRecorder.texts).toContain("נסו לנצח את אתגר הארכיון הזה:");
    expect(heRecorder.texts.join(" ")).not.toContain("רצף");

    // 4. buildRoomScorecardModel forwards isArchive while leaving today's Daily unchanged
    const room = createSamplePartyRoom();
    const roomArchive = buildRoomScorecardModel(
      room,
      "https://namesis.netlify.app/?daily=2026-12-20",
      {
        soloMode: true,
        soloPlayerId: "p1",
        dailyChallenge: {
          puzzleNumber: 19,
          streak: 5,
          rounds: ["legendary", "very_rare", "rare", "familiar", "legendary"],
          score: 430,
          rank: 1,
          isArchive: true,
        },
        locale: "en",
      },
      "US",
      "en",
    );
    expect(roomArchive.ctaText).toBe("Try to beat this archived Daily Challenge:");
    expect(roomArchive.streakLabel).toBeUndefined();
    expect(roomArchive.shareText).toContain("Try to beat this archived Daily Challenge:");

    const roomToday = buildRoomScorecardModel(
      room,
      "https://namesis.netlify.app/?daily=2026-12-29",
      {
        soloMode: true,
        soloPlayerId: "p1",
        dailyChallenge: {
          puzzleNumber: 42,
          streak: 5,
          rounds: ["legendary", "very_rare", "rare", "familiar", "legendary"],
          score: 430,
          rank: 1,
          isArchive: false,
        },
        locale: "en",
      },
      "US",
      "en",
    );
    expect(roomToday.ctaText).toBe("Try to beat today's Daily Challenge:");
    expect(roomToday.streakLabel).toContain("5");
  });
});

describe("shareOrDownloadScorecard Web Share and download fallback", () => {
  it("invokes navigator.share with PNG File when navigator.canShare accepts files", async () => {
    const model = buildDailyScorecardModel(
      {
        puzzleNumber: 15,
        score: 380,
        streak: 3,
        rounds: ["legendary", "rare", "rare", "familiar", "mainstream"],
        shareUrl: "https://namesis.netlify.app",
      },
      "IL",
      "en",
    );

    const mockBlob = new Blob(["fake-png"], { type: "image/png" });
    const canShare = vi.fn(() => true);
    const share = vi.fn(async () => undefined);
    const downloadBlob = vi.fn(() => true);

    const outcome = await shareOrDownloadScorecard(model, {
      renderBlob: async () => mockBlob,
      downloadBlob,
      nav: { canShare, share },
    });

    expect(outcome).toBe("shared");
    expect(canShare).toHaveBeenCalledTimes(1);
    expect(share).toHaveBeenCalledTimes(1);
    const shareArg = (share.mock.calls as unknown as [ShareData][])[0]?.[0];
    expect(shareArg?.title).toBe("Namesis #15");
    expect(shareArg?.files).toHaveLength(1);
    expect(shareArg?.files?.[0]?.type).toBe("image/png");
    expect(shareArg?.files?.[0]?.name).toBe("namesis-daily-15.png");
    expect(downloadBlob).not.toHaveBeenCalled();
  });

  it("returns aborted silently on AbortError without triggering download fallback", async () => {
    const model = buildDailyScorecardModel(
      {
        puzzleNumber: 15,
        score: 380,
        streak: 3,
        rounds: ["legendary", "rare", "rare", "familiar", "mainstream"],
        shareUrl: "https://namesis.netlify.app",
      },
      "IL",
      "he",
    );

    const abortErr = Object.assign(new Error("User cancelled"), { name: "AbortError" });
    const downloadBlob = vi.fn(() => true);

    const outcome = await shareOrDownloadScorecard(model, {
      renderBlob: async () => new Blob(["fake-png"], { type: "image/png" }),
      downloadBlob,
      nav: {
        canShare: () => true,
        share: async () => {
          throw abortErr;
        },
      },
    });

    expect(outcome).toBe("aborted");
    expect(downloadBlob).not.toHaveBeenCalled();
  });

  it("falls back to direct PNG download when navigator.canShare is absent or returns false", async () => {
    const model = buildDailyScorecardModel(
      {
        puzzleNumber: 21,
        score: 410,
        streak: 2,
        rounds: ["legendary", "very_rare", "rare", "rare", "familiar"],
        shareUrl: "https://namesis.netlify.app",
      },
      "IL",
      "en",
    );

    const downloadBlob = vi.fn(() => true);
    const share = vi.fn(async () => undefined);

    const outcomeWhenFalse = await shareOrDownloadScorecard(model, {
      renderBlob: async () => new Blob(["png-bytes"], { type: "image/png" }),
      downloadBlob,
      nav: { canShare: () => false, share },
    });

    expect(outcomeWhenFalse).toBe("downloaded");
    expect(share).not.toHaveBeenCalled();
    expect(downloadBlob).toHaveBeenCalledWith(expect.any(Blob), "namesis-daily-21.png");

    const outcomeWhenAbsent = await shareOrDownloadScorecard(model, {
      renderBlob: async () => new Blob(["png-bytes"], { type: "image/png" }),
      downloadBlob,
      nav: null,
    });
    expect(outcomeWhenAbsent).toBe("downloaded");
  });
});

describe("Podium & Daily Summary modal scorecard share UI", () => {
  let root: HTMLElement;

  beforeEach(() => {
    root = document.createElement("div");
    document.body.appendChild(root);
    resetI18nForTests();
  });

  afterEach(() => {
    root.remove();
    vi.restoreAllMocks();
    resetI18nForTests();
  });

  it("renders Share Scorecard Image button alongside preserved text share buttons on Podium (Party & Daily)", async () => {
    const room = createSamplePartyRoom();
    const view = createPodiumScreen(
      room,
      "host",
      "p1",
      "https://namesis.netlify.app",
      {
        onPlayAgain: vi.fn(),
        onReturnHome: vi.fn(),
        onNotify: vi.fn(),
        onPlayCue: vi.fn(),
      },
      {
        soloMode: true,
        dailyChallenge: {
          dateKey: "2026-12-29",
          puzzleNumber: 42,
          score: 420,
          streak: 4,
          bestStreak: 6,
          rounds: ["legendary", "very_rare", "rare", "familiar", "legendary"],
        },
      },
    );
    root.appendChild(view.element);

    expect(root.querySelector("#btn-daily-podium-share-image")).not.toBeNull();
    expect(root.querySelector("#btn-daily-podium-share")).not.toBeNull();
    expect(root.querySelector("#btn-share-scorecard-image")).toBeNull();
    expect(root.querySelector("#btn-share-summary")).toBeNull();

    view.dispose?.();
    root.replaceChildren();

    const partyView = createPodiumScreen(room, "host", "p1", "https://namesis.netlify.app", {
      onPlayAgain: vi.fn(),
      onReturnHome: vi.fn(),
      onNotify: vi.fn(),
      onPlayCue: vi.fn(),
    });
    root.appendChild(partyView.element);

    expect(root.querySelector("#btn-share-scorecard-image")).not.toBeNull();
    expect(root.querySelector("#btn-share-summary")).not.toBeNull();

    partyView.dispose?.();
  });

  it("renders Share Daily Image button next to text share button in Daily Summary modal", async () => {
    await setLocale("en");
    const handle = openDailySummaryModal(root, {
      result: {
        dateKey: "2026-12-29",
        puzzleNumber: 42,
        score: 430,
        rank: 1,
        rounds: ["legendary", "very_rare", "rare", "familiar", "legendary"],
        completedAt: Date.now(),
      },
      currentStreak: 5,
      bestStreak: 7,
      shareUrl: "https://namesis.netlify.app",
      country: "IL",
      locale: "en",
      onNotify: vi.fn(),
    });

    expect(handle.element.querySelector("#btn-daily-modal-share-image")).not.toBeNull();
    expect(handle.element.querySelector("#btn-daily-modal-share")).not.toBeNull();

    handle.close();
  });

  it("forwards isArchive from both Podium and Daily Summary modal image share callers", async () => {
    await setLocale("en", { persist: false, includeDeferred: true });

    const recorder = createMockCanvasContext();
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(recorder.ctx);
    vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((cb) => {
      cb(new Blob(["fake-png"], { type: "image/png" }));
    });

    const shareSpy = vi.fn(async () => undefined);
    const canShareSpy = vi.fn(() => true);
    Object.defineProperty(navigator, "canShare", {
      value: canShareSpy,
      configurable: true,
    });
    Object.defineProperty(navigator, "share", {
      value: shareSpy,
      configurable: true,
    });

    const room = createSamplePartyRoom();
    const podiumView = createPodiumScreen(
      room,
      "host",
      "p1",
      "https://namesis.netlify.app",
      {
        onPlayAgain: vi.fn(),
        onReturnHome: vi.fn(),
        onNotify: vi.fn(),
        onPlayCue: vi.fn(),
      },
      {
        soloMode: true,
        locale: "en",
        dailyChallenge: {
          dateKey: "2026-12-20",
          puzzleNumber: 19,
          score: 420,
          streak: 4,
          bestStreak: 6,
          rounds: ["legendary", "very_rare", "rare", "familiar", "legendary"],
          isArchive: true,
        },
      },
    );
    root.appendChild(podiumView.element);

    root.querySelector<HTMLButtonElement>("#btn-daily-podium-share-image")!.click();
    await vi.waitFor(() => {
      expect(shareSpy).toHaveBeenCalledTimes(1);
    });
    const podiumShareArg = (shareSpy.mock.calls as unknown as [ShareData][])[0]?.[0];
    expect(podiumShareArg?.text).toContain("Try to beat this archived Daily Challenge:");
    expect(podiumShareArg?.text).not.toContain("streak");

    podiumView.dispose?.();
    root.replaceChildren();
    shareSpy.mockClear();

    const modalHandle = openDailySummaryModal(root, {
      result: {
        dateKey: "2026-12-20",
        puzzleNumber: 19,
        score: 430,
        rank: 1,
        rounds: ["legendary", "very_rare", "rare", "familiar", "legendary"],
        completedAt: Date.now(),
      },
      currentStreak: 5,
      bestStreak: 7,
      shareUrl: "https://namesis.netlify.app/?daily=2026-12-20",
      country: "US",
      locale: "en",
      isArchive: true,
      onNotify: vi.fn(),
    });

    modalHandle.element.querySelector<HTMLButtonElement>("#btn-daily-modal-share-image")!.click();
    await vi.waitFor(() => {
      expect(shareSpy).toHaveBeenCalledTimes(1);
    });
    const modalShareArg = (shareSpy.mock.calls as unknown as [ShareData][])[0]?.[0];
    expect(modalShareArg?.text).toContain("Try to beat this archived Daily Challenge:");
    expect(modalShareArg?.text).not.toContain("streak");

    modalHandle.close();
  });

  it("prevents double-clicks while generating and restores button state after completion", async () => {
    let resolveWork!: () => void;
    const workSpy = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveWork = resolve;
        }),
    );

    const { wrapper, button } = createScorecardShareButton({
      id: "btn-test-scorecard",
      label: "Share Scorecard Image",
      onClick: workSpy,
    });
    root.appendChild(wrapper);

    button.click();
    button.click(); // Second click must be ignored while busy

    expect(workSpy).toHaveBeenCalledTimes(1);
    expect(button.disabled).toBe(true);
    expect(button.getAttribute("aria-busy")).toBe("true");

    resolveWork();
    await vi.waitFor(() => {
      expect(button.disabled).toBe(false);
    });
    expect(button.getAttribute("aria-busy")).toBeNull();
    expect(button.textContent).toContain("Share Scorecard Image");
  });
});

function createSampleTeamRoom(options?: { squadCount?: 2 | 3; tiedFirst?: boolean }) {
  const squadCount = options?.squadCount ?? 3;
  const tiedFirst = options?.tiedFirst ?? false;
  const room = createRoomState("TEAM9", { roundsCount: 5, teamMode: true, country: "IL" });
  room.phase = "podium";
  room.round = 5;
  room.teams = {
    t1: { id: "t1", name: "Crimson Foxes", color: "crimson" },
    t2: { id: "t2", name: "Cobalt Storm", color: "cobalt" },
    ...(squadCount === 3 ? { t3: { id: "t3", name: "Emerald Owls", color: "emerald" } } : {}),
  };
  room.players = {
    p1: {
      id: "p1",
      nickname: "Maya",
      score: 480,
      isBot: false,
      isHost: true,
      connected: true,
      joinedMidRound: false,
      streak: 4,
      validRounds: 5,
      firstPlaceCount: 3,
      bestRarityCount: 19,
      teamId: "t1",
    },
    p2: {
      id: "p2",
      nickname: "Liam",
      score: 360,
      isBot: false,
      isHost: false,
      connected: true,
      joinedMidRound: false,
      streak: 2,
      validRounds: 5,
      firstPlaceCount: 1,
      bestRarityCount: 85,
      teamId: "t1",
    },
    p3: {
      id: "p3",
      nickname: "Daniel",
      score: tiedFirst ? 480 : 410,
      isBot: false,
      isHost: false,
      connected: true,
      joinedMidRound: false,
      streak: 2,
      validRounds: 5,
      firstPlaceCount: tiedFirst ? 3 : 1,
      bestRarityCount: tiedFirst ? 19 : 54,
      teamId: "t2",
    },
    p4: {
      id: "p4",
      nickname: "Noa",
      score: tiedFirst ? 360 : 330,
      isBot: false,
      isHost: false,
      connected: true,
      joinedMidRound: false,
      streak: 1,
      validRounds: 4,
      firstPlaceCount: tiedFirst ? 1 : 0,
      bestRarityCount: tiedFirst ? 85 : 140,
      teamId: "t2",
    },
    ...(squadCount === 3
      ? {
          p5: {
            id: "p5",
            nickname: "Omer",
            score: 310,
            isBot: false,
            isHost: false,
            connected: true,
            joinedMidRound: false,
            streak: 1,
            validRounds: 4,
            firstPlaceCount: 0,
            bestRarityCount: 210,
            teamId: "t3",
          },
        }
      : {}),
  };
  room.rarestOverall = {
    name: "זוהר",
    count: 19,
    nickname: "Maya",
    playerId: "p1",
    round: 3,
  };
  return room;
}

describe("Team Mode share summaries and scorecards", () => {
  beforeEach(() => {
    resetI18nForTests();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetI18nForTests();
  });

  it("formats Team Mode share summaries in English and Hebrew with ranked squads, average points, MVP, rarest name, and sanitized URL", () => {
    const room = createSampleTeamRoom();
    const expectedPodium = computeTeamPodium(room.teams!, Object.values(room.players), {
      roundResults: room.roundResults,
      calibration: "IL",
    });

    const enSummary = formatShareSummary(
      room,
      "https://namesis.netlify.app/?room=TEAM9&token=secret#frag",
      { locale: "en" },
      "IL",
      "en",
    );
    expect(enSummary).toContain("🏆 Namesis — Team Mode Summary!");
    expect(enSummary).toContain(
      `🥇 #1: \u2068${expectedPodium[0]!.team.name}\u2069 (${expectedPodium[0]!.averageScore} avg pts)`,
    );
    expect(enSummary).toContain(
      `🥈 #2: \u2068${expectedPodium[1]!.team.name}\u2069 (${expectedPodium[1]!.averageScore} avg pts)`,
    );
    expect(enSummary).toContain(
      `🥉 #3: \u2068${expectedPodium[2]!.team.name}\u2069 (${expectedPodium[2]!.averageScore} avg pts)`,
    );
    expect(enSummary).toContain("⭐ MVP: \u2068Maya\u2069 (480 pts)");
    expect(enSummary).toContain('💎 Rarest name: "\u2068זוהר\u2069"');
    expect(enSummary).toContain("https://namesis.netlify.app/?lang=en");
    expect(enSummary).not.toContain("TEAM9");
    expect(enSummary).not.toContain("secret");

    const heSummary = formatShareSummary(
      room,
      "https://namesis.netlify.app/?room=TEAM9&token=secret",
      { locale: "he" },
      "IL",
      "he",
    );
    expect(heSummary).toContain("🏆 Namesis — סיכום משחק קבוצתי!");
    expect(heSummary).toContain("🥇 מקום 1: \u2068Crimson Foxes\u2069 (420 נק׳ ממוצע)");
    expect(heSummary).toContain("🥈 מקום 2: \u2068Cobalt Storm\u2069 (370 נק׳ ממוצע)");
    expect(heSummary).toContain("🥉 מקום 3: \u2068Emerald Owls\u2069 (310 נק׳ ממוצע)");
    expect(heSummary).toContain("⭐ מצטיין/ת המשחק: \u2068Maya\u2069 (480 נק׳)");
    expect(heSummary).toContain('💎 השם הכי נדיר: "\u2068זוהר\u2069"');
    expect(heSummary).toContain("https://namesis.netlify.app/");
    expect(heSummary).not.toContain("TEAM9");
    expect(heSummary).not.toContain("secret");
  });

  it("builds Team Mode ScorecardModel in English (fallback & loaded) and Hebrew with squad color metadata and MVP callout", async () => {
    const room = createSampleTeamRoom();

    // 1. English with deferred catalog unloaded (EN_FALLBACK_STRINGS)
    resetI18nForTests({ clearCatalogCache: true, clearExtraHeCatalog: true });
    await setLocale("en", { persist: false, includeDeferred: false });
    expect(isDeferredEnglishCatalogLoaded()).toBe(false);

    const enFallback = buildRoomScorecardModel(
      room,
      "https://namesis.netlify.app/?room=TEAM9",
      { locale: "en" },
      "IL",
      "en",
    );
    expect(enFallback.kind).toBe("party");
    expect(enFallback.isTeamMode).toBe(true);
    expect(enFallback.dir).toBe("ltr");
    expect(enFallback.badge).toBe("Team Mode • 5 rounds");
    expect(enFallback.title).toBe("Team Winners Podium!");
    expect(enFallback.teamMvpLine).toBe("MVP: \u2068Maya\u2069 (480 pts)");
    expect(enFallback.filename).toBe("namesis-team-scorecard.png");
    expect(enFallback.shareTitle).toBe("Namesis — Team Mode Summary!");
    expect(enFallback.podium).toEqual([
      {
        rank: 1,
        nickname: "Crimson Foxes",
        score: 420,
        scoreLabel: "420 avg pts",
        initial: "C",
        teamColor: "crimson",
      },
      {
        rank: 2,
        nickname: "Cobalt Storm",
        score: 370,
        scoreLabel: "370 avg pts",
        initial: "C",
        teamColor: "cobalt",
      },
      {
        rank: 3,
        nickname: "Emerald Owls",
        score: 310,
        scoreLabel: "310 avg pts",
        initial: "E",
        teamColor: "emerald",
      },
    ]);
    expect(enFallback.shareText).toContain("🏆 Namesis — Team Mode Summary!");
    expect(enFallback.displayUrl).toBe("namesis.netlify.app");
    expect(JSON.stringify(enFallback)).not.toMatch(/\bscorecard\.(?!png\b)\w+/);
    expect(JSON.stringify(enFallback)).not.toMatch(/\bpodium\.\w+/);

    // 2. English with deferred catalog loaded
    await setLocale("en", { persist: false, includeDeferred: true });
    const enLoaded = buildRoomScorecardModel(
      room,
      "https://namesis.netlify.app/?room=TEAM9",
      { locale: "en" },
      "IL",
      "en",
    );
    expect(enLoaded.title).toBe("Team Winners Podium!");
    expect(enLoaded.teamMvpLine).toBe("MVP: \u2068Maya\u2069 (480 pts)");

    // 3. Hebrew RTL
    await setLocale("he", { persist: false, includeDeferred: true });
    const heModel = buildRoomScorecardModel(
      room,
      "https://namesis.netlify.app/?room=TEAM9",
      { locale: "he" },
      "IL",
      "he",
    );
    expect(heModel.dir).toBe("rtl");
    expect(heModel.isTeamMode).toBe(true);
    expect(heModel.badge).toBe("משחק קבוצות • 5 סיבובים");
    expect(heModel.title).toBe("פודיום הקבוצות!");
    expect(heModel.podium[0]?.scoreLabel).toBe("420 נק׳ ממוצע");
    expect(heModel.teamMvpLine).toBe("מצטיין/ת המשחק: \u2068Maya\u2069 (480 נק׳)");
    expect(heModel.shareTitle).toBe("Namesis — סיכום משחק קבוצתי!");
  });

  it("preserves tied squad ranks from computeTeamPodium in both text summaries and scorecard models", () => {
    const tiedRoom = createSampleTeamRoom({ squadCount: 3, tiedFirst: true });

    const summary = formatShareSummary(
      tiedRoom,
      "https://namesis.netlify.app",
      { locale: "en" },
      "IL",
      "en",
    );
    expect(summary).toContain("🥇 #1: \u2068Cobalt Storm\u2069 (420 avg pts)");
    expect(summary).toContain("🥇 #1: \u2068Crimson Foxes\u2069 (420 avg pts)");
    expect(summary).toContain("🥉 #3: \u2068Emerald Owls\u2069 (310 avg pts)");

    const model = buildRoomScorecardModel(
      tiedRoom,
      "https://namesis.netlify.app",
      { locale: "en" },
      "IL",
      "en",
    );
    expect(model.podium.map((p) => p.rank)).toEqual([1, 1, 3]);
    expect(model.podium.map((p) => p.nickname)).toEqual([
      "Cobalt Storm",
      "Crimson Foxes",
      "Emerald Owls",
    ]);
  });

  it("renders 2-squad and 3-squad Team Mode scorecards in LTR and RTL and truncates long custom squad names safely", () => {
    const twoSquadRoom = createSampleTeamRoom({ squadCount: 2 });
    twoSquadRoom.teams!.t1!.name = "Ultra Long Championship Squad Name Beyond Card Width";

    const enTwoModel = buildRoomScorecardModel(
      twoSquadRoom,
      "https://namesis.netlify.app",
      { locale: "en" },
      "IL",
      "en",
    );
    const enTwoRecorder = createMockCanvasContext();
    drawScorecardToCanvas(enTwoRecorder.ctx, enTwoModel, SCORECARD_WIDTH, SCORECARD_HEIGHT);
    expect(enTwoRecorder.directions).toContain("ltr");
    expect(enTwoRecorder.directions).not.toContain("rtl");
    expect(enTwoRecorder.texts).toContain("Team Winners Podium!");
    expect(enTwoRecorder.texts).toContain("MVP: \u2068Maya\u2069 (480 pts)");
    expect(enTwoRecorder.texts.some((t) => t.endsWith("…"))).toBe(true);

    const threeSquadRoom = createSampleTeamRoom({ squadCount: 3 });
    const heThreeModel = buildRoomScorecardModel(
      threeSquadRoom,
      "https://namesis.netlify.app",
      { locale: "he" },
      "IL",
      "he",
    );
    const heThreeRecorder = createMockCanvasContext();
    drawScorecardToCanvas(heThreeRecorder.ctx, heThreeModel, SCORECARD_WIDTH, SCORECARD_HEIGHT);
    expect(heThreeRecorder.directions).toContain("rtl");
    expect(heThreeRecorder.texts).toContain("פודיום הקבוצות!");
    expect(heThreeRecorder.texts).toContain("מצטיין/ת המשחק: \u2068Maya\u2069 (480 נק׳)");
    expect(heThreeRecorder.texts).toContain("420 נק׳ ממוצע");
  });

  it("falls back to individual Party rankings when room.teams is empty and leaves Solo and Daily Challenge unchanged", () => {
    const emptyTeamsRoom = createSampleTeamRoom();
    emptyTeamsRoom.teams = {};

    const fallbackSummary = formatShareSummary(
      emptyTeamsRoom,
      "https://namesis.netlify.app",
      { locale: "en" },
      "IL",
      "en",
    );
    expect(fallbackSummary).toContain("🏆 Namesis — Game Summary!");
    expect(fallbackSummary).toContain("🥇 #1: \u2068Maya\u2069 (480 pts)");
    expect(fallbackSummary).not.toContain("avg pts");

    const fallbackModel = buildRoomScorecardModel(
      emptyTeamsRoom,
      "https://namesis.netlify.app",
      { locale: "en" },
      "IL",
      "en",
    );
    expect(fallbackModel.isTeamMode).toBeUndefined();
    expect(fallbackModel.title).toBe("Winners Podium!");
    expect(fallbackModel.podium[0]?.nickname).toBe("Maya");
    expect(fallbackModel.podium[0]?.teamColor).toBeUndefined();
    expect(fallbackModel.teamMvpLine).toBeUndefined();
    expect(fallbackModel.filename).toBe("namesis-scorecard.png");

    // Solo Mode ignores teamMode even when room.teams is populated
    const soloRoom = createSampleTeamRoom();
    const soloModel = buildRoomScorecardModel(
      soloRoom,
      "https://namesis.netlify.app",
      { soloMode: true, soloPlayerId: "p1", locale: "en" },
      "IL",
      "en",
    );
    expect(soloModel.kind).toBe("solo");
    expect(soloModel.isTeamMode).toBeUndefined();
    expect(soloModel.shareText).toContain("🏆 Namesis — Solo Challenge!");

    // Daily Challenge ignores teamMode even when room.teams is populated
    const dailyModel = buildRoomScorecardModel(
      soloRoom,
      "https://namesis.netlify.app/?daily=2026-12-29",
      {
        soloMode: true,
        soloPlayerId: "p1",
        dailyChallenge: {
          puzzleNumber: 42,
          streak: 3,
          rounds: ["legendary", "very_rare", "rare", "familiar", "miss"],
          score: 430,
          rank: 1,
        },
        locale: "en",
      },
      "IL",
      "en",
    );
    expect(dailyModel.kind).toBe("daily");
    expect(dailyModel.isTeamMode).toBeUndefined();
    expect(dailyModel.shareText).toContain("Namesis #42 📅");
  });
});

describe("Cross-script FSI/PDI BiDi isolation on scorecards and fitCanvasText truncation", () => {
  beforeEach(() => {
    resetI18nForTests();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetI18nForTests();
  });

  it("isolates Hebrew names and nicknames in English UI across Solo, Party, and Team Mode scorecards", async () => {
    await setLocale("en", { persist: false, includeDeferred: true });

    const soloRoom = createSamplePartyRoom();
    soloRoom.players["p2"]!.isBot = true;
    soloRoom.players["p3"]!.isBot = true;
    const soloModel = buildRoomScorecardModel(
      soloRoom,
      "https://namesis.app/",
      {
        soloMode: true,
        soloPlayerId: "p1",
        soloRarestName: { name: "זוהר!", count: 19 },
        locale: "en",
      },
      "IL",
      "en",
    );
    expect(soloModel.rarestHighlight?.name).toBe("\u2068זוהר!\u2069");
    expect(soloModel.shareText).toContain('💎 My rarest name: "\u2068זוהר!\u2069"');

    const partyRoom = createSamplePartyRoom();
    partyRoom.rarestOverall = {
      name: "זוהר!",
      count: 19,
      nickname: "מאיה (אלופה)",
      playerId: "p1",
      round: 3,
    };
    const partyModel = buildRoomScorecardModel(
      partyRoom,
      "https://namesis.app/",
      { locale: "en" },
      "IL",
      "en",
    );
    expect(partyModel.rarestHighlight?.name).toBe("\u2068זוהר!\u2069");
    expect(partyModel.rarestHighlight?.detail).toContain("Picked by \u2068מאיה (אלופה)\u2069");

    const teamRoom = createSampleTeamRoom();
    teamRoom.players["p1"]!.nickname = "מאיה (אלופה)";
    teamRoom.rarestOverall = {
      name: "זוהר!",
      count: 19,
      nickname: "מאיה (אלופה)",
      playerId: "p1",
      round: 3,
    };
    const teamModel = buildRoomScorecardModel(
      teamRoom,
      "https://namesis.app/",
      { locale: "en" },
      "IL",
      "en",
    );
    expect(teamModel.teamMvpLine).toBe("MVP: \u2068מאיה (אלופה)\u2069 (480 pts)");
    expect(teamModel.rarestHighlight?.name).toBe("\u2068זוהר!\u2069");
    expect(teamModel.rarestHighlight?.detail).toContain("Picked by \u2068מאיה (אלופה)\u2069");
  });

  it("isolates English names and nicknames in Hebrew UI across Solo, Party, and Team Mode scorecards", async () => {
    await setLocale("he", { persist: false, includeDeferred: true });

    const soloRoom = createSamplePartyRoom();
    soloRoom.players["p2"]!.isBot = true;
    soloRoom.players["p3"]!.isBot = true;
    const soloModel = buildRoomScorecardModel(
      soloRoom,
      "https://namesis.app/",
      {
        soloMode: true,
        soloPlayerId: "p1",
        soloRarestName: { name: "Aurelia!", count: 12 },
        locale: "he",
      },
      "US",
      "he",
    );
    expect(soloModel.rarestHighlight?.name).toBe("\u2068Aurelia!\u2069");
    expect(soloModel.shareText).toContain('💎 השם הכי נדיר שלי: "\u2068Aurelia!\u2069"');

    const teamRoom = createSampleTeamRoom();
    teamRoom.players["p1"]!.nickname = "Alex (VIP)";
    teamRoom.rarestOverall = {
      name: "Aurelia!",
      count: 12,
      nickname: "Alex (VIP)",
      playerId: "p1",
      round: 3,
    };
    const teamModel = buildRoomScorecardModel(
      teamRoom,
      "https://namesis.app/",
      { locale: "he" },
      "US",
      "he",
    );
    expect(teamModel.teamMvpLine).toBe("מצטיין/ת המשחק: \u2068Alex (VIP)\u2069 (480 נק׳)");
    expect(teamModel.rarestHighlight?.name).toBe("\u2068Aurelia!\u2069");
    expect(teamModel.rarestHighlight?.detail).toContain("\u2068Alex (VIP)\u2069");
  });

  it("closes any unclosed FSI mark with PDI when fitCanvasText truncates with ellipsis", () => {
    const recorder = createMockCanvasContext();
    const isolatedMvp = "מצטיין/ת המשחק: \u2068AlexSuperLongEnglishNickname\u2069 (480 נק׳)";

    // Truncate in the middle of the isolated nickname (each char = 14px in mock)
    const truncated = fitCanvasText(recorder.ctx, isolatedMvp, 28 * 14);
    expect(truncated.endsWith("…")).toBe(true);
    const fsiCount = Array.from(truncated).filter((ch) => ch === "\u2068").length;
    const pdiCount = Array.from(truncated).filter((ch) => ch === "\u2069").length;
    expect(fsiCount).toBe(1);
    expect(pdiCount).toBe(1);
    expect(truncated).toMatch(/\u2068[^\u2068\u2069]*\u2069…$/);

    // Truncating before the FSI mark leaves zero FSI and zero PDI marks
    const beforeFsi = fitCanvasText(recorder.ctx, isolatedMvp, 8 * 14);
    expect(beforeFsi.endsWith("…")).toBe(true);
    expect(beforeFsi).not.toContain("\u2068");
    expect(beforeFsi).not.toContain("\u2069");

    // Truncating nested isolates closes all unclosed FSI marks
    const nested = "\u2068Outer \u2068InnerLongNickname\u2069 tail\u2069";
    const nestedTruncated = fitCanvasText(recorder.ctx, nested, 16 * 14);
    const nestedFsi = Array.from(nestedTruncated).filter((ch) => ch === "\u2068").length;
    const nestedPdi = Array.from(nestedTruncated).filter((ch) => ch === "\u2069").length;
    expect(nestedFsi).toBe(nestedPdi);
    expect(nestedTruncated.endsWith("\u2069\u2069…")).toBe(true);

    // Fitting text is returned untouched
    const fits = fitCanvasText(recorder.ctx, "\u2068Maya\u2069", 20 * 14);
    expect(fits).toBe("\u2068Maya\u2069");
  });
});
