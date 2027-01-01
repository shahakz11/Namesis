import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getLoadedNamesDb } from "@/data/namesMeta";
import * as botsModule from "@/engine/bots";
import { loadNameDatabaseForCountry } from "@/engine/database";
import { createRoomState } from "@/engine/room";
import { getLocale, resetI18nForTests, setLocale, t } from "@/i18n";
import { createClientTransport } from "@/network/clientTransport";
import { createHostTransport } from "@/network/hostTransport";
import { saveHostSession } from "@/network/matchRecorder";
import { markHowToPlaySeen } from "@/network/storage/preferences";
import { clearPlayerSession, savePlayerSession } from "@/network/storage/sessions";
import { type DiagnosticRecord, registerDiagnosticSink } from "@/telemetry/diagnostics";
import type { RoomState, RoundResult } from "@/types";
import { installUiTestLifecycle, makePlayer } from "../../tests/helpers/uiTestHarness";
import { mountNamesisApp } from "./app";
import { botsLoader } from "./loaders/engineLoaders";
import { createHomeScreen } from "./screens/home";
import { createInputScreen } from "./screens/input";
import { createLobbyScreen } from "./screens/lobby";
import { createPodiumScreen } from "./screens/podium";

vi.mock("../data/nameInsights", async () => {
  const { createNameInsightsMockModule } = await import("../../tests/helpers/uiTestHarness");
  return createNameInsightsMockModule();
});

vi.mock("@/data/namesMeta", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/data/namesMeta")>();
  return {
    ...actual,
    getLoadedNamesDb: vi.fn(actual.getLoadedNamesDb),
  };
});

vi.mock("@/engine/database", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/engine/database")>();
  return {
    ...actual,
    createNameDatabase: vi.fn(actual.createNameDatabase),
    loadDefaultNameDatabase: vi.fn(actual.loadDefaultNameDatabase),
    loadNameDatabaseForCountry: vi.fn(actual.loadNameDatabaseForCountry),
  };
});

vi.mock("@/i18n", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/i18n")>();
  return {
    ...actual,
    setLocale: vi.fn(actual.setLocale),
  };
});

vi.mock("@/network/hostTransport", async () => {
  const { createHostTransportMockModule } = await import("../../tests/helpers/uiTestHarness");
  return createHostTransportMockModule();
});

vi.mock("@/network/clientTransport", async () => {
  const { createClientTransportMockModule } = await import("../../tests/helpers/uiTestHarness");
  return createClientTransportMockModule();
});

installUiTestLifecycle();

