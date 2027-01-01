import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoomState } from "@/engine/room";
import {
  isDeferredEnglishCatalogLoaded,
  isEnglishCatalogLoaded,
  resetI18nForTests,
  setLocale,
} from "@/i18n";
import { createScorecardShareButton } from "@/ui/components/scorecardShareButton";
import { openDailySummaryModal } from "@/ui/modals";
import { createPodiumScreen } from "@/ui/screens/podium";
import { drawScorecardToCanvas, shareOrDownloadScorecard } from "@/ui/share/scorecardExport";
import {
  buildDailyScorecardModel,
  buildRoomScorecardModel,
  SCORECARD_HEIGHT,
  SCORECARD_WIDTH,
} from "@/ui/share/scorecardModel";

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
    expect(model.rarestHighlight?.name).toBe("זוהר");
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
    expect(model.rarestHighlight?.name).toBe("זוהר");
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
    expect(partyModel.rarestHighlight?.detail).toContain("Picked by מאיה");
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
