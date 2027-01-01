import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as audio from "@/audio";
import * as nameInsights from "@/data/nameInsights";
import * as namesLoader from "@/data/namesLoader";
import { __resetLoadedNamesDbForTests } from "@/data/namesStore";
import * as bots from "@/engine/bots";
import * as constraints from "@/engine/constraints";
import * as dailyEngine from "@/engine/daily";
import * as database from "@/engine/database";
import {
  __resetDefaultNameDatabaseForTests,
  __resetUsNameDatabaseForTests,
} from "@/engine/database";
import * as roomEngine from "@/engine/room";
import { createRoomState } from "@/engine/room";
import * as scoring from "@/engine/scoring";
import { t } from "@/i18n";
import * as clientTransport from "@/network/clientTransport";
import * as hostTransport from "@/network/hostTransport";
import { saveHostSession } from "@/network/matchRecorder";
import * as protocol from "@/network/protocol";
import { mountNamesisApp } from "@/ui/app";
import * as avatarPicker from "@/ui/components/avatarPicker";
import * as dailyChallengeBanner from "@/ui/components/dailyChallengeBanner";
import * as hostStatusBanner from "@/ui/components/hostStatusBanner";
import * as nameInsightsCard from "@/ui/components/nameInsights/nameInsightsCard";
import * as reactions from "@/ui/components/reactions";
import * as soloCareerStrip from "@/ui/components/soloCareerStrip";
import * as hostTransportBridge from "@/ui/hostTransportBridge";
import { registerLoadedDeferredModules, resetLoadedDeferredModules } from "@/ui/lazyModules";
import { nameInsightsCardLoader } from "@/ui/loaders/componentLoaders";
import {
  botsLoader,
  constraintsLoader,
  dailyEngineLoader,
  databaseLoader,
  nameInsightsDataLoader,
  roomEngineLoader,
  scoringLoader,
} from "@/ui/loaders/engineLoaders";
import {
  clientTransportLoader,
  countdownScreenLoader,
  hostTransportBridgeLoader,
  hostTransportLoader,
  inputScreenLoader,
  lobbyScreenLoader,
  peerJsLoader,
  resultsScreenLoader,
} from "@/ui/loaders/screenLoaders";
import { sessionControllerLoader } from "@/ui/loaders/sessionLoaders";
import * as dailyHubModal from "@/ui/modals/dailyHubModal";
import * as dailySummaryModal from "@/ui/modals/dailySummaryModal";
import * as hostShortcutsModal from "@/ui/modals/hostShortcutsModal";
import * as howToPlayModal from "@/ui/modals/howToPlayModal";
import * as iosInstallGuideModal from "@/ui/modals/iosInstallGuideModal";
import * as roomModals from "@/ui/modals/roomModals";
import * as statsBackupModal from "@/ui/modals/statsBackupModal";
import * as pwaInstall from "@/ui/pwaInstall";
import * as countdown from "@/ui/screens/countdown";
import * as input from "@/ui/screens/input";
import * as lobby from "@/ui/screens/lobby";
import * as podium from "@/ui/screens/podium";
import * as results from "@/ui/screens/results";
import * as sessionController from "@/ui/sessionController";
import * as swUpdate from "@/ui/swUpdate";

vi.mock("canvas-confetti", () => {
  const confettiFn = vi.fn(() => null);
  const confettiMock = Object.assign(confettiFn, {
    create: vi.fn(() => confettiFn),
  });
  return {
    default: confettiMock,
  };
});

vi.mock("qrcode", () => ({
  default: {
    toCanvas: vi.fn(() => Promise.resolve()),
    toDataURL: vi.fn(() => Promise.resolve("data:image/png;base64,")),
  },
}));

function createDeferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(ticks = 8): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await Promise.resolve();
  }
}