describe("RTL bidi isolation, Hebrew singular counts, and mobile nickname placeholder", () => {
  let root: HTMLElement;

  beforeEach(() => {
    root = document.createElement("div");
    document.body.replaceChildren(root);
    localStorage.clear();
    sessionStorage.clear();
    markHowToPlaySeen();
    window.history.replaceState({}, "", "/");
  });

  afterEach(() => {
    root.remove();
    localStorage.clear();
    sessionStorage.clear();
  });

  it("isolates podium recap +N points and mixed-script winner nicknames, uses text-start, and formats singular highlight counts", () => {
    const room = createRoomState("RTL01", { hostPlays: true, roundsCount: 3 });
    room.phase = "podium";
    room.round = 3;
    room.players = {
      p1: makePlayer({ id: "p1", nickname: "נועה", isHost: true, score: 100 }),
      p2: makePlayer({ id: "p2", nickname: "Alex", score: 100 }),
      p3: makePlayer({ id: "p3", nickname: "דניאל", score: 0 }),
    };
    room.roundConstraints = { 1: "none" };
    room.roundResults = {
      1: [
        {
          playerId: "p1",
          nickname: "נועה",
          submittedName: "אביגיל",
          canonicalName: "אביגיל",
          count: 85,
          status: "valid",
          rank: 1,
          points: 100,
          basePoints: 100,
          rarityBonus: 0,
          rarityTier: "very_rare",
          rarityPct: 0.001,
          source: "local_db",
        },
        {
          playerId: "p2",
          nickname: "Alex",
          submittedName: "נועם",
          canonicalName: "נועם",
          count: 85,
          status: "valid",
          rank: 1,
          points: 100,
          basePoints: 100,
          rarityBonus: 0,
          rarityTier: "very_rare",
          rarityPct: 0.001,
          source: "local_db",
        },
        {
          playerId: "p3",
          nickname: "דניאל",
          submittedName: "אופיר",
          canonicalName: "אופיר",
          count: 450,
          status: "duplicate",
          rank: null,
          points: 0,
          basePoints: 0,
          rarityBonus: 0,
          rarityTier: "rare",
          rarityPct: 0.01,
          source: "local_db",
        },
      ],
    };
    room.rarestOverall = {
      name: "אביגיל",
      count: 85,
      playerId: "p1",
      nickname: "נועה",
      round: 1,
    };
    room.totalDuplicateCollisions = 1;
    room.mostConsistentPlayer = {
      playerId: "p1",
      nickname: "נועה",
      validRounds: 1,
      firstPlaceCount: 1,
      bestRarityCount: 85,
    };

    const podium = createPodiumScreen(room, "host", "p1", "https://namesis.app", {
      onPlayAgain: vi.fn(),
      onReturnHome: vi.fn(),
      onNotify: vi.fn(),
      onPlayCue: vi.fn(),
    });
    root.appendChild(podium.element);

    // 1. Trigger uses logical text-start (no physical text-right) and wraps each winner in <bdi>
    const trigger = podium.element.querySelector<HTMLButtonElement>("#recap-round-trigger-1")!;
    expect(trigger.className).toContain("text-start");
    expect(trigger.className).not.toContain("text-right");

    const winnerBdis = Array.from(trigger.querySelectorAll("strong > bdi")).map(
      (node) => node.textContent,
    );
    expect(winnerBdis).toEqual(["נועה", "Alex"]);
    expect(trigger.querySelector("strong")?.textContent).toBe("נועה, Alex");

    // 2. Expanded recap rows wrap positive +N points in <bdi dir="ltr"> and render 0 points without +
    trigger.click();
    const p1Row = podium.element.querySelector<HTMLElement>('[data-recap-player-id="p1"]')!;
    const p1PointsBdi = p1Row.querySelector<HTMLElement>('bdi[dir="ltr"]');
    expect(p1PointsBdi).not.toBeNull();
    expect(p1PointsBdi?.textContent).toBe("+100");
    expect(p1PointsBdi?.parentElement?.textContent).toBe("+100 נק׳");

    const p3Row = podium.element.querySelector<HTMLElement>('[data-recap-player-id="p3"]')!;
    expect(p3Row.querySelector('bdi[dir="ltr"]')).toBeNull();
    expect(p3Row.textContent).toContain("0 נק׳");
    expect(p3Row.textContent).not.toContain("+0");

    // 3. Highlight cards format singular counts accurately
    const highlightsText = podium.element.querySelector('[aria-label="שיאי המשחק"]')?.textContent;
    expect(highlightsText).toContain("התנגשות אחת");
    expect(highlightsText).not.toContain("1 התנגשויות");
    expect(highlightsText).toContain("סיבוב תקף אחד • ניצחון אחד");
    expect(highlightsText).not.toContain("1 סיבובים תקפים");
    expect(highlightsText).not.toContain("1 ניצחונות");

    // 4. Zero wins formats as "0 ניצחונות" (plural noun)
    const zeroWinsRoom: RoomState = {
      ...room,
      totalDuplicateCollisions: 2,
      mostConsistentPlayer: {
        playerId: "p1",
        nickname: "נועה",
        validRounds: 2,
        firstPlaceCount: 0,
        bestRarityCount: 85,
      },
    };
    const podiumPlural = createPodiumScreen(zeroWinsRoom, "host", "p1", "https://namesis.app", {
      onPlayAgain: vi.fn(),
      onReturnHome: vi.fn(),
      onNotify: vi.fn(),
      onPlayCue: vi.fn(),
    });
    const pluralHighlightsText = podiumPlural.element.querySelector(
      '[aria-label="שיאי המשחק"]',
    )?.textContent;
    expect(pluralHighlightsText).toContain("2 התנגשויות");
    expect(pluralHighlightsText).toContain("2 סיבובים תקפים • 0 ניצחונות");

    podium.dispose?.();
    podiumPlural.dispose?.();
  });

  it("uses concise #inp-nick placeholder with label length hint, isolates host resume room code, and formats singular player count", () => {
    const home = createHomeScreen(
      {
        initialRoomCode: "",
        initialNickname: "",
        isDeepLinked: false,
        isJoining: false,
        errorMessage: "",
        resumeHostSession: {
          roomCode: "K7P2M",
          phase: "lobby",
          round: 1,
          roundsCount: 5,
          playerCount: 1,
        },
      },
      {
        onSoloQuickPlay: vi.fn(),
        onCreateHostRoom: vi.fn(),
        onJoinRoom: vi.fn(),
        onClearDeepLink: vi.fn(),
        onResumeHostSession: vi.fn(),
      },
    );
    root.appendChild(home.element);

    // 1. Concise placeholder + length hint moved into label
    const nickInput = home.element.querySelector<HTMLInputElement>("#inp-nick")!;
    const nickLabel = home.element.querySelector<HTMLLabelElement>('label[for="inp-nick"]')!;
    expect(nickInput.placeholder).toBe("הכינוי שלך");
    expect(nickLabel.textContent).toContain("כינוי במשחק");
    expect(nickLabel.textContent).toContain("(2–18 תווים)");

    // 2. Host resume banner wraps ASCII roomCode in <bdi dir="ltr"> and renders singular "שחקן אחד"
    const hostBanner = home.element.querySelector<HTMLElement>("#resume-host-session-banner")!;
    const roomCodeBdi = hostBanner.querySelector<HTMLElement>('p bdi[dir="ltr"]');
    expect(roomCodeBdi).not.toBeNull();
    expect(roomCodeBdi?.textContent).toBe("K7P2M");
    expect(hostBanner.textContent).toContain("שחקן אחד");
    expect(hostBanner.textContent).not.toContain("1 שחקנים");

    // 3. Plural player count still renders "3 שחקנים"
    const homePlural = createHomeScreen(
      {
        initialRoomCode: "",
        initialNickname: "",
        isDeepLinked: false,
        isJoining: false,
        errorMessage: "",
        resumeHostSession: {
          roomCode: "K7P2M",
          phase: "lobby",
          round: 1,
          roundsCount: 5,
          playerCount: 3,
        },
      },
      {
        onSoloQuickPlay: vi.fn(),
        onCreateHostRoom: vi.fn(),
        onJoinRoom: vi.fn(),
        onClearDeepLink: vi.fn(),
      },
    );
    expect(homePlural.element.querySelector("#resume-host-session-banner")?.textContent).toContain(
      "3 שחקנים",
    );
  });

  it("uses text-start in lobby and announces singular bot counts in solo mode", () => {
    const dispose = mountNamesisApp(root);
    const rootAnnouncer = root.querySelector<HTMLElement>('[data-namesis-announcer-scope="root"]')!;
    const getPoliteText = (): string =>
      Array.from(rootAnnouncer.querySelectorAll<HTMLElement>('[data-namesis-live-region="polite"]'))
        .map((n) => n.textContent ?? "")
        .join("");

    const room = createRoomState("SOL01", { hostPlays: true });
    room.players = {
      p1: makePlayer({ id: "p1", nickname: "יעל", isHost: true }),
    };

    const lobby = createLobbyScreen(
      room,
      "host",
      "p1",
      "ready",
      "https://namesis.app",
      "יעל",
      {
        onUpdateSettings: vi.fn(),
        onToggleHostPlays: vi.fn(),
        onHostNicknameChange: vi.fn(),
        onUpdateAvatar: vi.fn(),
        onAddBot: vi.fn(),
        onKickPlayer: vi.fn(),
        onStartGame: vi.fn(),
        onSwitchToParty: vi.fn(),
        onNotify: vi.fn(),
      },
      { soloMode: true },
    );
    root.querySelector("#main-content")!.replaceChildren(lobby.element);

    // 1. Logical text-start (no physical text-right) on mode preview box and switch-to-party CTA
    const modePreviewBox = lobby.element.querySelector<HTMLElement>("#mode-preview-box")!;
    expect(modePreviewBox.className).toContain("text-start");
    expect(modePreviewBox.className).not.toContain("text-right");

    const switchBtn = lobby.element.querySelector<HTMLButtonElement>("#btn-switch-to-party")!;
    expect(switchBtn.className).toContain("text-start");
    expect(switchBtn.className).not.toContain("text-right");
    expect(switchBtn.querySelector(".text-right")).toBeNull();

    // 2. Adding 1st bot announces singular "בוט אחד"
    room.players["b1"] = makePlayer({ id: "b1", nickname: "בוט 1", isBot: true });
    lobby.patch(room, "ready");
    expect(getPoliteText()).toBe("נוסף בוט (בוט אחד)");

    // 3. Adding 2nd bot announces plural "2 בוטים"
    room.players["b2"] = makePlayer({ id: "b2", nickname: "בוט 2", isBot: true });
    lobby.patch(room, "ready");
    expect(getPoliteText()).toBe("נוסף בוט (2 בוטים)");

    // 4. Removing 2nd bot returns to singular "בוט אחד"
    delete room.players["b2"];
    lobby.patch(room, "ready");
    expect(getPoliteText()).toBe("בוט הוסר (בוט אחד)");

    // 5. Removing last bot announces "0 בוטים"
    delete room.players["b1"];
    lobby.patch(room, "ready");
    expect(getPoliteText()).toBe("בוט הוסר (0 בוטים)");

    lobby.dispose();
    dispose();
  });
});

