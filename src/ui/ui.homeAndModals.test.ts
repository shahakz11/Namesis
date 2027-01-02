import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoomState, sanitizeRoomForPeer } from "@/engine/room";
import { saveHostSession } from "@/network/matchRecorder";
import { clearHostSession, loadHostSession } from "@/network/storage/sessions";
import { loadSoloCareerStats } from "@/network/storage/soloStats";
import { extractRoomCodeFromUrl } from "@/network/url";
import { installUiTestLifecycle, makePlayer } from "../../tests/helpers/uiTestHarness";
import { mountNamesisApp } from "./app";
import { openExitConfirmModal, openHowToPlayModal } from "./modals";
import { createHomeScreen } from "./screens/home";
import { createInputScreen } from "./screens/input";
import { createLobbyScreen } from "./screens/lobby";
import { createPodiumScreen } from "./screens/podium";
import { createResultsScreen } from "./screens/results";

vi.mock("../data/nameInsights", async () => {
  const { createNameInsightsMockModule } = await import("../../tests/helpers/uiTestHarness");
  return createNameInsightsMockModule();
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

describe("Mobile Modal, Desktop Home Layout & Control Polish", () => {
  let root: HTMLElement;

  beforeEach(() => {
    root = document.createElement("div");
    document.body.appendChild(root);
    window.history.replaceState({}, "", "/");
    localStorage.clear();
    sessionStorage.clear();
  });

  afterEach(() => {
    root.remove();
    window.history.replaceState({}, "", "/");
    localStorage.clear();
    sessionStorage.clear();
  });

  it("pins modal header and footer with scrollable body and isolates Namesis title without truncation", () => {
    const rafQueue: FrameRequestCallback[] = [];
    const rafSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    const flushRaf = (): void => {
      while (rafQueue.length > 0) rafQueue.shift()?.(16);
    };
    const howTo = openHowToPlayModal(root);
    try {
      flushRaf();
      const dialog = howTo.element;

      expect(dialog.classList.contains("flex")).toBe(true);
      expect(dialog.classList.contains("flex-col")).toBe(true);
      expect(dialog.classList.contains("namesis-dialog-max-h")).toBe(true);
      expect(dialog.classList.contains("overflow-hidden")).toBe(true);
      expect(dialog.classList.contains("overflow-y-auto")).toBe(false);

      const children = Array.from(dialog.children) as HTMLElement[];
      expect(children.length).toBe(3);
      const [header, scrollContainer, footerWrapper] = children;
      expect(header?.classList.contains("shrink-0")).toBe(true);
      expect(scrollContainer?.classList.contains("relative")).toBe(true);
      expect(scrollContainer?.classList.contains("flex-1")).toBe(true);
      expect(scrollContainer?.classList.contains("min-h-0")).toBe(true);
      const bodyWrapper = scrollContainer?.querySelector<HTMLElement>('[role="region"]');
      expect(bodyWrapper?.classList.contains("flex-1")).toBe(true);
      expect(bodyWrapper?.classList.contains("min-h-0")).toBe(true);
      expect(bodyWrapper?.classList.contains("overflow-y-auto")).toBe(true);
      expect(bodyWrapper?.classList.contains("rounded-xl")).toBe(true);
      expect(bodyWrapper?.classList.contains("focus-visible:outline-2")).toBe(true);
      expect(bodyWrapper?.classList.contains("focus-visible:outline-amber-400")).toBe(true);
      expect(bodyWrapper?.classList.contains("focus-visible:-outline-offset-2")).toBe(true);
      expect(bodyWrapper?.hasAttribute("tabindex")).toBe(false);
      expect(bodyWrapper?.getAttribute("role")).toBe("region");
      expect(bodyWrapper?.getAttribute("aria-labelledby")).toBe("modal-how-to-play-title");
      Object.defineProperties(bodyWrapper!, {
        scrollHeight: { configurable: true, get: () => 500 },
        clientHeight: { configurable: true, get: () => 250 },
      });
      window.dispatchEvent(new Event("resize"));
      flushRaf();
      expect(bodyWrapper?.getAttribute("tabindex")).toBe("0");
      const scrollFade = scrollContainer?.querySelector<HTMLElement>(".namesis-dialog-scroll-fade");
      expect(scrollFade?.getAttribute("aria-hidden")).toBe("true");
      expect(footerWrapper?.classList.contains("shrink-0")).toBe(true);

      const heading = dialog.querySelector<HTMLHeadingElement>("#modal-how-to-play-title");
      expect(heading).not.toBeNull();
      expect(heading?.classList.contains("truncate")).toBe(false);
      expect(heading?.textContent).toBe("איך משחקים ב-Namesis?");

      const bdi = heading?.querySelector("bdi");
      expect(bdi).not.toBeNull();
      expect(bdi?.textContent).toBe("Namesis");
      expect(bdi?.getAttribute("dir")).toBe("ltr");
    } finally {
      rafSpy.mockRestore();
      howTo.close();
    }

    // Short exit-confirm dialog uses the same sticky flex structure without truncation
    const exitModal = openExitConfirmModal(root, { isHost: true, onConfirm: vi.fn() });
    expect(exitModal.element.getAttribute("role")).toBe("alertdialog");
    expect(exitModal.element.getAttribute("aria-describedby")).toBe("modal-exit-confirm-desc");
    expect(exitModal.element.classList.contains("flex-col")).toBe(true);
    expect(exitModal.element.classList.contains("overflow-hidden")).toBe(true);
    const exitScrollContainer = Array.from(exitModal.element.children)[1] as
      | HTMLElement
      | undefined;
    expect(exitScrollContainer?.classList.contains("relative")).toBe(true);
    const exitBodyWrapper = exitScrollContainer?.querySelector<HTMLElement>('[role="region"]');
    expect(exitBodyWrapper?.hasAttribute("tabindex")).toBe(false);
    expect(exitBodyWrapper?.getAttribute("role")).toBe("region");
    expect(exitBodyWrapper?.getAttribute("aria-labelledby")).toBe("modal-exit-confirm-title");
    const exitHeading = exitModal.element.querySelector<HTMLHeadingElement>(
      "#modal-exit-confirm-title",
    );
    expect(exitHeading?.classList.contains("truncate")).toBe(false);
    exitModal.close();
  });

  it("renders Home in a max-w-4xl two-column desktop grid with text-start header, deep-link ordering, full-width resume banner, and #inp-room BiDi", () => {
    const callbacks = {
      onSoloQuickPlay: vi.fn(),
      onCreateHostRoom: vi.fn(),
      onJoinRoom: vi.fn(),
      onClearDeepLink: vi.fn(),
    };

    // 1. Default Home with resumeSession banner
    const home = createHomeScreen(
      {
        initialRoomCode: "",
        initialNickname: "",
        isDeepLinked: false,
        isJoining: false,
        errorMessage: "",
        resumeSession: { roomCode: "K7P2M", nickname: "נועה" },
      },
      callbacks,
    );
    root.appendChild(home.element);

    expect(home.element.classList.contains("max-w-4xl")).toBe(true);
    expect(home.element.classList.contains("max-w-xl")).toBe(false);

    const cardsGrid = home.element.querySelector<HTMLElement>(".grid.grid-cols-1.md\\:grid-cols-2");
    expect(cardsGrid).not.toBeNull();
    expect(cardsGrid?.classList.contains("items-stretch")).toBe(true);
    expect(cardsGrid?.classList.contains("items-start")).toBe(false);

    // Resume banner sits full-width as a direct child of <main> above the two-column grid
    const resumeBanner = home.element.querySelector<HTMLElement>("#resume-session-banner");
    expect(resumeBanner?.parentElement).toBe(home.element);
    expect(cardsGrid?.contains(resumeBanner)).toBe(false);

    // Default order: startCard first, joinCard second, stretched to equal height with bottom-anchored actions
    const gridCards = Array.from(cardsGrid!.children) as HTMLElement[];
    expect(gridCards.length).toBe(2);
    const startCardEl = gridCards[0]!;
    const joinCardEl = gridCards[1]!;
    expect(startCardEl.querySelector("#btn-solo-quick-play")).not.toBeNull();
    expect(joinCardEl.querySelector("#btn-join-room")).not.toBeNull();
    expect(startCardEl.classList.contains("justify-between")).toBe(false);
    expect(
      startCardEl
        .querySelector("#btn-solo-quick-play")
        ?.parentElement?.classList.contains("mt-auto"),
    ).toBe(true);
    const joinFormEl = joinCardEl.querySelector("form");
    expect(joinFormEl?.classList.contains("flex-1")).toBe(true);
    const joinBtnEl = joinCardEl.querySelector("#btn-join-room");
    expect(joinBtnEl?.classList.contains("mt-auto")).toBe(false);
    expect(joinBtnEl?.parentElement?.classList.contains("mt-auto")).toBe(true);

    // startCard header uses text-start on all widths (no text-center)
    const startHeadingWrapper = gridCards[0]?.querySelector("h2")?.parentElement;
    expect(startHeadingWrapper?.classList.contains("text-start")).toBe(true);
    expect(startHeadingWrapper?.classList.contains("text-center")).toBe(false);

    // #inp-room starts dir="rtl" when empty and switches to dir="ltr" on input
    const roomInput = home.element.querySelector<HTMLInputElement>("#inp-room")!;
    expect(roomInput.getAttribute("dir")).toBe("rtl");
    expect(roomInput.getAttribute("placeholder")).toBe("למשל: K7P2M");
    roomInput.value = "k7p2m";
    roomInput.dispatchEvent(new Event("input", { bubbles: true }));
    expect(roomInput.value).toBe("K7P2M");
    expect(roomInput.getAttribute("dir")).toBe("ltr");

    home.element.remove();

    // 2. Deep-linked Home places joinCard first inside the two-column grid
    const deepHome = createHomeScreen(
      {
        initialRoomCode: "ABC12",
        initialNickname: "",
        isDeepLinked: true,
        isJoining: false,
        errorMessage: "",
      },
      callbacks,
    );
    root.appendChild(deepHome.element);

    const deepGrid = deepHome.element.querySelector<HTMLElement>(
      ".grid.grid-cols-1.md\\:grid-cols-2",
    );
    const deepCards = Array.from(deepGrid!.children) as HTMLElement[];
    expect(deepCards[0]?.querySelector("#btn-join-room")).not.toBeNull();
    expect(deepCards[1]?.querySelector("#btn-solo-quick-play")).not.toBeNull();
  });

  it("standardizes Lobby bot button icons and animates the host-plays switch knob with translate classes", () => {
    const room = createRoomState("LBY01");
    const lobby = createLobbyScreen(room, "host", null, "ready", "https://namesis.app/", "מארח", {
      onUpdateSettings: vi.fn(),
      onToggleHostPlays: vi.fn(),
      onHostNicknameChange: vi.fn(),
      onAddBot: vi.fn(),
      onKickPlayer: vi.fn(),
      onStartGame: vi.fn(),
      onNotify: vi.fn(),
    });
    root.appendChild(lobby.element);

    // Both bot buttons render Plus + Bot SVG icons and clean labels
    const addOneBtn = lobby.element.querySelector<HTMLButtonElement>("#btn-add-bot")!;
    const addThreeBtn = lobby.element.querySelector<HTMLButtonElement>("#btn-add-3-bots")!;
    expect(addOneBtn.querySelectorAll("svg").length).toBe(2);
    expect(addThreeBtn.querySelectorAll("svg").length).toBe(2);
    expect(addThreeBtn.textContent?.trim()).toBe("3 בוטים");

    // Host-Also-Plays switch keeps track pinned to justify-start and translates the knob
    const hostSwitch = lobby.element.querySelector<HTMLButtonElement>("#btn-toggle-host-plays")!;
    const track = hostSwitch.querySelector<HTMLElement>("[data-switch-track]")!;
    const knob = track.firstElementChild as HTMLElement;

    expect(track.classList.contains("justify-start")).toBe(true);
    expect(track.classList.contains("justify-end")).toBe(false);
    expect(knob.classList.contains("translate-x-0")).toBe(true);
    expect(knob.classList.contains("rtl:-translate-x-5")).toBe(false);

    // Toggle hostPlays ON -> track stays justify-start, knob gets RTL/LTR translate classes
    room.settings.hostPlays = true;
    lobby.patch(room, "ready");
    expect(track.classList.contains("justify-start")).toBe(true);
    expect(track.classList.contains("justify-end")).toBe(false);
    expect(knob.classList.contains("rtl:-translate-x-5")).toBe(true);
    expect(knob.classList.contains("ltr:translate-x-5")).toBe(true);
    expect(knob.classList.contains("translate-x-0")).toBe(false);

    lobby.dispose();
  });

  it("removes duplicate focus:border-amber-400 from #inp-guess so only the global :focus-visible outline renders", () => {
    const room = createRoomState("INP01");
    room.phase = "input";
    room.round = 1;
    room.players["p1"] = makePlayer({ id: "p1", nickname: "דני" });

    const inputView = createInputScreen(room, "player", "p1", {
      onSubmitGuess: vi.fn(),
      onFinishRoundEarly: vi.fn(),
      onKickPlayer: vi.fn(),
    });
    root.appendChild(inputView.element);

    const guessInput = inputView.element.querySelector<HTMLInputElement>("#inp-guess")!;
    expect(guessInput).not.toBeNull();
    expect(guessInput.classList.contains("focus:border-amber-400")).toBe(false);
  });

  it("applies shared high-contrast .namesis-input and .namesis-switch-track classes across home, lobby, and round input screens", () => {
    // 1. Home screen inputs (#inp-room and #inp-nick)
    const home = createHomeScreen(
      {
        initialRoomCode: "",
        initialNickname: "",
        isDeepLinked: false,
        isJoining: false,
        errorMessage: "",
      },
      {
        onSoloQuickPlay: vi.fn(),
        onCreateHostRoom: vi.fn(),
        onJoinRoom: vi.fn(),
        onClearDeepLink: vi.fn(),
      },
    );
    const roomInput = home.element.querySelector<HTMLInputElement>("#inp-room")!;
    const nickInput = home.element.querySelector<HTMLInputElement>("#inp-nick")!;
    for (const input of [roomInput, nickInput]) {
      expect(input.classList.contains("namesis-input")).toBe(true);
      expect(input.classList.contains("border-slate-600/70")).toBe(false);
      expect(input.classList.contains("focus:border-amber-400")).toBe(true);
    }

    // 2. Party lobby host nickname input and host-plays switch
    const partyRoom = createRoomState("PTY01");
    const partyLobby = createLobbyScreen(
      partyRoom,
      "host",
      null,
      "ready",
      "https://namesis.app/",
      "מארח",
      {
        onUpdateSettings: vi.fn(),
        onToggleHostPlays: vi.fn(),
        onHostNicknameChange: vi.fn(),
        onAddBot: vi.fn(),
        onKickPlayer: vi.fn(),
        onStartGame: vi.fn(),
        onNotify: vi.fn(),
      },
    );
    const hostNickInput = partyLobby.element.querySelector<HTMLInputElement>("#inp-host-nick")!;
    expect(hostNickInput.classList.contains("namesis-input")).toBe(true);
    expect(hostNickInput.classList.contains("border-slate-600/70")).toBe(false);

    const hostSwitch =
      partyLobby.element.querySelector<HTMLButtonElement>("#btn-toggle-host-plays")!;
    const track = hostSwitch.querySelector<HTMLElement>("[data-switch-track]")!;
    expect(hostSwitch.classList.contains("border-slate-400/80")).toBe(true);
    expect(hostSwitch.classList.contains("border-slate-700/80")).toBe(false);
    expect(track.classList.contains("namesis-switch-track")).toBe(true);
    expect(track.dataset["checked"]).toBe("false");

    partyRoom.settings.hostPlays = true;
    partyLobby.patch(partyRoom, "ready");
    expect(track.classList.contains("namesis-switch-track")).toBe(true);
    expect(track.dataset["checked"]).toBe("true");
    partyLobby.dispose();

    // 3. Solo lobby standalone nickname input
    const soloRoom = createRoomState("SLO01");
    soloRoom.settings.hostPlays = true;
    const soloLobby = createLobbyScreen(
      soloRoom,
      "host",
      null,
      "ready",
      "https://namesis.app/",
      "שחקן",
      {
        onUpdateSettings: vi.fn(),
        onToggleHostPlays: vi.fn(),
        onHostNicknameChange: vi.fn(),
        onAddBot: vi.fn(),
        onKickPlayer: vi.fn(),
        onStartGame: vi.fn(),
        onNotify: vi.fn(),
      },
      { soloMode: true },
    );
    const soloNickInput = soloLobby.element.querySelector<HTMLInputElement>("#inp-host-nick")!;
    expect(soloNickInput.classList.contains("namesis-input")).toBe(true);
    expect(soloNickInput.classList.contains("border-slate-700/75")).toBe(false);
    expect(soloNickInput.classList.contains("focus:border-amber-400")).toBe(true);
    expect(soloNickInput.classList.contains("text-end")).toBe(false);
    soloLobby.dispose();

    // 4. Round guess input (#inp-guess)
    const inputRoom = createRoomState("INP02");
    inputRoom.phase = "input";
    inputRoom.round = 1;
    inputRoom.players["p1"] = makePlayer({ id: "p1", nickname: "דני" });
    const inputView = createInputScreen(inputRoom, "player", "p1", {
      onSubmitGuess: vi.fn(),
      onFinishRoundEarly: vi.fn(),
      onKickPlayer: vi.fn(),
    });
    const guessInput2 = inputView.element.querySelector<HTMLInputElement>("#inp-guess")!;
    expect(guessInput2.classList.contains("namesis-input")).toBe(true);
    expect(guessInput2.classList.contains("border-2")).toBe(true);
    expect(guessInput2.classList.contains("border-slate-600/80")).toBe(false);
    expect(guessInput2.classList.contains("focus:border-amber-400")).toBe(false);
  });

  it("renders solo career stats strip on Home only when gamesPlayed >= 1", () => {
    const emptyHome = createHomeScreen(
      {
        initialRoomCode: "",
        initialNickname: "",
        isDeepLinked: false,
        isJoining: false,
        errorMessage: "",
        soloCareerStats: null,
      },
      {
        onSoloQuickPlay: vi.fn(),
        onCreateHostRoom: vi.fn(),
        onJoinRoom: vi.fn(),
        onClearDeepLink: vi.fn(),
      },
    );
    expect(emptyHome.element.querySelector("#home-solo-stats-strip")).toBeNull();

    const returningHome = createHomeScreen(
      {
        initialRoomCode: "",
        initialNickname: "",
        isDeepLinked: false,
        isJoining: false,
        errorMessage: "",
        soloCareerStats: {
          version: 1,
          gamesPlayed: 12,
          wins: 9,
          currentStreak: 4,
          bestStreak: 5,
          bestScore: 4250,
          rarestName: { name: "אביגילון", count: 14 },
          updatedAt: 1_700_000_000_000,
        },
      },
      {
        onSoloQuickPlay: vi.fn(),
        onCreateHostRoom: vi.fn(),
        onJoinRoom: vi.fn(),
        onClearDeepLink: vi.fn(),
      },
    );

    const strip = returningHome.element.querySelector<HTMLElement>("#home-solo-stats-strip");
    expect(strip).not.toBeNull();
    expect(strip?.textContent).toContain("הסטטיסטיקה שלך בסולו");
    expect(strip?.textContent).toContain("רצף 4 🔥");
    expect(strip?.querySelector('[data-stat="best-score"]')?.textContent).toContain("4,250");
    expect(strip?.querySelector('[data-stat="games-played"]')?.textContent).toBe("12");
    expect(strip?.querySelector('[data-stat="win-rate"]')?.textContent).toBe("75%");
    expect(strip?.querySelector('[data-stat="rarest-name"]')?.textContent).toContain(
      "אביגילון (14)",
    );
  });

  it("renders New Personal Best badge and solo career strip only on Solo Podium, leaving multiplayer podium unchanged", () => {
    const room = createRoomState("POD99");
    room.phase = "podium";
    room.players = {
      p1: makePlayer({ id: "p1", nickname: "שחקן", score: 500, isHost: true }),
      p2: makePlayer({ id: "p2", nickname: "בוט", score: 200, isBot: true }),
    };

    const stats = {
      version: 1 as const,
      gamesPlayed: 3,
      wins: 2,
      currentStreak: 2,
      bestStreak: 2,
      bestScore: 500,
      rarestName: { name: "אחיתופל", count: 9 },
      updatedAt: 1_700_000_000_000,
    };

    const soloPodium = createPodiumScreen(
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
        soloCareerStats: stats,
        isNewBestScore: true,
        isNewRarestName: true,
        soloMatchRarestName: { name: "אחיתופל", count: 9 },
      },
    );

    expect(soloPodium.element.querySelector("#podium-new-best-badge")?.textContent).toContain(
      "שיא אישי חדש!",
    );
    const soloStrip = soloPodium.element.querySelector("#podium-solo-stats-strip");
    expect(soloStrip).not.toBeNull();
    expect(soloStrip?.textContent).toContain("אחיתופל (9)");

    const partyPodium = createPodiumScreen(
      room,
      "host",
      "p1",
      "https://namesis.app/?room=POD99",
      {
        onPlayAgain: vi.fn(),
        onReturnHome: vi.fn(),
        onNotify: vi.fn(),
        onPlayCue: vi.fn(),
      },
      {
        soloMode: false,
        soloCareerStats: stats,
        isNewBestScore: true,
      },
    );

    expect(partyPodium.element.querySelector("#podium-new-best-badge")).toBeNull();
    expect(partyPodium.element.querySelector("#podium-solo-stats-strip")).toBeNull();
  });

  it("persists solo career stats across rematch and Home return, and shares clean base URL without ?room=", async () => {
    vi.useFakeTimers();
    window.history.replaceState({}, "", "/");
    localStorage.clear();
    sessionStorage.clear();

    const shareSpy = vi.fn(async () => {});
    const origShare = navigator.share;
    Object.defineProperty(navigator, "share", {
      value: shareSpy,
      configurable: true,
      writable: true,
    });

    const dispose = mountNamesisApp(root);
    try {
      // First-time player sees no solo stats strip on Home
      expect(root.querySelector("#home-solo-stats-strip")).toBeNull();

      // Start Solo Quick Play
      root.querySelector<HTMLButtonElement>("#btn-solo-quick-play")!.click();

      // Switch to 3 rounds, 20s timer, and no constraints so any valid Hebrew name scores
      root.querySelector<HTMLInputElement>('input[name="lobby-rounds"][value="3"]')!.click();
      root.querySelector<HTMLInputElement>('input[name="lobby-timer"][value="20"]')!.click();
      root.querySelector<HTMLButtonElement>("#btn-mode-none")!.click();

      // Start game
      root.querySelector<HTMLButtonElement>("#btn-start-game")!.click();

      // Play 3 rounds to reach Podium
      const guesses = ["אחיתופל", "עתליה", "אביגיל"];
      for (let i = 0; i < 3; i += 1) {
        // Advance past 3s countdown into input phase
        await vi.advanceTimersByTimeAsync(4_000);
        const inp = root.querySelector<HTMLInputElement>("#inp-guess");
        expect(inp).not.toBeNull();
        inp!.value = guesses[i]!;
        inp!.dispatchEvent(new Event("input", { bubbles: true }));
        root
          .querySelector<HTMLFormElement>("form")
          ?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
        // Advance past bot fast-forward or round timer to results
        await vi.advanceTimersByTimeAsync(21_000);

        // Skip reveal if needed and advance to next round / podium
        root.querySelector<HTMLButtonElement>("#btn-skip-reveal")?.click();
        const nextBtn = root.querySelector<HTMLButtonElement>("#btn-next-round");
        expect(nextBtn).not.toBeNull();
        nextBtn!.click();
      }

      // Now on Solo Podium: stats recorded exactly once
      expect(root.querySelector("#podium-grid")).not.toBeNull();
      const savedAfterMatch = loadSoloCareerStats();
      expect(savedAfterMatch).not.toBeNull();
      expect(savedAfterMatch?.gamesPlayed).toBe(1);
      expect(savedAfterMatch!.bestScore).toBeGreaterThan(0);

      // New Personal Best badge & career stats strip rendered on Solo Podium
      expect(root.querySelector("#podium-new-best-badge")).not.toBeNull();
      expect(root.querySelector("#podium-solo-stats-strip")).not.toBeNull();

      // Share button produces solo-challenge summary with clean base URL (no ?room=)
      root.querySelector<HTMLButtonElement>("#btn-share-summary")!.click();
      await vi.advanceTimersByTimeAsync(10);
      expect(shareSpy).toHaveBeenCalledTimes(1);
      const sharedPayload = (shareSpy.mock.calls[0] as unknown[] | undefined)?.[0] as
        | { title?: string; text?: string }
        | undefined;
      expect(sharedPayload?.text).toContain("Namesis — אתגר סולו!");
      expect(sharedPayload?.text).not.toContain("?room=");
      const lastLine = (sharedPayload?.text ?? "").trim().split("\n").pop() ?? "";
      expect(lastLine).toMatch(/^https?:\/\//);
      expect(extractRoomCodeFromUrl(lastLine)).toBeNull();

      // Play Again (restartSameRoom) preserves saved career stats
      root.querySelector<HTMLButtonElement>("#btn-play-again")!.click();
      expect(loadSoloCareerStats()?.gamesPlayed).toBe(1);

      // Exit to Home preserves saved career stats and renders #home-solo-stats-strip
      root.querySelector<HTMLButtonElement>("#btn-exit-room")!.click();
      expect(loadSoloCareerStats()?.gamesPlayed).toBe(1);
      const homeStrip = root.querySelector("#home-solo-stats-strip");
      expect(homeStrip).not.toBeNull();
      expect(homeStrip?.querySelector('[data-stat="games-played"]')?.textContent).toBe("1");
    } finally {
      dispose();
      Object.defineProperty(navigator, "share", {
        value: origShare,
        configurable: true,
        writable: true,
      });
      localStorage.clear();
      sessionStorage.clear();
      window.history.replaceState({}, "", "/");
      vi.useRealTimers();
    }
  });

  it("exposes Hebrew sr-only rank-delta labels without duplicating numbers in createResultsScreen", () => {
    const room = createRoomState("RES88", { hostPlays: false });
    room.round = 2;
    room.players["p_gain2"] = makePlayer({ id: "p_gain2", nickname: "נועה", score: 500 });
    room.players["p_gain1"] = makePlayer({ id: "p_gain1", nickname: "איתן", score: 400 });
    room.players["p_same"] = makePlayer({ id: "p_same", nickname: "מאיה", score: 300 });
    room.players["p_loss1"] = makePlayer({ id: "p_loss1", nickname: "יואב", score: 200 });
    room.players["p_loss2"] = makePlayer({ id: "p_loss2", nickname: "שירה", score: 100 });
    room.roundResults[2] = [];

    // Current ranks: p_gain2=1, p_gain1=2, p_same=3, p_loss1=4, p_loss2=5
    // Previous ranks produce deltas: +2, +1, 0, -1, -2
    const previousRanks = new Map<string, number>([
      ["p_gain2", 3],
      ["p_gain1", 3],
      ["p_same", 3],
      ["p_loss1", 3],
      ["p_loss2", 3],
    ]);

    const resultsView = createResultsScreen(room, "host", "p_gain2", previousRanks, {
      onNextRound: vi.fn(),
      onPlayCue: vi.fn(),
    });
    root.appendChild(resultsView.element);

    const rows = Array.from(resultsView.element.querySelectorAll("#leaderboard-card ol li"));
    expect(rows.length).toBe(5);

    const expected = [
      { nickname: "נועה", visualDelta: "2", srText: "עלייה של 2 מקומות" },
      { nickname: "איתן", visualDelta: "1", srText: "עלייה של מקום אחד" },
      { nickname: "מאיה", visualDelta: null, srText: "ללא שינוי בדירוג" },
      { nickname: "יואב", visualDelta: "1", srText: "ירידה של מקום אחד" },
      { nickname: "שירה", visualDelta: "2", srText: "ירידה של 2 מקומות" },
    ];

    for (let i = 0; i < expected.length; i += 1) {
      const row = rows[i]!;
      const exp = expected[i]!;
      expect(row.textContent).toContain(exp.nickname);

      const srLabel = row.querySelector("span.sr-only");
      expect(srLabel?.textContent).toBe(exp.srText);

      const hiddenCount = srLabel?.parentElement?.querySelector('span[aria-hidden="true"]') ?? null;
      if (exp.visualDelta !== null) {
        expect(hiddenCount?.textContent).toBe(exp.visualDelta);
      } else {
        expect(hiddenCount).toBeNull();
      }
    }

    resultsView.dispose();
  });

  it("exposes Hebrew sr-only connected status in createLobbyScreen without duplicating disconnected badges", () => {
    const room = createRoomState("LBY88", { hostPlays: false });
    room.players["p_conn"] = makePlayer({
      id: "p_conn",
      nickname: "דניאל",
      connected: true,
      isBot: false,
    });
    room.players["p_bot"] = makePlayer({
      id: "p_bot",
      nickname: "בוט-אלפא",
      connected: false,
      isBot: true,
    });
    room.players["p_disc"] = makePlayer({
      id: "p_disc",
      nickname: "תמר",
      connected: false,
      isBot: false,
    });

    const lobby = createLobbyScreen(room, "host", null, "ready", "https://namesis.app/", "מארח", {
      onUpdateSettings: vi.fn(),
      onToggleHostPlays: vi.fn(),
      onHostNicknameChange: vi.fn(),
      onAddBot: vi.fn(),
      onKickPlayer: vi.fn(),
      onStartGame: vi.fn(),
      onNotify: vi.fn(),
    });
    root.appendChild(lobby.element);

    const rows = Array.from(lobby.element.querySelectorAll("#player-list li"));
    expect(rows.length).toBe(3);

    const rowFor = (name: string) => rows.find((li) => li.textContent?.includes(name))!;

    const connRow = rowFor("דניאל");
    const connDot = connRow.querySelector('span[title="מחובר"]');
    expect(connDot?.getAttribute("aria-hidden")).toBe("true");
    expect(connRow.querySelector("span.sr-only")?.textContent).toBe("מחובר");

    const botRow = rowFor("בוט-אלפא");
    const botDot = botRow.querySelector('span[title="מחובר"]');
    expect(botDot?.getAttribute("aria-hidden")).toBe("true");
    expect(botRow.querySelector("span.sr-only")?.textContent).toBe("מחובר");

    const discRow = rowFor("תמר");
    const discDot = discRow.querySelector('span[title="מנותק"]');
    expect(discDot?.getAttribute("aria-hidden")).toBe("true");
    expect(discRow.querySelector("span.sr-only")).toBeNull();
    // Visible badge "מנותק" appears exactly once
    const disconnectedMatches = discRow.textContent?.match(/מנותק/g) ?? [];
    expect(disconnectedMatches.length).toBe(1);

    lobby.dispose();
  });

  it("exposes Hebrew sr-only pending status in createInputScreen while keeping submitted and disconnected labels unchanged", () => {
    const room = createRoomState("INP88", { hostPlays: false });
    room.phase = "input";
    room.round = 1;
    room.players["p_pending"] = makePlayer({
      id: "p_pending",
      nickname: "עומר",
      connected: true,
    });
    room.players["p_done"] = makePlayer({
      id: "p_done",
      nickname: "רוני",
      connected: true,
    });
    room.players["p_disc"] = makePlayer({
      id: "p_disc",
      nickname: "גיא",
      connected: false,
    });
    room.submittedPlayerIds = ["p_done"];

    const inputView = createInputScreen(room, "player", "p_pending", {
      onSubmitGuess: vi.fn(),
      onFinishRoundEarly: vi.fn(),
      onKickPlayer: vi.fn(),
    });
    root.appendChild(inputView.element);

    const chips = Array.from(inputView.element.querySelectorAll("#submission-status-chips > div"));
    expect(chips.length).toBe(3);

    const chipFor = (name: string) => chips.find((chip) => chip.textContent?.includes(name))!;

    const pendingChip = chipFor("עומר");
    const pendingDot = pendingChip.querySelector("span.bg-amber-400");
    expect(pendingDot?.getAttribute("aria-hidden")).toBe("true");
    const hiddenEllipsis = Array.from(
      pendingChip.querySelectorAll('span[aria-hidden="true"]'),
    ).find((s) => s.textContent === "...");
    expect(hiddenEllipsis).not.toBeUndefined();
    expect(pendingChip.querySelector("span.sr-only")?.textContent).toBe("ממתין להגשה");

    const doneChip = chipFor("רוני");
    expect(doneChip.textContent).toContain("הוגש");
    expect(doneChip.querySelector("span.sr-only")).toBeNull();

    const discChip = chipFor("גיא");
    const discDot = discChip.querySelector("span.bg-rose-400");
    expect(discDot?.getAttribute("aria-hidden")).toBe("true");
    expect(discChip.textContent).toContain("מנותק");
    expect(discChip.querySelector("span.sr-only")).toBeNull();
  });

  it("renders a collapsible round-by-round recap accordion on Podium with constraints, winners, rarity, and telepathy badges", () => {
    const room = createRoomState("REC01", { roundsCount: 3 });
    room.phase = "podium";
    room.round = 3;
    room.players = {
      p1: makePlayer({ id: "p1", nickname: "נועה", score: 220 }),
      p2: makePlayer({ id: "p2", nickname: "עומר", score: 170 }),
      p3: makePlayer({ id: "p3", nickname: "מאיה", score: 100 }),
    };
    room.roundConstraints = {
      1: "none",
      2: "starts_alef",
      3: "no_repeated_letters",
    };
    room.roundResults = {
      1: [
        {
          playerId: "p1",
          nickname: "נועה",
          submittedName: "אליעזר",
          canonicalName: "אליעזר",
          count: 420,
          status: "valid",
          rank: 1,
          basePoints: 100,
          rarityBonus: 0,
          points: 100,
          rarityTier: "rare",
          rarityPct: 72,
          source: "local_db",
        },
        {
          playerId: "p2",
          nickname: "עומר",
          submittedName: "דוד",
          canonicalName: "דוד",
          count: 85000,
          status: "valid",
          rank: 2,
          basePoints: 70,
          rarityBonus: 0,
          points: 70,
          rarityTier: "mainstream",
          rarityPct: 12,
          source: "local_db",
        },
      ],
      2: [
        {
          playerId: "p2",
          nickname: "עומר",
          submittedName: "אבישג",
          canonicalName: "אבישג",
          count: 18,
          status: "valid",
          rank: 1,
          basePoints: 100,
          rarityBonus: 20,
          points: 120,
          rarityTier: "legendary",
          rarityPct: 96,
          source: "local_db",
        },
        {
          playerId: "p1",
          nickname: "נועה",
          submittedName: "איתי",
          canonicalName: "איתי",
          count: 14200,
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
          playerId: "p3",
          nickname: "מאיה",
          submittedName: "איתי",
          canonicalName: "איתי",
          count: 14200,
          status: "duplicate",
          rank: null,
          basePoints: 0,
          rarityBonus: 0,
          points: 0,
          rarityTier: null,
          rarityPct: 0,
          source: "local_db",
        },
      ],
      3: [
        {
          playerId: "p3",
          nickname: "מאיה",
          submittedName: "כרמל",
          canonicalName: "כרמל",
          count: 1450,
          status: "valid",
          rank: 1,
          basePoints: 100,
          rarityBonus: 0,
          points: 100,
          rarityTier: "familiar",
          rarityPct: 55,
          source: "local_db",
        },
        {
          playerId: "p1",
          nickname: "נועה",
          submittedName: "",
          canonicalName: "",
          count: 0,
          status: "no_submission",
          rank: null,
          basePoints: 0,
          rarityBonus: 0,
          points: 0,
          rarityTier: null,
          rarityPct: 0,
          source: "none",
        },
      ],
    };

    const podium = createPodiumScreen(room, "player", "p1", "https://namesis.app/?room=REC01", {
      onPlayAgain: vi.fn(),
      onReturnHome: vi.fn(),
      onNotify: vi.fn(),
      onPlayCue: vi.fn(),
    });
    root.appendChild(podium.element);

    const recapSection = podium.element.querySelector<HTMLElement>("#podium-round-recap")!;
    expect(recapSection).not.toBeNull();
    expect(recapSection.textContent).toContain("היסטוריית סיבובים");

    // Positioned below highlights and above action buttons
    const shareBtn = podium.element.querySelector<HTMLElement>("#btn-share-summary")!;
    expect(
      Boolean(recapSection.compareDocumentPosition(shareBtn) & Node.DOCUMENT_POSITION_FOLLOWING),
    ).toBe(true);

    // All 3 rounds rendered and collapsed by default
    const triggers = [1, 2, 3].map(
      (n) => podium.element.querySelector<HTMLButtonElement>(`#recap-round-trigger-${n}`)!,
    );
    const panels = [1, 2, 3].map(
      (n) => podium.element.querySelector<HTMLElement>(`#recap-round-panel-${n}`)!,
    );
    for (let i = 0; i < 3; i += 1) {
      expect(triggers[i]!.getAttribute("aria-expanded")).toBe("false");
      expect(triggers[i]!.className).toContain("min-h-[44px]");
      expect(panels[i]!.hidden).toBe(true);
    }

    // Round 1 summary includes "ללא הגבלה", winner, and rarest gem
    expect(triggers[0]!.textContent).toContain("סיבוב 1");
    expect(triggers[0]!.textContent).toContain("ללא הגבלה");
    expect(triggers[0]!.textContent).toContain("נועה");
    expect(triggers[0]!.textContent).toContain("💎 אליעזר");
    expect(triggers[0]!.querySelector("[data-recap-collision]")).toBeNull();

    // Round 2 summary includes constraint, winner, rarest gem, and telepathy badge
    expect(triggers[1]!.textContent).toContain("מתחיל באות א׳");
    expect(triggers[1]!.textContent).toContain("עומר");
    expect(triggers[1]!.textContent).toContain("💎 אבישג");
    expect(triggers[1]!.textContent).toContain("💥 טלפתיה");

    // Expanding Round 2 reveals all players' submissions, population counts, badges, and points
    triggers[1]!.click();
    expect(triggers[1]!.getAttribute("aria-expanded")).toBe("true");
    expect(panels[1]!.hidden).toBe(false);
    expect(panels[1]!.textContent).toContain("אבישג");
    expect(panels[1]!.textContent).toContain("רק 18 בישראל");
    expect(panels[1]!.textContent).toContain("אגדי 💎");
    expect(panels[1]!.textContent).toContain("+120 נק׳");
    expect(panels[1]!.textContent).toContain("כפילות 💥");
    expect(panels[1]!.textContent).toContain("14,200 בישראל");
    expect(panels[1]!.textContent).toContain("0 נק׳");
    expect(panels[1]!.textContent).toContain("את/ה");

    // Clicking again collapses Round 2
    triggers[1]!.click();
    expect(triggers[1]!.getAttribute("aria-expanded")).toBe("false");
    expect(panels[1]!.hidden).toBe(true);
  });

  it("handles missing legacy roundConstraints gracefully with a neutral fallback label", () => {
    const room = createRoomState("LEG01", { roundsCount: 3 });
    room.phase = "podium";
    room.round = 1;
    delete room.roundConstraints;
    room.players = {
      p1: makePlayer({ id: "p1", nickname: "<img src=x onerror=alert(1)>", score: 100 }),
    };
    room.roundResults = {
      1: [
        {
          playerId: "p1",
          nickname: "<img src=x onerror=alert(1)>",
          submittedName: "<script>alert(2)</script>",
          canonicalName: "<script>alert(2)</script>",
          count: 50,
          status: "valid",
          rank: 1,
          basePoints: 100,
          rarityBonus: 0,
          points: 100,
          rarityTier: "very_rare",
          rarityPct: 85,
          source: "local_db",
        },
      ],
    };

    const podium = createPodiumScreen(room, "player", null, "https://namesis.app/", {
      onPlayAgain: vi.fn(),
      onReturnHome: vi.fn(),
      onNotify: vi.fn(),
      onPlayCue: vi.fn(),
    });
    root.appendChild(podium.element);

    const trigger = podium.element.querySelector<HTMLButtonElement>("#recap-round-trigger-1")!;
    expect(trigger).not.toBeNull();
    expect(trigger.textContent).toContain("סיבוב רגיל");
    // Strict XSS check: no injected elements inside recap
    expect(podium.element.querySelectorAll("script, img").length).toBe(0);
  });

  it("records roundConstraints across a 3-round Party match and clears them on Play Again", async () => {
    vi.useFakeTimers();
    try {
      const dispose = mountNamesisApp(root);
      root.querySelector<HTMLButtonElement>("#btn-create-room")!.click();
      root.querySelector<HTMLButtonElement>("#btn-add-bot")!.click();
      root.querySelector<HTMLButtonElement>("#btn-add-bot")!.click();
      root.querySelector<HTMLInputElement>('input[name="lobby-rounds"][value="3"]')!.click();
      root.querySelector<HTMLInputElement>('input[name="lobby-timer"][value="20"]')!.click();
      root.querySelector<HTMLButtonElement>("#btn-start-game")!.click();

      await vi.advanceTimersByTimeAsync(3_500);
      for (let round = 1; round <= 3; round += 1) {
        await vi.advanceTimersByTimeAsync(21_000);
        root.querySelector<HTMLButtonElement>("#btn-skip-reveal")?.click();
        root.querySelector<HTMLButtonElement>("#btn-next-round")!.click();
        if (round < 3) {
          await vi.advanceTimersByTimeAsync(3_500);
        }
      }

      // On Podium: all 3 rounds appear in the accordion, Round 1 has "ללא הגבלה",
      // and persisted host session retains all 3 roundConstraints
      const recap = root.querySelector<HTMLElement>("#podium-round-recap")!;
      expect(recap).not.toBeNull();
      expect(recap.querySelectorAll("[data-recap-round]").length).toBe(3);
      expect(recap.querySelector("#recap-round-trigger-1")?.textContent).toContain("ללא הגבלה");
      const podiumSaved = loadHostSession();
      expect(Object.keys(podiumSaved?.room.roundConstraints ?? {})).toEqual(["1", "2", "3"]);
      expect(podiumSaved?.room.roundConstraints?.[1]).toBe("none");

      // Expand Round 1 and verify players are listed
      recap.querySelector<HTMLButtonElement>("#recap-round-trigger-1")!.click();
      const panel1 = recap.querySelector<HTMLElement>("#recap-round-panel-1")!;
      expect(panel1.hidden).toBe(false);
      expect(panel1.querySelectorAll("[data-recap-player-id]").length).toBeGreaterThanOrEqual(2);

      // Click Play Again -> saved host session resets roundConstraints & roundResults to {}
      root.querySelector<HTMLButtonElement>("#btn-play-again")!.click();
      const saved = loadHostSession();
      expect(saved?.room.roundConstraints).toEqual({});
      expect(saved?.room.roundResults).toEqual({});

      dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("preserves full podium round recap across host reload and labels skipped rounds distinctly from empty rounds", () => {
    const now = Date.now();
    const room = createRoomState("SKP04", { roundsCount: 5 });
    room.phase = "podium";
    room.round = 4;
    room.players = {
      p1: makePlayer({ id: "p1", nickname: "נועה", score: 100, isHost: true }),
      p2: makePlayer({ id: "p2", nickname: "עומר", score: 70 }),
    };
    room.roundConstraints = {
      1: "none",
      2: "starts_alef",
      3: "ends_he",
      4: "short_3",
    };
    room.skippedRounds = [2, 3];
    room.roundResults = {
      1: [
        {
          playerId: "p1",
          nickname: "נועה",
          submittedName: "אליעזר",
          canonicalName: "אליעזר",
          count: 420,
          status: "valid",
          rank: 1,
          basePoints: 100,
          rarityBonus: 0,
          points: 100,
          rarityTier: "rare",
          rarityPct: 72,
          source: "local_db",
        },
      ],
      2: [],
      // Round 3 intentionally omitted from roundResults to verify skippedRounds-only edge case
      4: [],
    };

    try {
      saveHostSession({
        roomCode: "SKP04",
        relayHostToken: "host_tok_skp04",
        hostNickname: "נועה",
        localPlayerId: "p1",
        room,
        savedAt: now,
      });

      const resumed = loadHostSession();
      expect(resumed).not.toBeNull();
      expect(Object.keys(resumed!.room.roundResults)).toEqual(["1", "2", "4"]);

      const peerRoom = sanitizeRoomForPeer(resumed!.room, "p2");
      const podium = createPodiumScreen(
        peerRoom,
        "player",
        "p2",
        "https://namesis.app/?room=SKP04",
        {
          onPlayAgain: vi.fn(),
          onReturnHome: vi.fn(),
          onNotify: vi.fn(),
          onPlayCue: vi.fn(),
        },
      );
      root.appendChild(podium.element);

      const recapSection = podium.element.querySelector<HTMLElement>("#podium-round-recap")!;
      expect(recapSection).not.toBeNull();

      const roundWrappers = Array.from(
        recapSection.querySelectorAll<HTMLElement>("[data-recap-round]"),
      );
      expect(roundWrappers.map((el) => el.dataset["recapRound"])).toEqual(["1", "2", "3", "4"]);

      // Round 1 preserved after host reload
      const trigger1 = podium.element.querySelector<HTMLButtonElement>("#recap-round-trigger-1")!;
      expect(trigger1.textContent).toContain("נועה");
      expect(trigger1.textContent).toContain("💎 אליעזר");
      expect(trigger1.querySelector("[data-recap-skipped]")).toBeNull();

      // Rounds 2 (empty array in roundResults) and 3 (absent from roundResults) show amber skipped label and notice
      for (const skippedRound of [2, 3]) {
        const trigger = podium.element.querySelector<HTMLButtonElement>(
          `#recap-round-trigger-${skippedRound}`,
        )!;
        const skippedBadge = trigger.querySelector<HTMLElement>("[data-recap-skipped]");
        expect(skippedBadge).not.toBeNull();
        expect(skippedBadge?.textContent).toBe("סיבוב דולג (0 נק׳)");
        expect(skippedBadge?.className).toContain("amber");
        expect(trigger.textContent).not.toContain("ללא מנצח");

        trigger.click();
        const panel = podium.element.querySelector<HTMLElement>(
          `#recap-round-panel-${skippedRound}`,
        )!;
        expect(panel.hidden).toBe(false);
        const notice = panel.querySelector<HTMLElement>(
          `[data-recap-skipped-notice="${skippedRound}"]`,
        );
        expect(notice).not.toBeNull();
        expect(notice?.textContent).toContain("הסיבוב דולג על ידי המארח (0 נק׳)");
        expect(notice?.textContent).toContain("לא חולקו נקודות בסיבוב זה עקב תקלת חישוב.");
        expect(panel.textContent).not.toContain("לא נרשמו הגשות בסיבוב זה");
      }

      // Round 4 (normal empty-submission round without skippedRounds entry) preserves existing copy
      const trigger4 = podium.element.querySelector<HTMLButtonElement>("#recap-round-trigger-4")!;
      expect(trigger4.querySelector("[data-recap-skipped]")).toBeNull();
      expect(trigger4.textContent).toContain("ללא מנצח");
      trigger4.click();
      const panel4 = podium.element.querySelector<HTMLElement>("#recap-round-panel-4")!;
      expect(panel4.hidden).toBe(false);
      expect(panel4.querySelector("[data-recap-skipped-notice]")).toBeNull();
      expect(panel4.textContent).toContain("לא נרשמו הגשות בסיבוב זה");
    } finally {
      clearHostSession();
    }
  });

  it("renders Solo Lobby #inp-host-nick as a standalone bordered .namesis-input without text-end and with an external label above the identity row", () => {
    const room = createRoomState("SOL01");
    room.settings.hostPlays = true;
    const lobby = createLobbyScreen(
      room,
      "host",
      null,
      "ready",
      "https://namesis.app/",
      "שחקן",
      {
        onUpdateSettings: vi.fn(),
        onToggleHostPlays: vi.fn(),
        onHostNicknameChange: vi.fn(),
        onAddBot: vi.fn(),
        onKickPlayer: vi.fn(),
        onStartGame: vi.fn(),
        onNotify: vi.fn(),
      },
      { soloMode: true },
    );
    root.appendChild(lobby.element);

    const nickInput = lobby.element.querySelector<HTMLInputElement>("#inp-host-nick");
    expect(nickInput).not.toBeNull();
    expect(nickInput?.classList.contains("namesis-input")).toBe(true);
    expect(nickInput?.classList.contains("min-h-[48px]")).toBe(true);
    expect(nickInput?.classList.contains("focus:border-amber-400")).toBe(true);
    expect(nickInput?.classList.contains("focus:outline-none")).toBe(false);
    expect(nickInput?.classList.contains("border-0")).toBe(false);
    expect(nickInput?.classList.contains("bg-transparent")).toBe(false);
    expect(nickInput?.classList.contains("p-0")).toBe(false);
    expect(nickInput?.classList.contains("text-end")).toBe(false);

    const inputGroup = nickInput?.parentElement;
    const identityRow = inputGroup?.parentElement;
    expect(inputGroup).not.toBeNull();
    expect(identityRow).not.toBeNull();
    expect(identityRow?.classList.contains("namesis-input")).toBe(false);
    expect(identityRow?.children.length).toBe(2);
    expect(identityRow?.children[0]?.id).toBe("btn-solo-avatar-toggle");
    expect(identityRow?.children[1]).toBe(inputGroup);
    expect(inputGroup?.querySelector("#btn-solo-nick-random")).not.toBeNull();
    expect(lobby.element.querySelector("#btn-solo-avatar-random")).toBeNull();

    const label = lobby.element.querySelector<HTMLLabelElement>('label[for="inp-host-nick"]');
    expect(label).not.toBeNull();
    expect(label?.classList.contains("block")).toBe(true);
    expect(identityRow?.contains(label as Node)).toBe(false);
    expect(label?.nextElementSibling).toBe(identityRow);

    lobby.dispose();
  });

  it("defines 2px #fcd34d :focus-visible rules for runtime error banner buttons in #namesis-boot-styles", () => {
    const html = readFileSync(resolve(process.cwd(), "index.html"), "utf8");
    const bootStyleMatch = html.match(/<style id="namesis-boot-styles">([\s\S]*?)<\/style>/);
    expect(bootStyleMatch).not.toBeNull();
    const bootCss = bootStyleMatch?.[1] ?? "";

    expect(bootCss).toMatch(
      /\.namesis-boot-btn:focus-visible,\s*\.namesis-error-banner-reload:focus-visible,\s*\.namesis-error-banner-dismiss:focus-visible\s*\{[^}]*outline:\s*2px solid #fcd34d;[^}]*outline-offset:\s*2px;[^}]*\}/,
    );
  });
});