describe("parallel dynamic import loading", () => {
  let root: HTMLElement;

  beforeEach(() => {
    window.history.replaceState({}, "", "/");
    localStorage.clear();
    sessionStorage.clear();
    resetLoadedDeferredModules();
    __resetDefaultNameDatabaseForTests(null);
    __resetUsNameDatabaseForTests(null);
    __resetLoadedNamesDbForTests();
    root = document.createElement("div");
    document.body.appendChild(root);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    root.remove();
    localStorage.clear();
    sessionStorage.clear();
    window.history.replaceState({}, "", "/");
    __resetDefaultNameDatabaseForTests(null);
    __resetUsNameDatabaseForTests(null);
    __resetLoadedNamesDbForTests();
    registerLoadedDeferredModules({
      lobby,
      countdown,
      input,
      results,
      podium,
      howToPlayModal,
      iosInstallGuideModal,
      hostShortcutsModal,
      dailySummaryModal,
      statsBackupModal,
      dailyHubModal,
      roomModals,
      hostTransport,
      hostTransportBridge,
      clientTransport,
      avatarPicker,
      nameInsightsCard,
      nameInsights,
      scoring,
      database,
      bots,
      constraints,
      roomEngine,
      dailyEngine,
      reactions,
      audio,
      hostStatusBanner,
      dailyChallengeBanner,
      soloCareerStrip,
      pwaInstall,
      swUpdate,
      sessionController,
    });
  });

  it("starts database, country dataset, lobby, and party transport/peerjs loading in parallel with Hop 1 in createHostSession", async () => {
    sessionControllerLoader.register(sessionController);

    const deferredRoomEngine = createDeferred<typeof roomEngine>();
    const deferredConstraints = createDeferred<typeof constraints>();
    const deferredDatabase = createDeferred<typeof database>();
    const deferredDataset = createDeferred<Readonly<Record<string, number>>>();

    vi.spyOn(roomEngineLoader, "load").mockReturnValue(deferredRoomEngine.promise);
    vi.spyOn(constraintsLoader, "load").mockReturnValue(deferredConstraints.promise);
    const dbLoadSpy = vi.spyOn(databaseLoader, "load").mockReturnValue(deferredDatabase.promise);
    const datasetSpy = vi
      .spyOn(namesLoader, "loadCountryNamesDataset")
      .mockReturnValue(deferredDataset.promise);
    const lobbyPrefetchSpy = vi.spyOn(lobbyScreenLoader, "prefetch").mockImplementation(() => {});
    const hostTransportPrefetchSpy = vi
      .spyOn(hostTransportLoader, "prefetch")
      .mockImplementation(() => {});
    const hostBridgePrefetchSpy = vi
      .spyOn(hostTransportBridgeLoader, "prefetch")
      .mockImplementation(() => {});
    const peerPrefetchSpy = vi
      .spyOn(protocol, "prefetchPeerConstructor")
      .mockImplementation(() => {});

    const dispose = mountNamesisApp(root);
    root.querySelector<HTMLButtonElement>("#btn-create-room")?.click();

    // All of these MUST have started BEFORE roomEngineLoader or constraintsLoader resolve!
    expect(dbLoadSpy).toHaveBeenCalledTimes(1);
    expect(datasetSpy).toHaveBeenCalledTimes(1);
    expect(datasetSpy).toHaveBeenCalledWith("IL");
    expect(lobbyPrefetchSpy).toHaveBeenCalledTimes(1);
    expect(hostTransportPrefetchSpy).toHaveBeenCalledTimes(1);
    expect(hostBridgePrefetchSpy).toHaveBeenCalledTimes(1);
    expect(peerPrefetchSpy).toHaveBeenCalledTimes(1);

    dispose();
  });

  it("starts US dataset and database concurrently in Solo mode without prefetching party transports", () => {
    window.history.replaceState({}, "", "/?country=US");
    sessionControllerLoader.register(sessionController);

    const deferredRoomEngine = createDeferred<typeof roomEngine>();
    const deferredConstraints = createDeferred<typeof constraints>();
    const deferredDatabase = createDeferred<typeof database>();
    const deferredUsTable = createDeferred<{
      readonly names: readonly string[];
      readonly counts: Uint32Array;
    }>();

    vi.spyOn(roomEngineLoader, "load").mockReturnValue(deferredRoomEngine.promise);
    vi.spyOn(constraintsLoader, "load").mockReturnValue(deferredConstraints.promise);
    const dbLoadSpy = vi.spyOn(databaseLoader, "load").mockReturnValue(deferredDatabase.promise);
    const datasetSpy = vi
      .spyOn(namesLoader, "loadCountryNamesDataset")
      .mockReturnValue(deferredUsTable.promise);
    const lobbyPrefetchSpy = vi.spyOn(lobbyScreenLoader, "prefetch").mockImplementation(() => {});
    const hostTransportPrefetchSpy = vi
      .spyOn(hostTransportLoader, "prefetch")
      .mockImplementation(() => {});
    const peerPrefetchSpy = vi
      .spyOn(protocol, "prefetchPeerConstructor")
      .mockImplementation(() => {});

    const dispose = mountNamesisApp(root);
    root.querySelector<HTMLButtonElement>("#btn-solo-quick-play")?.click();

    expect(dbLoadSpy).toHaveBeenCalledTimes(1);
    expect(datasetSpy).toHaveBeenCalledTimes(1);
    expect(datasetSpy).toHaveBeenCalledWith("US");
    expect(lobbyPrefetchSpy).toHaveBeenCalledTimes(1);
    expect(hostTransportPrefetchSpy).not.toHaveBeenCalled();
    expect(peerPrefetchSpy).not.toHaveBeenCalled();

    dispose();
  });

  it("does not prefetch lobbyScreenLoader when starting Daily Challenge in Hop 1", () => {
    sessionControllerLoader.register(sessionController);
    dailyChallengeBannerLoaderRegister();

    const deferredRoomEngine = createDeferred<typeof roomEngine>();
    const deferredConstraints = createDeferred<typeof constraints>();
    const deferredDaily = createDeferred<typeof dailyEngine>();
    const deferredDatabase = createDeferred<typeof database>();
    const deferredDataset = createDeferred<Readonly<Record<string, number>>>();

    vi.spyOn(roomEngineLoader, "load").mockReturnValue(deferredRoomEngine.promise);
    vi.spyOn(constraintsLoader, "load").mockReturnValue(deferredConstraints.promise);
    vi.spyOn(dailyEngineLoader, "load").mockReturnValue(deferredDaily.promise);
    const dbLoadSpy = vi.spyOn(databaseLoader, "load").mockReturnValue(deferredDatabase.promise);
    const datasetSpy = vi
      .spyOn(namesLoader, "loadCountryNamesDataset")
      .mockReturnValue(deferredDataset.promise);
    const lobbyPrefetchSpy = vi.spyOn(lobbyScreenLoader, "prefetch").mockImplementation(() => {});

    const dispose = mountNamesisApp(root);
    const dailyBtn = root.querySelector<HTMLButtonElement>("#btn-daily-challenge");
    expect(dailyBtn).not.toBeNull();
    dailyBtn?.click();

    expect(dbLoadSpy).toHaveBeenCalledTimes(1);
    expect(datasetSpy).toHaveBeenCalledTimes(1);
    expect(lobbyPrefetchSpy).not.toHaveBeenCalled();

    dispose();
  });

  it("starts database, dataset, host transport, bridge, and peerjs prefetches in parallel with Hop 1 in resumeHostSession", () => {
    sessionControllerLoader.register(sessionController);

    const savedRoom = createRoomState("ABCDE", { country: "IL" });
    savedRoom.phase = "lobby";
    saveHostSession({
      roomCode: "ABCDE",
      relayHostToken: "tok_resume_test",
      room: savedRoom,
      hostNickname: "Host",
      localPlayerId: null,
      savedAt: Date.now(),
    });

    const deferredRoomEngine = createDeferred<typeof roomEngine>();
    const deferredConstraints = createDeferred<typeof constraints>();
    const deferredDatabase = createDeferred<typeof database>();
    const deferredDataset = createDeferred<Readonly<Record<string, number>>>();

    vi.spyOn(roomEngineLoader, "load").mockReturnValue(deferredRoomEngine.promise);
    vi.spyOn(constraintsLoader, "load").mockReturnValue(deferredConstraints.promise);
    const dbLoadSpy = vi.spyOn(databaseLoader, "load").mockReturnValue(deferredDatabase.promise);
    const datasetSpy = vi
      .spyOn(namesLoader, "loadCountryNamesDataset")
      .mockReturnValue(deferredDataset.promise);
    const hostTransportPrefetchSpy = vi
      .spyOn(hostTransportLoader, "prefetch")
      .mockImplementation(() => {});
    const hostBridgePrefetchSpy = vi
      .spyOn(hostTransportBridgeLoader, "prefetch")
      .mockImplementation(() => {});
    const peerPrefetchSpy = vi
      .spyOn(protocol, "prefetchPeerConstructor")
      .mockImplementation(() => {});

    const dispose = mountNamesisApp(root);
    const resumeBtn = root.querySelector<HTMLButtonElement>("#btn-resume-host-session");
    expect(resumeBtn).not.toBeNull();
    resumeBtn?.click();

    expect(dbLoadSpy).toHaveBeenCalledTimes(1);
    expect(datasetSpy).toHaveBeenCalledTimes(1);
    expect(hostTransportPrefetchSpy).toHaveBeenCalledTimes(1);
    expect(hostBridgePrefetchSpy).toHaveBeenCalledTimes(1);
    expect(peerPrefetchSpy).toHaveBeenCalledTimes(1);

    dispose();
  });

  it("starts ensureHostDb and scoringLoader.load() concurrently in finalizeRound and attributes db_load_failed vs scoring_failed without unhandled rejections", async () => {
    const unhandledRejections: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandledRejections.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);

    try {
      // Scenario A: scoringLoader rejects BEFORE ensureHostDb resolves -> must attribute scoring_failed with zero unhandled rejections
      registerLoadedDeferredModules({
        sessionController,
        roomEngine,
        constraints,
        bots,
        lobby,
        countdown,
        input,
        results,
        audio,
        hostTransport,
        hostTransportBridge,
      });

      const savedInputRoom = createRoomState("FGHPQ", { country: "IL", roundDurationSec: 30 });
      savedInputRoom.phase = "input";
      savedInputRoom.round = 1;
      savedInputRoom.roundToken = 1;
      savedInputRoom.roundEndsAt = Date.now() - 5000;
      savedInputRoom.roundRemainingMs = 0;
      savedInputRoom.players = {
        p1: {
          id: "p1",
          nickname: "דנה",
          score: 0,
          isBot: false,
          isHost: true,
          connected: true,
          joinedMidRound: false,
          streak: 0,
          validRounds: 0,
          firstPlaceCount: 0,
          bestRarityCount: null,
        },
      };
      savedInputRoom.submissions = {
        1: {
          p1: {
            playerId: "p1",
            rawName: "דניאל",
            normalizedName: "דניאל",
            submittedAt: Date.now(),
          },
        },
      };
      saveHostSession({
        roomCode: "FGHPQ",
        relayHostToken: "tok_fina_1",
        room: savedInputRoom,
        hostNickname: "דנה",
        localPlayerId: "p1",
        savedAt: Date.now(),
      });

      const deferredDb = createDeferred<typeof database>();
      const deferredScoring = createDeferred<typeof scoring>();
      vi.spyOn(databaseLoader, "load").mockReturnValue(deferredDb.promise);
      vi.spyOn(namesLoader, "loadCountryNamesDataset").mockResolvedValue({ דניאל: 120 });
      const scoringLoadSpy = vi
        .spyOn(scoringLoader, "load")
        .mockReturnValue(deferredScoring.promise);

      const dispose = mountNamesisApp(root);
      root.querySelector<HTMLButtonElement>("#btn-resume-host-session")?.click();

      // finalizeRound runs immediately because remainingMs <= 0; scoringLoader.load() MUST start BEFORE database resolves!
      expect(scoringLoadSpy).toHaveBeenCalled();

      // Reject scoring BEFORE db resolves
      deferredScoring.reject(new Error("scoring chunk offline"));
      await flushMicrotasks();
      expect(unhandledRejections).toEqual([]);

      // Now resolve db -> finalizeRound should catch scoring_failed and show scoring error banner
      deferredDb.resolve(database);
      await vi.waitFor(() => {
        const banner = root.querySelector<HTMLElement>("#scoring-error-banner");
        expect(banner).not.toBeNull();
        expect(banner?.hidden).toBe(false);
      });
      expect(root.querySelector("#scoring-error-detail")?.textContent).toContain(t("se.calc"));
      expect(unhandledRejections).toEqual([]);
      dispose();

      // Scenario B: database rejects while scoring also rejects -> must attribute db_load_failed with zero unhandled rejections
      __resetDefaultNameDatabaseForTests(null);
      __resetLoadedNamesDbForTests();
      databaseLoader.reset();
      scoringLoader.reset();
      const deferredDbFail = createDeferred<typeof database>();
      const deferredScoringAlsoFail = createDeferred<typeof scoring>();
      vi.spyOn(databaseLoader, "load").mockReturnValue(deferredDbFail.promise);
      vi.spyOn(scoringLoader, "load").mockReturnValue(deferredScoringAlsoFail.promise);

      saveHostSession({
        roomCode: "FGHPQ",
        relayHostToken: "tok_fina_2",
        room: savedInputRoom,
        hostNickname: "דנה",
        localPlayerId: "p1",
        savedAt: Date.now(),
      });
      const disposeB = mountNamesisApp(root);
      root.querySelector<HTMLButtonElement>("#btn-resume-host-session")?.click();

      deferredDbFail.reject(new Error("db chunk offline"));
      deferredScoringAlsoFail.reject(new Error("scoring chunk also offline"));
      await vi.waitFor(() => {
        const banner = root.querySelector<HTMLElement>("#scoring-error-banner");
        expect(banner).not.toBeNull();
        expect(banner?.hidden).toBe(false);
      });
      expect(root.querySelector("#scoring-error-detail")?.textContent).toContain(t("se.db"));
      await flushMicrotasks();
      expect(unhandledRejections).toEqual([]);
      disposeB();
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("prefetches nameInsightsDataLoader and nameInsightsCardLoader alongside resultsScreenLoader during the input phase", () => {
    registerLoadedDeferredModules({
      sessionController,
      roomEngine,
      constraints,
      input,
      hostTransport,
      hostTransportBridge,
    });
    inputScreenLoader.register(input);

    const resultsPrefetchSpy = vi
      .spyOn(resultsScreenLoader, "prefetch")
      .mockImplementation(() => {});
    const insightsDataPrefetchSpy = vi
      .spyOn(nameInsightsDataLoader, "prefetch")
      .mockImplementation(() => {});
    const insightsCardPrefetchSpy = vi
      .spyOn(nameInsightsCardLoader, "prefetch")
      .mockImplementation(() => {});

    const savedInputRoom = createRoomState("KMNPR", { country: "IL", roundDurationSec: 30 });
    savedInputRoom.phase = "input";
    savedInputRoom.round = 1;
    savedInputRoom.roundToken = 1;
    savedInputRoom.roundEndsAt = Date.now() + 25_000;
    savedInputRoom.roundRemainingMs = 25_000;
    saveHostSession({
      roomCode: "KMNPR",
      relayHostToken: "tok_inpt_1",
      room: savedInputRoom,
      hostNickname: "Host",
      localPlayerId: null,
      savedAt: Date.now(),
    });

    const dispose = mountNamesisApp(root);
    root.querySelector<HTMLButtonElement>("#btn-resume-host-session")?.click();

    expect(resultsPrefetchSpy).toHaveBeenCalledTimes(1);
    expect(insightsDataPrefetchSpy).toHaveBeenCalledTimes(1);
    expect(insightsCardPrefetchSpy).toHaveBeenCalledTimes(1);

    dispose();
  });

  it("starts nameInsightsDataLoader shard preloading concurrently with nameInsightsCardLoader.load() on uncached podium inspect clicks", async () => {
    const room = createRoomState("PODM1", { roundsCount: 3, country: "IL" });
    room.phase = "podium";
    room.round = 3;
    room.players = {
      p1: {
        id: "p1",
        nickname: "דנה",
        score: 100,
        isBot: false,
        isHost: true,
        connected: true,
        joinedMidRound: false,
        streak: 1,
        validRounds: 1,
        firstPlaceCount: 1,
        bestRarityCount: 120,
      },
    };
    room.rarestOverall = {
      name: "דניאל",
      count: 120,
      nickname: "דנה",
      playerId: "p1",
      round: 1,
    };

    const deferredCard = createDeferred<typeof nameInsightsCard>();
    const preloadSpy = vi.fn();
    const cardLoadSpy = vi
      .spyOn(nameInsightsCardLoader, "load")
      .mockReturnValue(deferredCard.promise);
    const dataLoadSpy = vi.spyOn(nameInsightsDataLoader, "load").mockResolvedValue({
      ...nameInsights,
      preloadNameInsights: preloadSpy,
    });

    const view = podium.createPodiumScreen(
      room,
      "host",
      "p1",
      "https://namesis.app",
      {
        onPlayAgain: vi.fn(),
        onReturnHome: vi.fn(),
        onNotify: vi.fn(),
        onPlayCue: vi.fn(),
      },
      { soloMode: true },
    );
    root.appendChild(view.element);

    const inspectBtn = root.querySelector<HTMLButtonElement>(
      'button[data-podium-highlight-inspect="rarest"]',
    );
    expect(inspectBtn).not.toBeNull();
    inspectBtn?.click();

    // Both card load and insights data load must start immediately before card resolves
    expect(cardLoadSpy).toHaveBeenCalledTimes(1);
    expect(dataLoadSpy).toHaveBeenCalledTimes(1);
    await flushMicrotasks();
    expect(preloadSpy).toHaveBeenCalledWith("דניאל");

    // Cleanly resolve card after verifying parallel shard preload
    deferredCard.resolve(nameInsightsCard);
    await vi.waitFor(() => {
      expect(root.querySelector("#podium-insights-card")).not.toBeNull();
    });

    view.dispose?.();
  });

  it("dispatches Solo Quick Play mode chunks and active country DB in parallel while sessionControllerLoader is pending", async () => {
    window.history.replaceState({}, "", "/?country=US");
    const deferredController = createDeferred<typeof sessionController>();
    const loadCountryDbSpy = vi.fn(() => createDeferred<database.NameDatabase>().promise);
    vi.spyOn(sessionControllerLoader, "load").mockReturnValue(deferredController.promise);
    const roomPrefetchSpy = vi.spyOn(roomEngineLoader, "prefetch").mockImplementation(() => {});
    const constraintsPrefetchSpy = vi
      .spyOn(constraintsLoader, "prefetch")
      .mockImplementation(() => {});
    const botsPrefetchSpy = vi.spyOn(botsLoader, "prefetch").mockImplementation(() => {});
    const scoringPrefetchSpy = vi.spyOn(scoringLoader, "prefetch").mockImplementation(() => {});
    const lobbyPrefetchSpy = vi.spyOn(lobbyScreenLoader, "prefetch").mockImplementation(() => {});
    const hostTransportPrefetchSpy = vi
      .spyOn(hostTransportLoader, "prefetch")
      .mockImplementation(() => {});
    const peerPrefetchSpy = vi.spyOn(peerJsLoader, "prefetch").mockImplementation(() => {});
    const dbLoadSpy = vi.spyOn(databaseLoader, "load").mockResolvedValue({
      ...database,
      loadNameDatabaseForCountry: loadCountryDbSpy,
    });

    const dispose = mountNamesisApp(root);
    root.querySelector<HTMLButtonElement>("#btn-solo-quick-play")?.click();

    expect(roomPrefetchSpy).toHaveBeenCalledTimes(1);
    expect(constraintsPrefetchSpy).toHaveBeenCalledTimes(1);
    expect(botsPrefetchSpy).toHaveBeenCalledTimes(1);
    expect(scoringPrefetchSpy).toHaveBeenCalledTimes(1);
    expect(lobbyPrefetchSpy).toHaveBeenCalledTimes(1);
    expect(dbLoadSpy).toHaveBeenCalledTimes(1);
    expect(hostTransportPrefetchSpy).not.toHaveBeenCalled();
    expect(peerPrefetchSpy).not.toHaveBeenCalled();

    await flushMicrotasks();
    expect(loadCountryDbSpy).toHaveBeenCalledWith("US");

    dispose();
  });

  it("dispatches Daily Challenge mode chunks, countdown/input screens, and target country DB while sessionControllerLoader is pending", async () => {
    dailyChallengeBannerLoaderRegister();
    const deferredController = createDeferred<typeof sessionController>();
    const loadCountryDbSpy = vi.fn(() => createDeferred<database.NameDatabase>().promise);
    vi.spyOn(sessionControllerLoader, "load").mockReturnValue(deferredController.promise);
    const roomPrefetchSpy = vi.spyOn(roomEngineLoader, "prefetch").mockImplementation(() => {});
    const constraintsPrefetchSpy = vi
      .spyOn(constraintsLoader, "prefetch")
      .mockImplementation(() => {});
    const dailyPrefetchSpy = vi.spyOn(dailyEngineLoader, "prefetch").mockImplementation(() => {});
    const botsPrefetchSpy = vi.spyOn(botsLoader, "prefetch").mockImplementation(() => {});
    const scoringPrefetchSpy = vi.spyOn(scoringLoader, "prefetch").mockImplementation(() => {});
    const countdownPrefetchSpy = vi
      .spyOn(countdownScreenLoader, "prefetch")
      .mockImplementation(() => {});
    const inputPrefetchSpy = vi.spyOn(inputScreenLoader, "prefetch").mockImplementation(() => {});
    const lobbyPrefetchSpy = vi.spyOn(lobbyScreenLoader, "prefetch").mockImplementation(() => {});
    const dbLoadSpy = vi.spyOn(databaseLoader, "load").mockResolvedValue({
      ...database,
      loadNameDatabaseForCountry: loadCountryDbSpy,
    });

    const dispose = mountNamesisApp(root);
    root.querySelector<HTMLButtonElement>("#btn-daily-challenge")?.click();

    expect(roomPrefetchSpy).toHaveBeenCalledTimes(1);
    expect(constraintsPrefetchSpy).toHaveBeenCalledTimes(1);
    expect(dailyPrefetchSpy).toHaveBeenCalledTimes(1);
    expect(botsPrefetchSpy).toHaveBeenCalledTimes(1);
    expect(scoringPrefetchSpy).toHaveBeenCalledTimes(1);
    expect(countdownPrefetchSpy).toHaveBeenCalledTimes(1);
    expect(inputPrefetchSpy).toHaveBeenCalledTimes(1);
    expect(dbLoadSpy).toHaveBeenCalledTimes(1);
    expect(lobbyPrefetchSpy).not.toHaveBeenCalled();

    await flushMicrotasks();
    expect(loadCountryDbSpy).toHaveBeenCalledWith("IL");

    dispose();
  });

  it("dispatches Host Party engine, screen, transport, DB, and peerjs chunks while sessionControllerLoader is pending", async () => {
    const deferredController = createDeferred<typeof sessionController>();
    const loadCountryDbSpy = vi.fn(() => createDeferred<database.NameDatabase>().promise);
    vi.spyOn(sessionControllerLoader, "load").mockReturnValue(deferredController.promise);
    const roomPrefetchSpy = vi.spyOn(roomEngineLoader, "prefetch").mockImplementation(() => {});
    const constraintsPrefetchSpy = vi
      .spyOn(constraintsLoader, "prefetch")
      .mockImplementation(() => {});
    const botsPrefetchSpy = vi.spyOn(botsLoader, "prefetch").mockImplementation(() => {});
    const scoringPrefetchSpy = vi.spyOn(scoringLoader, "prefetch").mockImplementation(() => {});
    const lobbyPrefetchSpy = vi.spyOn(lobbyScreenLoader, "prefetch").mockImplementation(() => {});
    const hostTransportPrefetchSpy = vi
      .spyOn(hostTransportLoader, "prefetch")
      .mockImplementation(() => {});
    const hostBridgePrefetchSpy = vi
      .spyOn(hostTransportBridgeLoader, "prefetch")
      .mockImplementation(() => {});
    const peerPrefetchSpy = vi.spyOn(peerJsLoader, "prefetch").mockImplementation(() => {});
    const dbLoadSpy = vi.spyOn(databaseLoader, "load").mockResolvedValue({
      ...database,
      loadNameDatabaseForCountry: loadCountryDbSpy,
    });

    const dispose = mountNamesisApp(root);
    root.querySelector<HTMLButtonElement>("#btn-create-room")?.click();

    expect(roomPrefetchSpy).toHaveBeenCalledTimes(1);
    expect(constraintsPrefetchSpy).toHaveBeenCalledTimes(1);
    expect(botsPrefetchSpy).toHaveBeenCalledTimes(1);
    expect(scoringPrefetchSpy).toHaveBeenCalledTimes(1);
    expect(lobbyPrefetchSpy).toHaveBeenCalledTimes(1);
    expect(hostTransportPrefetchSpy).toHaveBeenCalledTimes(1);
    expect(hostBridgePrefetchSpy).toHaveBeenCalledTimes(1);
    expect(peerPrefetchSpy).toHaveBeenCalledTimes(1);
    expect(dbLoadSpy).toHaveBeenCalledTimes(1);

    await flushMicrotasks();
    expect(loadCountryDbSpy).toHaveBeenCalledWith("IL");

    dispose();
  });

  it("dispatches Join Party transport, screen, engine, and peerjs chunks while sessionControllerLoader is pending", () => {
    const deferredController = createDeferred<typeof sessionController>();
    vi.spyOn(sessionControllerLoader, "load").mockReturnValue(deferredController.promise);
    const clientTransportPrefetchSpy = vi
      .spyOn(clientTransportLoader, "prefetch")
      .mockImplementation(() => {});
    const hostBridgePrefetchSpy = vi
      .spyOn(hostTransportBridgeLoader, "prefetch")
      .mockImplementation(() => {});
    const lobbyPrefetchSpy = vi.spyOn(lobbyScreenLoader, "prefetch").mockImplementation(() => {});
    const roomPrefetchSpy = vi.spyOn(roomEngineLoader, "prefetch").mockImplementation(() => {});
    const peerPrefetchSpy = vi.spyOn(peerJsLoader, "prefetch").mockImplementation(() => {});

    const dispose = mountNamesisApp(root);
    const roomInput = root.querySelector<HTMLInputElement>("#inp-room");
    const nickInput = root.querySelector<HTMLInputElement>("#inp-nick");
    expect(roomInput).not.toBeNull();
    expect(nickInput).not.toBeNull();
    if (roomInput) {
      roomInput.value = "ABCD";
      roomInput.dispatchEvent(new Event("input", { bubbles: true }));
    }
    if (nickInput) {
      nickInput.value = "דנה";
      nickInput.dispatchEvent(new Event("input", { bubbles: true }));
    }
    root.querySelector<HTMLButtonElement>("#btn-join-room")?.click();

    expect(clientTransportPrefetchSpy).toHaveBeenCalledTimes(1);
    expect(hostBridgePrefetchSpy).toHaveBeenCalledTimes(1);
    expect(lobbyPrefetchSpy).toHaveBeenCalledTimes(1);
    expect(roomPrefetchSpy).toHaveBeenCalledTimes(1);
    expect(peerPrefetchSpy).toHaveBeenCalledTimes(1);

    dispose();
  });

  it("warms sessionController, clientTransport, hostTransportBridge, and peerjs on ?room= deep-link mount only when online and Save-Data is off", () => {
    const sessionPrefetchSpy = vi
      .spyOn(sessionControllerLoader, "prefetch")
      .mockImplementation(() => {});
    const clientTransportPrefetchSpy = vi
      .spyOn(clientTransportLoader, "prefetch")
      .mockImplementation(() => {});
    const hostBridgePrefetchSpy = vi
      .spyOn(hostTransportBridgeLoader, "prefetch")
      .mockImplementation(() => {});
    const peerPrefetchSpy = vi.spyOn(peerJsLoader, "prefetch").mockImplementation(() => {});

    // Online + Save-Data off + ?room=ABCD => warms all 4
    window.history.replaceState({}, "", "/?room=ABCD");
    const disposeOnline = mountNamesisApp(root);
    expect(sessionPrefetchSpy).toHaveBeenCalledTimes(1);
    expect(clientTransportPrefetchSpy).toHaveBeenCalledTimes(1);
    expect(hostBridgePrefetchSpy).toHaveBeenCalledTimes(1);
    expect(peerPrefetchSpy).toHaveBeenCalledTimes(1);
    disposeOnline();

    sessionPrefetchSpy.mockClear();
    clientTransportPrefetchSpy.mockClear();
    hostBridgePrefetchSpy.mockClear();
    peerPrefetchSpy.mockClear();

    // Offline => skips warming
    const ownOnlineDescriptor = Object.getOwnPropertyDescriptor(navigator, "onLine");
    Object.defineProperty(navigator, "onLine", { configurable: true, value: false });
    try {
      const disposeOffline = mountNamesisApp(root);
      expect(sessionPrefetchSpy).not.toHaveBeenCalled();
      expect(clientTransportPrefetchSpy).not.toHaveBeenCalled();
      expect(hostBridgePrefetchSpy).not.toHaveBeenCalled();
      expect(peerPrefetchSpy).not.toHaveBeenCalled();
      disposeOffline();
    } finally {
      if (ownOnlineDescriptor) {
        Object.defineProperty(navigator, "onLine", ownOnlineDescriptor);
      } else {
        delete (navigator as unknown as { onLine?: boolean }).onLine;
      }
    }

    // Save-Data enabled => skips warming
    const connectionDescriptor = Object.getOwnPropertyDescriptor(navigator, "connection");
    Object.defineProperty(navigator, "connection", {
      configurable: true,
      value: { saveData: true },
    });
    try {
      const disposeSaveData = mountNamesisApp(root);
      expect(sessionPrefetchSpy).not.toHaveBeenCalled();
      expect(clientTransportPrefetchSpy).not.toHaveBeenCalled();
      expect(hostBridgePrefetchSpy).not.toHaveBeenCalled();
      expect(peerPrefetchSpy).not.toHaveBeenCalled();
      disposeSaveData();
    } finally {
      if (connectionDescriptor) {
        Object.defineProperty(navigator, "connection", connectionDescriptor);
      } else {
        delete (navigator as Navigator & { connection?: unknown }).connection;
      }
    }
  });

  it("calls prefetchPeerConstructor alongside lobbyScreenLoader and roomEngineLoader in joinExistingRoom", () => {
    sessionControllerLoader.register(sessionController);
    const deferredClientTransport = createDeferred<typeof clientTransport>();
    const deferredBridge = createDeferred<typeof hostTransportBridge>();
    vi.spyOn(clientTransportLoader, "load").mockReturnValue(deferredClientTransport.promise);
    vi.spyOn(hostTransportBridgeLoader, "load").mockReturnValue(deferredBridge.promise);
    const lobbyPrefetchSpy = vi.spyOn(lobbyScreenLoader, "prefetch").mockImplementation(() => {});
    const roomPrefetchSpy = vi.spyOn(roomEngineLoader, "prefetch").mockImplementation(() => {});
    const peerPrefetchSpy = vi
      .spyOn(protocol, "prefetchPeerConstructor")
      .mockImplementation(() => {});

    const dispose = mountNamesisApp(root);
    const roomInput = root.querySelector<HTMLInputElement>("#inp-room");
    const nickInput = root.querySelector<HTMLInputElement>("#inp-nick");
    if (roomInput) {
      roomInput.value = "JOIN1";
      roomInput.dispatchEvent(new Event("input", { bubbles: true }));
    }
    if (nickInput) {
      nickInput.value = "נועם";
      nickInput.dispatchEvent(new Event("input", { bubbles: true }));
    }
    root.querySelector<HTMLButtonElement>("#btn-join-room")?.click();

    expect(lobbyPrefetchSpy).toHaveBeenCalledTimes(1);
    expect(roomPrefetchSpy).toHaveBeenCalledTimes(1);
    expect(peerPrefetchSpy).toHaveBeenCalledTimes(1);

    dispose();
  });

  it("prefetches countdownScreenLoader and inputScreenLoader in proceedCreateHostSession for Daily Challenge", () => {
    sessionControllerLoader.register(sessionController);
    dailyChallengeBannerLoaderRegister();
    const deferredRoomEngine = createDeferred<typeof roomEngine>();
    const deferredConstraints = createDeferred<typeof constraints>();
    const deferredDaily = createDeferred<typeof dailyEngine>();
    vi.spyOn(roomEngineLoader, "load").mockReturnValue(deferredRoomEngine.promise);
    vi.spyOn(constraintsLoader, "load").mockReturnValue(deferredConstraints.promise);
    vi.spyOn(dailyEngineLoader, "load").mockReturnValue(deferredDaily.promise);
    const countdownPrefetchSpy = vi
      .spyOn(countdownScreenLoader, "prefetch")
      .mockImplementation(() => {});
    const inputPrefetchSpy = vi.spyOn(inputScreenLoader, "prefetch").mockImplementation(() => {});

    const dispose = mountNamesisApp(root);
    root.querySelector<HTMLButtonElement>("#btn-daily-challenge")?.click();

    expect(countdownPrefetchSpy).toHaveBeenCalledTimes(1);
    expect(inputPrefetchSpy).toHaveBeenCalledTimes(1);

    dispose();
  });
});

function dailyChallengeBannerLoaderRegister(): void {
  registerLoadedDeferredModules({
    dailyChallengeBanner,
  });
}