describe("Wire reasonCode, transport errors, scoring recovery banner & fallback nicknames i18n", () => {
  afterEach(() => {
    resetI18nForTests();
    vi.restoreAllMocks();
  });

  it("localizes JOIN_ACK reasonCode, KICKED reasonCode, and transport/host errors in English even when wire fallback text is Hebrew", async () => {
    await setLocale("en", { persist: false });
    const root = document.createElement("div");
    document.body.appendChild(root);

    type ClientCbs = Parameters<typeof createClientTransport>[0];
    let capturedCallbacks: ClientCbs | null = null;
    vi.mocked(createClientTransport).mockImplementation((cbs) => {
      capturedCallbacks = cbs;
      return {
        get status() {
          return "ready" as const;
        },
        get isLocalTab() {
          return false;
        },
        get reconnectState() {
          return { state: "idle" as const, attempt: 0, maxAttempts: 3, reason: null };
        },
        connect: vi.fn(),
        reconnect: vi.fn(() => true),
        submitGuess: vi.fn(() => Promise.resolve(true)),
        leave: vi.fn(),
        dispose: vi.fn(),
      };
    });

    const dispose = mountNamesisApp(root);

    try {
      const roomInput = root.querySelector<HTMLInputElement>("#inp-room")!;
      const nickInput = root.querySelector<HTMLInputElement>("#inp-nick")!;
      const form = roomInput.closest("form")!;
      roomInput.value = "MIX01";
      nickInput.value = "Alex";
      form.dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));
      expect(capturedCallbacks).not.toBeNull();

      // 1. ROOM_LOCKED with Hebrew wire fallback renders in English
      capturedCallbacks!.onJoinAck({
        type: "JOIN_ACK",
        playerId: "p_en",
        accepted: false,
        reasonCode: "ROOM_LOCKED",
        reason: "החדר נעול להצטרפות שחקנים — אפשר לצפות במשחק בזמן אמת.",
        canSpectate: true,
      });
      const homeErrText = root.querySelector<HTMLElement>("#home-error-text")?.textContent ?? "";
      expect(homeErrText).toBe(t("wj.ROOM_LOCKED_SPEC"));
      expect(homeErrText).not.toMatch(/[\u0590-\u05FF]/);

      // 2. PEER_UNAVAILABLE client transport error renders in English
      capturedCallbacks!.onError("PEER_UNAVAILABLE", "Peer not found");
      expect(root.querySelector<HTMLElement>("#home-error-text")?.textContent).toBe(
        t("we.PEER_UNAVAILABLE"),
      );

      // 3. Connect into lobby and verify KICKED reasonCode + host ERROR code localize in English
      const lobbyRoom = createRoomState("MIX01");
      lobbyRoom.phase = "lobby";
      lobbyRoom.players["p_en"] = makePlayer({ id: "p_en", nickname: "Alex" });
      capturedCallbacks!.onJoinAck({
        type: "JOIN_ACK",
        playerId: "p_en",
        accepted: true,
        role: "player",
        assignedNickname: "Alex",
        room: lobbyRoom,
      });

      capturedCallbacks!.onError("AVATAR_LOBBY_ONLY", "Avatar can only be changed in lobby");
      const toastEl = document.querySelector<HTMLElement>("#toast-banner");
      expect(toastEl?.textContent).toContain(t("we.AVATAR_LOBBY_ONLY"));

      capturedCallbacks!.onKicked("המארח הסיר אותך מהחדר", "HOST_KICKED");
      expect(toastEl?.textContent).toContain(t("wk.host"));
      expect(toastEl?.textContent).not.toMatch(/[\u0590-\u05FF]/);
    } finally {
      dispose();
      root.remove();
    }
  });

  it("triggers fresh-join fallback on reasonCode === INVALID_REJOIN regardless of English or arbitrary reason text", async () => {
    await setLocale("en", { persist: false });
    savePlayerSession({
      roomCode: "RJN01",
      playerId: "p_old",
      nickname: "Alex",
      reconnectToken: "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4",
      savedAt: Date.now(),
    });

    const root = document.createElement("div");
    document.body.appendChild(root);

    type ClientCbs = Parameters<typeof createClientTransport>[0];
    const attempts: Array<{ cbs: ClientCbs; connect: ReturnType<typeof vi.fn> }> = [];
    vi.mocked(createClientTransport).mockImplementation((cbs) => {
      const connect = vi.fn();
      attempts.push({ cbs, connect });
      return {
        get status() {
          return "ready" as const;
        },
        get isLocalTab() {
          return false;
        },
        get reconnectState() {
          return { state: "idle" as const, attempt: 0, maxAttempts: 3, reason: null };
        },
        connect,
        reconnect: vi.fn(() => true),
        submitGuess: vi.fn(() => Promise.resolve(true)),
        leave: vi.fn(),
        dispose: vi.fn(),
      };
    });

    const dispose = mountNamesisApp(root);

    try {
      const roomInput = root.querySelector<HTMLInputElement>("#inp-room")!;
      const nickInput = root.querySelector<HTMLInputElement>("#inp-nick")!;
      const form = roomInput.closest("form")!;
      roomInput.value = "RJN01";
      nickInput.value = "Alex";
      form.dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));
      expect(attempts).toHaveLength(1);

      // Host sends structured INVALID_REJOIN with arbitrary non-Hebrew reason string
      attempts[0]!.cbs.onJoinAck({
        type: "JOIN_ACK",
        playerId: "p_old",
        accepted: false,
        reasonCode: "INVALID_REJOIN",
        reason: "Arbitrary text without any keyword",
      });

      // Must trigger fresh-join fallback immediately
      expect(attempts).toHaveLength(2);
      expect(attempts[1]!.connect.mock.calls[0]?.[3]).toBe(false);
    } finally {
      dispose();
      root.remove();
      clearPlayerSession();
    }
  });

  it("renders scoring failure recovery banners from room.scoringError.kind in English and Hebrew for both host and guest", async () => {
    for (const locale of ["en", "he"] as const) {
      await setLocale(locale, { persist: false });

      const baseRoom = createRoomState("SCR01");
      baseRoom.phase = "finalizing";
      baseRoom.round = 1;
      baseRoom.players["p_host"] = makePlayer({ id: "p_host", nickname: "Host", isHost: true });
      baseRoom.players["p_guest"] = makePlayer({ id: "p_guest", nickname: "Guest" });
      baseRoom.submissions[1] = {
        p_host: {
          playerId: "p_host",
          rawName: "Maya",
          normalizedName: "maya",
          submittedAt: Date.now(),
        },
        p_guest: {
          playerId: "p_guest",
          rawName: "Liam",
          normalizedName: "liam",
          submittedAt: Date.now(),
        },
      };
      // Wire message intentionally uses opposite language to prove UI derives copy from kind, not wire message
      baseRoom.scoringError = {
        kind: "db_load_failed",
        message: locale === "en" ? "שגיאה בטעינת מאגר השמות" : "Failed to load DB",
        occurredAt: Date.now(),
      };

      const hostView = createInputScreen(baseRoom, "host", "p_host", {
        onSubmitGuess: vi.fn(() => true),
        onFinishRoundEarly: vi.fn(),
        onKickPlayer: vi.fn(),
        onRetryScoring: vi.fn(),
        onSkipRound: vi.fn(),
      });
      const hostBanner = hostView.element.querySelector<HTMLElement>("#scoring-error-banner")!;
      expect(hostBanner.hidden).toBe(false);
      expect(hostBanner.textContent).toContain(t("se.head"));
      expect(hostBanner.textContent).toContain(t("se.db"));
      expect(hostBanner.textContent).toContain(t("se.retry"));
      if (locale === "en") {
        expect(hostBanner.textContent).not.toMatch(/[\u0590-\u05FF]/);
      }

      const guestView = createInputScreen(
        {
          ...baseRoom,
          scoringError: {
            kind: "scoring_failed",
            message: locale === "en" ? "שגיאה בחישוב" : "Scoring crashed",
            occurredAt: Date.now(),
          },
        },
        "player",
        "p_guest",
        {
          onSubmitGuess: vi.fn(() => true),
          onFinishRoundEarly: vi.fn(),
          onKickPlayer: vi.fn(),
        },
      );
      const guestBanner = guestView.element.querySelector<HTMLElement>("#scoring-error-banner")!;
      expect(guestBanner.hidden).toBe(false);
      expect(guestBanner.textContent).toContain(t("se.gCalc"));
      if (locale === "en") {
        expect(guestBanner.textContent).not.toMatch(/[\u0590-\u05FF]/);
      }
    }
  });

  it("rolls back failed Daily Challenge launch on botsLoader.load() rejection and allows clean retry", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);

    const root = document.createElement("div");
    document.body.appendChild(root);
    botsLoader.reset();
    vi.spyOn(botsLoader, "prefetch").mockImplementation(() => {});
    const loadSpy = vi
      .spyOn(botsLoader, "load")
      .mockRejectedValueOnce(new Error("Bots chunk network error"))
      .mockResolvedValueOnce(botsModule);

    const dispose = mountNamesisApp(root);

    try {
      const dailyBtn = root.querySelector<HTMLButtonElement>("#btn-daily-challenge");
      expect(dailyBtn).not.toBeNull();
      dailyBtn!.click();

      for (let i = 0; i < 6; i += 1) {
        await Promise.resolve();
      }

      // Home stays mounted, session state rolled back, toast shown, no unhandled rejection
      expect(root.querySelector("#btn-daily-challenge")).not.toBeNull();
      expect(dispose.hasActiveUnpersistedSession()).toBe(false);
      const toastBanner = root.querySelector<HTMLElement>("#toast-banner")!;
      expect(toastBanner.classList.contains("opacity-100")).toBe(true);
      expect(toastBanner.textContent).toContain(t("app.botsLoadErr"));
      expect(unhandled).toHaveLength(0);
      expect(loadSpy).toHaveBeenCalledTimes(1);

      // Retrying Daily Challenge succeeds cleanly with a fresh load attempt
      root.querySelector<HTMLButtonElement>("#btn-daily-challenge")!.click();
      for (let i = 0; i < 6; i += 1) {
        await Promise.resolve();
      }
      expect(loadSpy).toHaveBeenCalledTimes(2);
      expect(dispose.hasActiveUnpersistedSession()).toBe(false);
      expect(root.querySelector("#btn-daily-challenge")).toBeNull();
      expect(unhandled).toHaveLength(0);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      dispose();
      root.remove();
      botsLoader.register(botsModule);
    }
  });

  it("keeps standard solo lobby mounted and shows localized toast when botsLoader.load() rejects", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);

    const root = document.createElement("div");
    document.body.appendChild(root);
    botsLoader.reset();
    vi.spyOn(botsLoader, "prefetch").mockImplementation(() => {});
    vi.spyOn(botsLoader, "load").mockRejectedValueOnce(new Error("Bots chunk offline"));

    const dispose = mountNamesisApp(root);

    try {
      root.querySelector<HTMLButtonElement>("#btn-solo-quick-play")!.click();
      for (let i = 0; i < 6; i += 1) {
        await Promise.resolve();
      }

      // Solo lobby remains mounted and active
      expect(root.querySelector("#btn-start-game")).not.toBeNull();
      expect(dispose.hasActiveUnpersistedSession()).toBe(true);
      const toastBanner = root.querySelector<HTMLElement>("#toast-banner")!;
      expect(toastBanner.classList.contains("opacity-100")).toBe(true);
      expect(toastBanner.textContent).toContain(t("app.botsLoadErr"));
      expect(unhandled).toHaveLength(0);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      dispose();
      root.remove();
      botsLoader.register(botsModule);
    }
  });

  it("guards addBotsToRoom and lobby country switch when botsLoader.load() rejects", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);

    const root = document.createElement("div");
    document.body.appendChild(root);
    const dispose = mountNamesisApp(root);

    try {
      // 1. Party room addBotsToRoom rejection
      root.querySelector<HTMLButtonElement>("#btn-create-room")!.click();
      expect(root.querySelector("#btn-add-bot")).not.toBeNull();

      botsLoader.reset();
      const loadSpy = vi
        .spyOn(botsLoader, "load")
        .mockRejectedValueOnce(new Error("Add bot chunk error"));
      root.querySelector<HTMLButtonElement>("#btn-add-bot")!.click();
      for (let i = 0; i < 6; i += 1) {
        await Promise.resolve();
      }

      const toastBanner = root.querySelector<HTMLElement>("#toast-banner")!;
      expect(toastBanner.classList.contains("opacity-100")).toBe(true);
      expect(toastBanner.textContent).toContain(t("app.botsLoadErr"));
      expect(unhandled).toHaveLength(0);

      // 2. Add a bot successfully, then reset botsLoader and reject on lobby country switch
      loadSpy.mockResolvedValueOnce(botsModule);
      root.querySelector<HTMLButtonElement>("#btn-add-bot")!.click();
      for (let i = 0; i < 6; i += 1) {
        await Promise.resolve();
      }

      botsLoader.reset();
      loadSpy.mockRejectedValueOnce(new Error("Country switch bots chunk error"));
      const usCountryBtn = root.querySelector<HTMLButtonElement>("#btn-lobby-country-US");
      expect(usCountryBtn).not.toBeNull();
      usCountryBtn!.click();
      for (let i = 0; i < 6; i += 1) {
        await Promise.resolve();
      }

      expect(toastBanner.classList.contains("opacity-100")).toBe(true);
      expect(toastBanner.textContent).toContain(t("app.botsLoadErr"));
      expect(root.querySelector("#btn-start-game")).not.toBeNull();
      expect(unhandled).toHaveLength(0);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      dispose();
      root.remove();
      botsLoader.register(botsModule);
    }
  });

  it("reports diagnostics for locale switch, lobby country bots/DB loads, and locale relocalization bots load rejections", async () => {
    window.history.replaceState({}, "", "/");
    localStorage.clear();
    const records: DiagnosticRecord[] = [];
    const unsubscribe = registerDiagnosticSink((record) => {
      records.push(record);
    });

    const root = document.createElement("div");
    document.body.appendChild(root);
    const dispose = mountNamesisApp(root);

    try {
      // 1. User language switcher click rejection -> reports i18n.locale_load and keeps locale unchanged
      expect(getLocale()).toBe("he");
      vi.mocked(setLocale).mockRejectedValueOnce(new TypeError("Failed to fetch locale chunk"));
      root.querySelector<HTMLButtonElement>("#btn-lang-switcher")!.click();
      for (let i = 0; i < 6; i += 1) {
        await Promise.resolve();
      }
      expect(getLocale()).toBe("he");
      expect(records).toContainEqual(
        expect.objectContaining({
          scope: "i18n.locale_load",
          metadata: expect.objectContaining({
            failureStage: "locale_switch",
            errorKind: "network",
          }),
        }),
      );

      // 2. Host lobby country switch -> both botsLoader.load() and ensureHostDb(US) reject
      root.querySelector<HTMLButtonElement>("#btn-create-room")!.click();
      root.querySelector<HTMLButtonElement>("#btn-add-bot")!.click();
      for (let i = 0; i < 4; i += 1) {
        await Promise.resolve();
      }

      records.length = 0;
      botsLoader.reset();
      const loadSpy = vi
        .spyOn(botsLoader, "load")
        .mockRejectedValueOnce(new Error("Country switch bots timeout"));
      vi.mocked(getLoadedNamesDb).mockReturnValueOnce(null);
      vi.mocked(loadNameDatabaseForCountry).mockRejectedValueOnce(
        new TypeError("Failed to fetch US names DB"),
      );

      root.querySelector<HTMLButtonElement>("#btn-lobby-country-US")!.click();
      for (let i = 0; i < 8; i += 1) {
        await Promise.resolve();
      }

      expect(records).toContainEqual(
        expect.objectContaining({
          scope: "ui.bots_load",
          metadata: expect.objectContaining({
            failureStage: "country_relocalize",
            country: "US",
            errorKind: "timeout",
          }),
        }),
      );
      expect(records).toContainEqual(
        expect.objectContaining({
          scope: "ui.db_preload",
          metadata: expect.objectContaining({
            failureStage: "country_change",
            country: "US",
            errorKind: "network",
          }),
        }),
      );

      // 3. Locale change relocalizing bots in host lobby -> botsLoader.load() rejects
      records.length = 0;
      botsLoader.reset();
      loadSpy.mockRejectedValueOnce(new Error("Locale relocalize bots timeout"));
      await setLocale("en", { persist: false });
      for (let i = 0; i < 8; i += 1) {
        await Promise.resolve();
      }

      expect(records).toContainEqual(
        expect.objectContaining({
          scope: "ui.bots_load",
          metadata: expect.objectContaining({
            failureStage: "locale_relocalize",
            errorKind: "timeout",
          }),
        }),
      );
    } finally {
      unsubscribe();
      dispose();
      root.remove();
      botsLoader.register(botsModule);
      resetI18nForTests();
      window.history.replaceState({}, "", "/");
      localStorage.clear();
    }
  });

  it("ignores stale botsLoader.load() rejections after leaving room or unmounting", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);

    let rejectFirstLoad!: (err: Error) => void;
    const pendingFirstLoad = new Promise<typeof botsModule>((_, reject) => {
      rejectFirstLoad = reject;
    });

    const root = document.createElement("div");
    document.body.appendChild(root);
    botsLoader.reset();
    vi.spyOn(botsLoader, "prefetch").mockImplementation(() => {});
    vi.spyOn(botsLoader, "load")
      .mockReturnValueOnce(pendingFirstLoad)
      .mockResolvedValueOnce(botsModule);

    const dispose = mountNamesisApp(root);

    try {
      // Launch Daily Challenge (starts pendingFirstLoad), then immediately start a new Solo session
      root.querySelector<HTMLButtonElement>("#btn-daily-challenge")!.click();
      root.querySelector<HTMLButtonElement>("#btn-solo-quick-play")!.click();
      for (let i = 0; i < 6; i += 1) {
        await Promise.resolve();
      }
      expect(root.querySelector("#btn-start-game")).not.toBeNull();
      expect(dispose.hasActiveUnpersistedSession()).toBe(true);

      // Now reject the stale first Daily Challenge load — must not roll back the new Solo room or toast
      rejectFirstLoad(new Error("Stale bots chunk error"));
      for (let i = 0; i < 6; i += 1) {
        await Promise.resolve();
      }

      expect(root.querySelector("#btn-start-game")).not.toBeNull();
      expect(dispose.hasActiveUnpersistedSession()).toBe(true);
      const toastBanner = root.querySelector<HTMLElement>("#toast-banner")!;
      expect(toastBanner.textContent).not.toContain(t("app.botsLoadErr"));
      expect(unhandled).toHaveLength(0);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      dispose();
      root.remove();
      botsLoader.register(botsModule);
    }
  });
});

describe("Propagate relocalized nicknames into result and highlight records on live locale switch", () => {
  let root: HTMLDivElement;

  const makeLocaleSwitchRoom = (
    phase: "results" | "podium",
    initialLocale: "he" | "en",
  ): RoomState => {
    const code = phase === "results" ? "RLR01" : "RLP01";
    const hostId = `host_${code}`;
    const bot1Id = "bot_slot_0";
    const bot2Id = "bot_slot_1";
    const departedId = "p_departed";

    const hostNick = initialLocale === "he" ? "מארח" : "Host";
    const bot1Nick = initialLocale === "he" ? "יעל (בוט)" : "Maya (Bot)";
    const bot2Nick = initialLocale === "he" ? "תומר (בוט)" : "Noah (Bot)";
    const departedNick = "שחקן שעזב";

    const base = createRoomState(code, {
      roundsCount: 3,
      roundDurationSec: 30,
      hostPlays: true,
      country: "IL",
      resultsAutoAdvanceSec: 0,
    });
    base.phase = phase;
    base.round = phase === "results" ? 1 : 2;
    base.roundToken = phase === "results" ? 1 : 2;
    base.constraint = "none";
    base.usedConstraints = ["none"];
    base.roundConstraints = phase === "results" ? { 1: "none" } : { 1: "none", 2: "none" };
    base.players = {
      [hostId]: makePlayer({
        id: hostId,
        nickname: hostNick,
        isHost: true,
        score: phase === "podium" ? 215 : 110,
        validRounds: phase === "podium" ? 2 : 1,
        firstPlaceCount: 1,
        bestRarityCount: 12,
      }),
      [bot1Id]: makePlayer({
        id: bot1Id,
        nickname: bot1Nick,
        isBot: true,
        botDifficulty: "hard",
        avatarEmoji: "🦊",
        avatarColor: "orange",
        score: phase === "podium" ? 190 : 85,
        validRounds: phase === "podium" ? 2 : 1,
        firstPlaceCount: phase === "podium" ? 1 : 0,
        bestRarityCount: 18,
      }),
      [bot2Id]: makePlayer({
        id: bot2Id,
        nickname: bot2Nick,
        isBot: true,
        botDifficulty: "medium",
        avatarEmoji: "🦉",
        avatarColor: "sky",
        score: phase === "podium" ? 120 : 60,
        validRounds: phase === "podium" ? 2 : 1,
        firstPlaceCount: 0,
        bestRarityCount: 39800,
      }),
    };

    const round1: RoundResult[] = [
      {
        playerId: hostId,
        nickname: hostNick,
        submittedName: "צוף",
        canonicalName: "צוף",
        count: 12,
        status: "valid",
        rank: 1,
        basePoints: 100,
        rarityBonus: 20,
        points: 120,
        rarityTier: "legendary",
        rarityPct: 98,
        source: "local_db",
      },
      {
        playerId: bot1Id,
        nickname: bot1Nick,
        submittedName: "דוד",
        canonicalName: "דוד",
        count: 45120,
        status: "duplicate",
        rank: null,
        basePoints: 0,
        rarityBonus: 0,
        points: 0,
        rarityTier: null,
        rarityPct: 0,
        source: "local_db",
      },
      {
        playerId: bot2Id,
        nickname: bot2Nick,
        submittedName: "דוד",
        canonicalName: "דוד",
        count: 45120,
        status: "duplicate",
        rank: null,
        basePoints: 0,
        rarityBonus: 0,
        points: 0,
        rarityTier: null,
        rarityPct: 0,
        source: "local_db",
      },
      {
        playerId: departedId,
        nickname: departedNick,
        submittedName: "אורי",
        canonicalName: "אורי",
        count: 18200,
        status: "valid",
        rank: 2,
        basePoints: 75,
        rarityBonus: 0,
        points: 75,
        rarityTier: "familiar",
        rarityPct: 35,
        source: "local_db",
      },
    ];

    const round2: RoundResult[] = [
      {
        playerId: bot1Id,
        nickname: bot1Nick,
        submittedName: "נבו",
        canonicalName: "נבו",
        count: 18,
        status: "valid",
        rank: 1,
        basePoints: 100,
        rarityBonus: 20,
        points: 120,
        rarityTier: "legendary",
        rarityPct: 99,
        source: "local_db",
      },
      {
        playerId: hostId,
        nickname: hostNick,
        submittedName: "אלמוג",
        canonicalName: "אלמוג",
        count: 1540,
        status: "valid",
        rank: 2,
        basePoints: 75,
        rarityBonus: 0,
        points: 75,
        rarityTier: "rare",
        rarityPct: 72,
        source: "local_db",
      },
      {
        playerId: bot2Id,
        nickname: bot2Nick,
        submittedName: "נועה",
        canonicalName: "נועה",
        count: 39800,
        status: "valid",
        rank: 3,
        basePoints: 50,
        rarityBonus: 0,
        points: 50,
        rarityTier: "mainstream",
        rarityPct: 12,
        source: "local_db",
      },
    ];

    base.roundResults = phase === "results" ? { 1: round1 } : { 1: round1, 2: round2 };
    base.rarestOverall =
      phase === "podium"
        ? { name: "נבו", count: 18, playerId: bot1Id, nickname: bot1Nick, round: 2 }
        : { name: "צוף", count: 12, playerId: hostId, nickname: hostNick, round: 1 };
    base.mostCommonOverall = {
      name: "נועה",
      count: 39800,
      playerId: bot2Id,
      nickname: bot2Nick,
      round: 2,
    };
    base.mostConsistentPlayer = {
      playerId: hostId,
      nickname: hostNick,
      validRounds: 2,
      firstPlaceCount: 1,
      bestRarityCount: 12,
    };
    base.totalDuplicateCollisions = 1;
    return base;
  };

  beforeEach(() => {
    localStorage.clear();
    resetI18nForTests();
    root = document.createElement("div");
    document.body.appendChild(root);
    botsLoader.register(botsModule);
  });

  afterEach(() => {
    botsLoader.register(botsModule);
    resetI18nForTests();
    vi.restoreAllMocks();
    root.remove();
  });

  it("propagates relocalized host and bot nicknames on Results across Hebrew-to-English and English-to-Hebrew switches while preserving departed players", async () => {
    const savedRoom = makeLocaleSwitchRoom("results", "he");
    saveHostSession({
      roomCode: savedRoom.code,
      relayHostToken: "tok_rlr01",
      hostNickname: "מארח",
      localPlayerId: `host_${savedRoom.code}`,
      room: savedRoom,
      savedAt: Date.now(),
    });

    const dispose = mountNamesisApp(root);
    try {
      const resumeBtn = root.querySelector<HTMLButtonElement>("#btn-resume-host-session");
      expect(resumeBtn).not.toBeNull();
      resumeBtn!.click();

      await vi.waitFor(() => {
        expect(root.querySelector("#btn-next-round")).not.toBeNull();
      });

      // Switch Hebrew -> English
      await setLocale("en", { persist: false });

      await vi.waitFor(() => {
        const text = root.textContent ?? "";
        expect(text).toContain("Host");
        expect(text).toContain("Maya (Bot)");
        expect(text).toContain("Noah (Bot)");
      });

      const enText = root.textContent ?? "";
      // Cards, duplicate callout, ultra-rare banner, and standings should have no stale Hebrew default/bot nicknames
      expect(enText).not.toContain("מארח");
      expect(enText).not.toContain("יעל (בוט)");
      expect(enText).not.toContain("תומר (בוט)");
      // Departed player nickname must be preserved
      expect(enText).toContain("שחקן שעזב");

      const hostTransport = vi.mocked(createHostTransport).mock.results.at(-1)?.value as
        | { broadcast: ReturnType<typeof vi.fn> }
        | undefined;
      const lastBroadcastEn = hostTransport?.broadcast.mock.calls.at(-1)?.[0] as
        | RoomState
        | undefined;
      expect(
        lastBroadcastEn?.roundResults[1]?.find((r) => r.playerId === "host_RLR01")?.nickname,
      ).toBe("Host");
      expect(
        lastBroadcastEn?.roundResults[1]?.find((r) => r.playerId === "bot_slot_0")?.nickname,
      ).toBe("Maya (Bot)");
      expect(
        lastBroadcastEn?.roundResults[1]?.find((r) => r.playerId === "bot_slot_1")?.nickname,
      ).toBe("Noah (Bot)");
      expect(
        lastBroadcastEn?.roundResults[1]?.find((r) => r.playerId === "p_departed")?.nickname,
      ).toBe("שחקן שעזב");

      // Switch back English -> Hebrew
      await setLocale("he", { persist: false });

      await vi.waitFor(() => {
        const text = root.textContent ?? "";
        expect(text).toContain("מארח");
        expect(text).toContain("יעל (בוט)");
        expect(text).toContain("תומר (בוט)");
      });

      const heText = root.textContent ?? "";
      expect(heText).not.toContain("Maya (Bot)");
      expect(heText).not.toContain("Noah (Bot)");
      expect(heText).toContain("שחקן שעזב");
    } finally {
      dispose();
    }
  });

  it("propagates relocalized nicknames on Podium (highlights, recaps, share text) across Hebrew-to-English and English-to-Hebrew switches", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    const savedRoom = makeLocaleSwitchRoom("podium", "he");
    saveHostSession({
      roomCode: savedRoom.code,
      relayHostToken: "tok_rlp01",
      hostNickname: "מארח",
      localPlayerId: `host_${savedRoom.code}`,
      room: savedRoom,
      savedAt: Date.now(),
    });

    const dispose = mountNamesisApp(root);
    try {
      root.querySelector<HTMLButtonElement>("#btn-resume-host-session")!.click();

      await vi.waitFor(() => {
        expect(root.querySelector("#btn-share-summary")).not.toBeNull();
      });

      // Switch Hebrew -> English
      await setLocale("en", { persist: false });

      await vi.waitFor(() => {
        const text = root.textContent ?? "";
        expect(text).toContain("Host");
        expect(text).toContain("Maya (Bot)");
        expect(text).toContain("Noah (Bot)");
      });

      const enText = root.textContent ?? "";
      expect(enText).not.toContain("מארח");
      expect(enText).not.toContain("יעל (בוט)");
      expect(enText).not.toContain("תומר (בוט)");
      // Departed player in round 1 recap is preserved
      expect(enText).toContain("שחקן שעזב");

      const hostTransport = vi.mocked(createHostTransport).mock.results.at(-1)?.value as
        | { broadcast: ReturnType<typeof vi.fn> }
        | undefined;
      const lastBroadcastEn = hostTransport?.broadcast.mock.calls.at(-1)?.[0] as
        | RoomState
        | undefined;
      expect(lastBroadcastEn?.rarestOverall?.nickname).toBe("Maya (Bot)");
      expect(lastBroadcastEn?.mostCommonOverall?.nickname).toBe("Noah (Bot)");
      expect(lastBroadcastEn?.mostConsistentPlayer?.nickname).toBe("Host");

      // Verify share summary text uses relocalized English nickname
      root.querySelector<HTMLButtonElement>("#btn-share-summary")!.click();
      await vi.waitFor(() => {
        expect(writeText).toHaveBeenCalledTimes(1);
      });
      const enShareText = String(writeText.mock.calls[0]?.[0] ?? "");
      expect(enShareText).toContain("Maya (Bot)");
      expect(enShareText).toContain("Host");
      expect(enShareText).not.toContain("יעל (בוט)");
      expect(enShareText).not.toContain("מארח");

      // Switch English -> Hebrew
      await setLocale("he", { persist: false });

      await vi.waitFor(() => {
        const text = root.textContent ?? "";
        expect(text).toContain("מארח");
        expect(text).toContain("יעל (בוט)");
        expect(text).toContain("תומר (בוט)");
      });

      const heText = root.textContent ?? "";
      expect(heText).not.toContain("Maya (Bot)");
      expect(heText).not.toContain("Noah (Bot)");

      root.querySelector<HTMLButtonElement>("#btn-share-summary")!.click();
      await vi.waitFor(() => {
        expect(writeText).toHaveBeenCalledTimes(2);
      });
      const heShareText = String(writeText.mock.calls[1]?.[0] ?? "");
      expect(heShareText).toContain("יעל (בוט)");
      expect(heShareText).toContain("מארח");
      expect(heShareText).not.toContain("Maya (Bot)");
    } finally {
      dispose();
    }
  });

  it("remounts active Results and Podium views after async botsLoader.load() completes during live locale switch", async () => {
    for (const phase of ["results", "podium"] as const) {
      localStorage.clear();
      resetI18nForTests();
      root.innerHTML = "";

      const savedRoom = makeLocaleSwitchRoom(phase, "he");
      saveHostSession({
        roomCode: savedRoom.code,
        relayHostToken: `tok_async_${phase}`,
        hostNickname: "מארח",
        localPlayerId: `host_${savedRoom.code}`,
        room: savedRoom,
        savedAt: Date.now(),
      });

      // Reset botsLoader so subscribeLocale takes the async botsLoader.load() path
      botsLoader.reset();
      let resolveBots!: (mod: typeof botsModule) => void;
      const botsPromise = new Promise<typeof botsModule>((resolve) => {
        resolveBots = resolve;
      });
      vi.spyOn(botsLoader, "prefetch").mockImplementation(() => {});
      vi.spyOn(botsLoader, "load").mockReturnValueOnce(botsPromise);

      const dispose = mountNamesisApp(root);
      try {
        root.querySelector<HTMLButtonElement>("#btn-resume-host-session")!.click();
        const readySelector = phase === "results" ? "#btn-next-round" : "#btn-share-summary";
        await vi.waitFor(() => {
          expect(root.querySelector(readySelector)).not.toBeNull();
        });

        await setLocale("en", { persist: false });

        // Host nickname updates synchronously while bot names await async botsLoader.load()
        expect(root.textContent ?? "").toContain("Host");
        expect(root.textContent ?? "").not.toContain("מארח");

        // Resolve async bot loader -> should propagate bot nicknames and remount Results/Podium
        resolveBots(botsModule);

        await vi.waitFor(() => {
          const text = root.textContent ?? "";
          expect(text).toContain("Maya (Bot)");
          expect(text).toContain("Noah (Bot)");
          expect(text).not.toContain("יעל (בוט)");
          expect(text).not.toContain("תומר (בוט)");
        });

        // Departed player nickname still preserved
        expect(root.textContent ?? "").toContain("שחקן שעזב");
      } finally {
        dispose();
        vi.restoreAllMocks();
      }
    }
  });
});
