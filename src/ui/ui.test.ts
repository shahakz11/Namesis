import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NAMES_DB_COUNT } from "@/data/namesDb";
import { createNameDatabase, createRoomState } from "@/engine";
import {
  buildInviteUrl,
  clearPlayerSession,
  createClientTransport,
  isLocalhostUrl,
  loadPlayerSession,
  sanitizeBaseUrl,
  savePlayerSession,
} from "@/network";
import type { Player, RoomState, RoundResult } from "@/types";
import {
  buildNameInsightsBody,
  createHomeScreen,
  createInputScreen,
  createLobbyScreen,
  createPodiumScreen,
  createResultsScreen,
  createWinnerInsightsCard,
  escapeHtml,
  mountNamesisApp,
  openExitConfirmModal,
  openHowToPlayModal,
  setFieldError,
} from "./index";
import type { NameInsights } from "../data/nameInsights";

// Mock qrcode & canvas-confetti for fast hermetic jsdom tests
vi.mock("qrcode", () => ({
  default: {
    toDataURL: vi.fn(async () => "data:image/png;base64,MOCK_QR"),
  },
}));

vi.mock("canvas-confetti", () => ({
  default: vi.fn(() => null),
}));

const MOCK_INSIGHTS_MAP: Record<string, NameInsights> = {
  עתליה: {
    name: "עתליה",
    total: 885,
    gender: { male: 15, female: 870 },
    sectors: { jewish: 880, muslim: 5, christian: 0, druze: 0 },
    decades: [
      { label: "שנות ה-50", shortLabel: "50s", startYear: 1949, endYear: 1959, count: 40 },
      { label: "שנות ה-60", shortLabel: "60s", startYear: 1960, endYear: 1969, count: 65 },
      { label: "שנות ה-70", shortLabel: "70s", startYear: 1970, endYear: 1979, count: 95 },
      { label: "שנות ה-80", shortLabel: "80s", startYear: 1980, endYear: 1989, count: 120 },
      { label: "שנות ה-90", shortLabel: "90s", startYear: 1990, endYear: 1999, count: 140 },
      { label: "שנות ה-2000", shortLabel: "2000s", startYear: 2000, endYear: 2009, count: 175 },
      { label: "שנות ה-2010", shortLabel: "2010s", startYear: 2010, endYear: 2019, count: 190 },
      { label: "2020–2024", shortLabel: "2020+", startYear: 2020, endYear: 2024, count: 60 },
    ],
    peakYear: 2018,
    peakYearCount: 42,
  },
};

vi.mock("../data/nameInsights", () => ({
  loadNameInsights: vi.fn(async (rawName: string) => MOCK_INSIGHTS_MAP[rawName] ?? null),
  preloadNameInsights: vi.fn(),
}));

vi.mock("@/engine", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/engine")>();
  return {
    ...actual,
    createNameDatabase: vi.fn(actual.createNameDatabase),
  };
});

// Mock network transport so UI tests remain 100% hermetic (no real PeerJS / sockets)
vi.mock("@/network", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/network")>();
  return {
    ...actual,
    createHostTransport: vi.fn((callbacks) => {
      let currentCode = "";
      return {
        get status() {
          return "ready" as const;
        },
        get roomCode() {
          return currentCode;
        },
        start(code: string) {
          currentCode = code;
          callbacks.onPeerStatusChange("ready", code);
        },
        broadcast: vi.fn(),
        kickPeer: vi.fn(),
        dispose: vi.fn(),
      };
    }),
    createClientTransport: vi.fn(() => ({
      get status() {
        return "connecting" as const;
      },
      connect: vi.fn(),
      submitGuess: vi.fn(),
      leave: vi.fn(),
      dispose: vi.fn(),
    })),
  };
});

function makePlayer(overrides: Partial<Player> & { id: string; nickname: string }): Player {
  return {
    score: 0,
    isBot: false,
    isHost: false,
    connected: true,
    joinedMidRound: false,
    streak: 0,
    validRounds: 0,
    firstPlaceCount: 0,
    bestRarityCount: null,
    ...overrides,
  };
}

describe("UI Security & XSS Helpers", () => {
  it("escapes all HTML special characters and attribute breakout vectors", () => {
    expect(escapeHtml('<img src=x onerror=alert(1)>')).toBe(
      "&lt;img src=x onerror=alert(1)&gt;",
    );
    expect(escapeHtml('" onmouseover="alert(1)')).toBe(
      "&quot; onmouseover=&quot;alert(1)",
    );
    expect(escapeHtml("רמב\"ם & 'פלמ\"ח'")).toBe(
      "רמב&quot;ם &amp; &#39;פלמ&quot;ח&#39;",
    );
  });

  it("blocks javascript:/file: URLs and strips hashes from invite links", () => {
    expect(sanitizeBaseUrl("javascript:alert(1)")).toBeNull();
    expect(sanitizeBaseUrl("data:text/html,<script>alert(1)</script>")).toBeNull();
    expect(sanitizeBaseUrl("file:///Users/test/index.html")).toBeNull();
    expect(sanitizeBaseUrl("https://namesis.app/play#secret?foo=1")).toBe(
      "https://namesis.app/play",
    );

    expect(buildInviteUrl("https://namesis.app/#hash", "K7P2M")).toBe(
      "https://namesis.app/?room=K7P2M",
    );
    expect(isLocalhostUrl("http://localhost:5173/")).toBe(true);
    expect(isLocalhostUrl("http://127.0.0.1:4173/")).toBe(true);
    expect(isLocalhostUrl("https://namesis.app/")).toBe(false);
  });
});

describe("XSS-Safe Rendering, Focus Stability & Accessibility", () => {
  let root: HTMLElement;

  beforeEach(() => {
    root = document.createElement("div");
    document.body.appendChild(root);
    window.history.replaceState({}, "", "/");
  });

  afterEach(() => {
    root.remove();
    vi.useRealTimers();
    localStorage.clear();
    sessionStorage.clear();
  });

  it("rejects malicious ?room= query param without injecting HTML or fake deep-link", () => {
    window.history.replaceState({}, "", "/?room=%3Cimg%20src=x%20onerror=alert(1)%3E");
    const dispose = mountNamesisApp(root);

    expect(root.querySelector("img")).toBeNull();
    expect(root.querySelector("script")).toBeNull();
    expect(root.textContent).not.toContain("IMGSRC");
    expect(root.textContent).toContain("הצטרפות לחדר קיים");

    const roomInput = root.querySelector<HTMLInputElement>("#inp-room");
    expect(roomInput).not.toBeNull();
    expect(roomInput?.value).toBe("");

    // Exit button MUST be hidden on Home screen (native hidden attr beats Tailwind v4 inline-flex)
    const exitBtn = root.querySelector<HTMLButtonElement>("#btn-exit-room");
    expect(exitBtn?.hidden).toBe(true);

    dispose();
  });

  it("hides #btn-skip-reveal via native hidden attribute after clicking skip", () => {
    const room = createRoomState("SKIP1", { hostPlays: false });
    room.players["p1"] = makePlayer({ id: "p1", nickname: "יעל", score: 100 });
    room.roundResults[1] = [
      {
        playerId: "p1",
        nickname: "יעל",
        submittedName: "עתליה",
        canonicalName: "עתליה",
        count: 885,
        status: "valid",
        rank: 1,
        basePoints: 100,
        rarityBonus: 0,
        points: 100,
        rarityTier: "very_rare",
        rarityPct: 41,
        source: "local_db",
      },
    ];

    const resultsView = createResultsScreen(room, "host", null, new Map(), {
      onNextRound: vi.fn(),
      onPlayCue: vi.fn(),
    });
    root.replaceChildren(resultsView.element);

    const skipBtn = root.querySelector<HTMLButtonElement>("#btn-skip-reveal");
    expect(skipBtn).not.toBeNull();
    expect(skipBtn?.hidden).toBe(false);
    skipBtn!.click();
    expect(skipBtn?.hidden).toBe(true);

    resultsView.dispose();
  });

  it("renders untrusted nicknames and guesses safely via textContent across Lobby, Results & Podium", () => {
    const xssNick = '<img src=x onerror=alert(1)>" onclick="evil()';
    const xssGuess = "<script>window.__pwned=1</script>";

    const room: RoomState = createRoomState("ABCDE", { hostPlays: false });
    room.players["p1"] = makePlayer({ id: "p1", nickname: xssNick, score: 115, firstPlaceCount: 1, validRounds: 1, bestRarityCount: 9 });
    room.players["p2"] = makePlayer({ id: "p2", nickname: "יעל", score: 70, validRounds: 1 });
    room.rarestOverall = {
      name: xssGuess,
      count: 9,
      playerId: "p1",
      nickname: xssNick,
      round: 1,
    };

    const results: RoundResult[] = [
      {
        playerId: "p1",
        nickname: xssNick,
        submittedName: xssGuess,
        canonicalName: xssGuess,
        count: 9,
        status: "valid",
        rank: 1,
        basePoints: 100,
        rarityBonus: 15,
        points: 115,
        rarityTier: "legendary",
        rarityPct: 81,
        source: "local_db",
      },
      {
        playerId: "p2",
        nickname: "יעל",
        submittedName: "דוד",
        canonicalName: "דוד",
        count: 94200,
        status: "duplicate",
        rank: null,
        basePoints: 0,
        rarityBonus: 0,
        points: 0,
        rarityTier: "mainstream",
        rarityPct: 8,
        duplicateWith: ["תומר"],
        source: "local_db",
      },
    ];
    room.roundResults[1] = results;

    // Lobby check
    const lobby = createLobbyScreen(room, "host", null, "ready", "https://namesis.app/", "מארח", {
      onUpdateSettings: vi.fn(),
      onToggleHostPlays: vi.fn(),
      onHostNicknameChange: vi.fn(),
      onAddBot: vi.fn(),
      onKickPlayer: vi.fn(),
      onStartGame: vi.fn(),
      onNotify: vi.fn(),
    });
    root.replaceChildren(lobby.element);
    expect(root.querySelector("script")).toBeNull();
    // Only the QR <img> should exist in lobby, never an injected xss <img>
    expect(root.querySelectorAll("img").length).toBe(1);
    expect(root.textContent).toContain(xssNick);
    // Lobby must NOT contain "סגנון אילוצים", custom constraint dropdown, or removed "אפשרויות מתקדמות"
    expect(root.textContent).not.toContain("סגנון אילוצים");
    expect(root.querySelector("#sel-constraint")).toBeNull();
    expect(root.textContent).not.toContain("אפשרויות מתקדמות");
    expect(root.querySelector("details")).toBeNull();
    expect(root.querySelector("#inp-base-url")).toBeNull();
    expect(root.querySelector("#inp-custom-db")).toBeNull();

    // Results check (also verifies neutral `0` points, NOT `+0`, and rarityBonus breakdown)
    const resultsView = createResultsScreen(room, "host", null, new Map(), {
      onNextRound: vi.fn(),
      onPlayCue: vi.fn(),
    });
    root.replaceChildren(resultsView.element);
    expect(root.querySelector("script")).toBeNull();
    expect(root.querySelector("img")).toBeNull();
    expect(root.textContent).toContain(xssNick);
    expect(root.textContent).toContain(xssGuess);
    expect(root.textContent).toContain("+115");
    expect(root.textContent).toContain("100 + 15 💎");
    expect(root.textContent).not.toContain("+0");
    resultsView.dispose();

    // Podium check (also verifies mobile-first 1st place ordering!)
    const podium = createPodiumScreen(room, "host", null, "https://namesis.app/?room=ABCDE", {
      onPlayAgain: vi.fn(),
      onReturnHome: vi.fn(),
      onNotify: vi.fn(),
      onPlayCue: vi.fn(),
    });
    root.replaceChildren(podium.element);
    expect(root.querySelector("script")).toBeNull();
    expect(root.querySelector("img")).toBeNull();
    expect(root.textContent).toContain(xssNick);
    expect(root.textContent).toContain(xssGuess);

    const firstSlot = root.querySelector<HTMLElement>('[data-podium-slot="1"]');
    const secondSlot = root.querySelector<HTMLElement>('[data-podium-slot="2"]');
    expect(firstSlot?.className).toContain("order-1");
    expect(firstSlot?.className).toContain("sm:order-2");
    expect(secondSlot?.className).toContain("order-2");
    expect(secondSlot?.className).toContain("sm:order-1");
  });

  it("preserves #inp-guess element identity, value, and focus across timer ticks and peer sync updates (zero focus loss)", () => {
    const room = createRoomState("K7P2M", { hostPlays: true, roundDurationSec: 30 });
    room.phase = "input";
    room.roundRemainingMs = 30000;
    room.players["p1"] = makePlayer({ id: "p1", nickname: "אני", isHost: true });
    room.players["p2"] = makePlayer({ id: "p2", nickname: "יעל (בוט)", isBot: true });

    const inputView = createInputScreen(room, "host", "p1", {
      onSubmitGuess: vi.fn(),
      onFinishRoundEarly: vi.fn(),
      onKickPlayer: vi.fn(),
    });
    root.appendChild(inputView.element);

    const inputEl = root.querySelector<HTMLInputElement>("#inp-guess");
    expect(inputEl).not.toBeNull();
    inputEl!.focus();
    inputEl!.value = "עתל";
    inputEl!.dispatchEvent(new Event("input", { bubbles: true }));

    // Simulate timer ticking and another player submitting via SYNC_ROOM
    inputView.updateTimer(24500, 30000);
    room.submittedPlayerIds = ["p2"];
    inputView.patchRoom(room);
    inputView.updateTimer(4200, 30000);

    const inputAfter = root.querySelector<HTMLInputElement>("#inp-guess");
    expect(inputAfter).toBe(inputEl);
    expect(document.activeElement).toBe(inputEl);
    expect(inputAfter?.value).toBe("עתל");
    expect(root.querySelector("#timer-seconds")?.textContent).toBe("5");
    expect(root.querySelector("#submitted-counter")?.textContent).toContain("1 מתוך 2");
  });

  it("shows NO live typing valid/exists feedback pill on #inp-guess and only validates basic Hebrew syntax on submit", () => {
    const onSubmitGuess = vi.fn();
    const room = createRoomState("NOLIV", { hostPlays: true, roundDurationSec: 30 });
    room.phase = "input";
    room.constraint = "starts_alef";
    room.roundRemainingMs = 30000;
    room.players["p1"] = makePlayer({ id: "p1", nickname: "אני", isHost: true });

    const inputView = createInputScreen(room, "host", "p1", {
      onSubmitGuess,
      onFinishRoundEarly: vi.fn(),
      onKickPlayer: vi.fn(),
    });
    root.appendChild(inputView.element);

    // No live validation pill exists in DOM
    expect(root.querySelector("#live-validation-pill")).toBeNull();
    expect(root.textContent).not.toContain("עומד באילוץ");
    expect(root.textContent).not.toContain("שם תקין");

    const inputEl = root.querySelector<HTMLInputElement>("#inp-guess")!;
    const submitBtn = root.querySelector<HTMLButtonElement>("#btn-submit-guess")!;
    const form = submitBtn.closest("form")!;

    // Typing a valid or invalid name produces ZERO live feedback badges
    for (const sample of ["אברהם", "דוד", "שםלאקיים", "David"]) {
      inputEl.value = sample;
      inputEl.dispatchEvent(new Event("input", { bubbles: true }));
      expect(root.querySelector("#live-validation-pill")).toBeNull();
      expect(root.textContent).not.toContain("עומד באילוץ");
      expect(root.textContent).not.toContain("שם תקין");
      const errEl = root.querySelector<HTMLElement>("#submit-error-msg");
      expect(errEl?.hidden).toBe(true);
    }

    // Submitting empty string shows simple submit-time error
    inputEl.value = "   ";
    form.dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));
    expect(onSubmitGuess).not.toHaveBeenCalled();
    expect(root.querySelector<HTMLElement>("#submit-error-msg")?.hidden).toBe(false);

    // Submitting non-Hebrew characters shows simple submit-time error
    inputEl.value = "David123";
    form.dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));
    expect(onSubmitGuess).not.toHaveBeenCalled();
    expect(root.querySelector<HTMLElement>("#submit-error-msg")?.textContent).toContain("אותיות בעברית בלבד");

    // Editing clears the submit-time error without showing any live valid badge
    inputEl.value = "דוד";
    inputEl.dispatchEvent(new Event("input", { bubbles: true }));
    expect(root.querySelector<HTMLElement>("#submit-error-msg")?.hidden).toBe(true);

    // Submitting a Hebrew name (even if it does not match starts_alef) is allowed client-side (zero spoiler!)
    form.dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));
    expect(onSubmitGuess).toHaveBeenCalledWith("דוד");
  });

  it("hides constraint mode in both Host and Player lobby views and renders dynamic CBS DB count on Home", () => {
    const dbFactoryMock = vi.mocked(createNameDatabase);
    dbFactoryMock.mockClear();

    const dispose = mountNamesisApp(root);
    expect(dbFactoryMock).not.toHaveBeenCalled();
    expect(root.textContent).toContain("מאגר הלמ״ס המלא");
    expect(root.textContent).toContain(NAMES_DB_COUNT.toLocaleString("he-IL"));
    dispose();

    const room = createRoomState("PLAYR", { hostPlays: false });
    const playerLobby = createLobbyScreen(room, "player", "p2", "ready", "https://namesis.app/", "מארח", {
      onUpdateSettings: vi.fn(),
      onToggleHostPlays: vi.fn(),
      onHostNicknameChange: vi.fn(),
      onAddBot: vi.fn(),
      onKickPlayer: vi.fn(),
      onStartGame: vi.fn(),
      onNotify: vi.fn(),
    });
    root.replaceChildren(playerLobby.element);
    expect(root.textContent).not.toContain("סגנון אילוצים");
    expect(root.textContent).not.toContain("אילוצים:");
    expect(root.textContent).not.toContain("אפשרויות מתקדמות");
  });

  it("opens accessible How-to-Play and Exit modals with ARIA roles, Escape close, and focus restore", () => {
    const triggerBtn = document.createElement("button");
    triggerBtn.textContent = "פתח";
    root.appendChild(triggerBtn);
    triggerBtn.focus();

    const modal = openHowToPlayModal(root);
    const dialog = root.querySelector('[role="dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.getAttribute("aria-modal")).toBe("true");
    expect(dialog?.getAttribute("aria-labelledby")).toBe("modal-how-to-play-title");

    // Escape closes modal and restores focus to trigger
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(root.querySelector('[role="dialog"]')).toBeNull();
    expect(document.activeElement).toBe(triggerBtn);
    modal.close();

    // Exit confirm modal
    const onConfirm = vi.fn();
    openExitConfirmModal(root, { isHost: true, onConfirm });
    const exitDialog = root.querySelector('[role="dialog"]');
    expect(exitDialog?.getAttribute("aria-modal")).toBe("true");
    const confirmBtn = root.querySelector<HTMLButtonElement>("#btn-confirm-exit");
    confirmBtn?.click();
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(root.querySelector('[role="dialog"]')).toBeNull();
  });

  it("runs Solo Quick Play, hostPlays toggle without ghosts, and mute toggle without wiping DOM", async () => {
    vi.useFakeTimers();
    const dispose = mountNamesisApp(root);

    // 1-click Solo Quick Play from Home
    const exitBtn = root.querySelector<HTMLButtonElement>("#btn-exit-room");
    expect(exitBtn?.hidden).toBe(true);
    const soloBtn = root.querySelector<HTMLButtonElement>("#btn-solo-quick-play");
    expect(soloBtn).not.toBeNull();
    soloBtn!.click();
    expect(exitBtn?.hidden).toBe(false);

    // Lobby mounted with 1 host player + 3 bots = 4 players
    expect(root.querySelectorAll("#player-list > li").length).toBe(4);
    expect(root.querySelector("#peer-status-badge")?.textContent).toContain("חיבור חי");

    // Toggling hostPlays OFF removes host cleanly (3 bots left, no ghost player!)
    const hostSwitch = root.querySelector<HTMLButtonElement>("#btn-toggle-host-plays");
    expect(hostSwitch?.getAttribute("aria-checked")).toBe("true");
    hostSwitch!.click();
    expect(hostSwitch?.getAttribute("aria-checked")).toBe("false");
    expect(root.querySelectorAll("#player-list > li").length).toBe(3);

    // Toggle back ON -> 4 players again
    hostSwitch!.click();
    expect(hostSwitch?.getAttribute("aria-checked")).toBe("true");
    expect(root.querySelectorAll("#player-list > li").length).toBe(4);

    // Start game -> Countdown -> Input
    const startBtn = root.querySelector<HTMLButtonElement>("#btn-start-game");
    expect(startBtn?.disabled).toBe(false);
    startBtn!.click();

    expect(root.querySelector("#countdown-number")?.textContent).toBe("3");

    // Advance past 3s countdown into Input phase
    vi.advanceTimersByTime(3200);
    const guessInput = root.querySelector<HTMLInputElement>("#inp-guess");
    expect(guessInput).not.toBeNull();

    // Mute toggle MUST NOT destroy #inp-guess!
    const muteBtn = root.querySelector<HTMLButtonElement>("#btn-mute");
    expect(muteBtn?.className).toContain("min-h-[44px]");
    muteBtn!.click();
    expect(muteBtn?.getAttribute("aria-pressed")).toBe("true");
    expect(root.querySelector("#inp-guess")).toBe(guessInput);

    // Type and submit a valid Israeli name
    guessInput!.value = "עתליה";
    guessInput!.dispatchEvent(new Event("input", { bubbles: true }));
    const submitBtn = root.querySelector<HTMLButtonElement>("#btn-submit-guess");
    expect(submitBtn?.disabled).toBe(false);
    submitBtn!.closest("form")!.dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));

    // Locked confirmation card appears
    expect(root.textContent).toContain("הניחוש נשלח");

    // Advance timers so bots finish and round finalizes to Results
    await vi.advanceTimersByTimeAsync(31_000);
    expect(root.textContent).toContain("חשיפת הנדירות");

    dispose();
  });

  it("shows resume active game banner on Home for saved session and clears it on dismiss or intentional exit", () => {
    savePlayerSession({
      roomCode: "REJN1",
      playerId: "p_saved_1",
      nickname: "נועה",
      savedAt: Date.now(),
    });

    const dispose = mountNamesisApp(root);

    const banner = root.querySelector<HTMLElement>("#resume-session-banner");
    expect(banner).not.toBeNull();
    expect(banner?.textContent).toContain("חזרה למשחק הפעיל");
    expect(banner?.textContent).toContain("יצאת בטעות מחדר REJN1? חזור למשחק כ-נועה");
    expect(root.querySelector<HTMLButtonElement>("#btn-resume-session")?.textContent).toContain(
      "חזור למשחק",
    );

    // Also pre-fills room code & nickname inputs
    expect(root.querySelector<HTMLInputElement>("#inp-room")?.value).toBe("REJN1");
    expect(root.querySelector<HTMLInputElement>("#inp-nick")?.value).toBe("נועה");

    // Dismissing removes banner and clears saved session
    root.querySelector<HTMLButtonElement>("#btn-dismiss-resume")!.click();
    expect(root.querySelector("#resume-session-banner")).toBeNull();
    expect(loadPlayerSession()).toBeNull();
    dispose();

    // Intentional exit from a room clears saved session and ?room= URL param
    savePlayerSession({
      roomCode: "EXIT1",
      playerId: "p_saved_2",
      nickname: "דני",
      savedAt: Date.now(),
    });
    window.history.replaceState({}, "", "/?room=EXIT1");

    const dispose2 = mountNamesisApp(root);
    // Start a room via solo quick play then intentionally exit via confirm modal
    root.querySelector<HTMLButtonElement>("#btn-solo-quick-play")!.click();
    root.querySelector<HTMLButtonElement>("#btn-exit-room")!.click();
    root.querySelector<HTMLButtonElement>("#btn-confirm-exit")!.click();

    expect(loadPlayerSession()).toBeNull();
    expect(window.location.search).toBe("");
    expect(root.querySelector("#resume-session-banner")).toBeNull();

    clearPlayerSession();
    dispose2();
  });

  it("auto-rejoins on startup when ?room=CODE matches saved player session and guards beforeunload during active rounds", () => {
    const clientMock = vi.mocked(createClientTransport);
    clientMock.mockClear();

    savePlayerSession({
      roomCode: "AUTO7",
      playerId: "p_auto_7",
      nickname: "איתי",
      savedAt: Date.now(),
    });
    window.history.replaceState({}, "", "/?room=AUTO7");

    const dispose = mountNamesisApp(root);

    expect(clientMock).toHaveBeenCalledTimes(1);
    const transportInstance = clientMock.mock.results[0]?.value as {
      connect: ReturnType<typeof vi.fn>;
    };
    expect(transportInstance.connect).toHaveBeenCalledWith("AUTO7", "p_auto_7", "איתי", true);
    dispose();

    // Verify beforeunload is NOT prevented in lobby, IS prevented in input phase, and cleaned up on dispose
    vi.useFakeTimers();
    clearPlayerSession();
    window.history.replaceState({}, "", "/");
    const dispose2 = mountNamesisApp(root);
    root.querySelector<HTMLButtonElement>("#btn-solo-quick-play")!.click();

    const lobbyUnload = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(lobbyUnload);
    expect(lobbyUnload.defaultPrevented).toBe(false);

    // Start game -> countdown (active game!)
    root.querySelector<HTMLButtonElement>("#btn-start-game")!.click();
    const activeUnload = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(activeUnload);
    expect(activeUnload.defaultPrevented).toBe(true);

    // After dispose, listener is removed
    dispose2();
    const afterDisposeUnload = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(afterDisposeUnload);
    expect(afterDisposeUnload.defaultPrevented).toBe(false);
  });

  it("renders CBS rarity tier badges strictly from res.rarityTier (independent of player rank)", () => {
    const room = createRoomState("TIER1", { hostPlays: false });
    room.players["p1"] = makePlayer({ id: "p1", nickname: "מנצח נפוץ", score: 100 });
    room.players["p2"] = makePlayer({ id: "p2", nickname: "נפסל באילוץ", score: 0 });
    room.roundResults[1] = [
      {
        playerId: "p1",
        nickname: "מנצח נפוץ",
        submittedName: "דוד",
        canonicalName: "דוד",
        count: 94200,
        status: "valid",
        rank: 1,
        basePoints: 100,
        rarityBonus: 0,
        points: 100,
        rarityTier: "mainstream",
        rarityPct: 8,
        source: "local_db",
      },
      {
        playerId: "p2",
        nickname: "נפסל באילוץ",
        submittedName: "אחיתופל",
        canonicalName: "אחיתופל",
        count: 9,
        status: "invalid_constraint",
        rank: null,
        basePoints: 0,
        rarityBonus: 0,
        points: 0,
        rarityTier: "legendary",
        rarityPct: 92,
        source: "local_db",
      },
    ];

    const resultsView = createResultsScreen(room, "host", null, new Map(), {
      onNextRound: vi.fn(),
      onPlayCue: vi.fn(),
    });
    root.replaceChildren(resultsView.element);

    // 1st-place winner with mainstream name MUST show "🥇 מקום 1" AND "נפוץ 😅" (NOT "נדיר")
    const p1Card = root.querySelector<HTMLElement>('[data-result-player-id="p1"]')!;
    expect(p1Card.querySelector('[data-rank-badge="true"]')?.textContent).toBe("🥇 מקום 1");
    const p1TierBadge = p1Card.querySelector<HTMLElement>('[data-rarity-tier="mainstream"]');
    expect(p1TierBadge).not.toBeNull();
    expect(p1TierBadge?.textContent).toBe("נפוץ 😅");
    expect(p1Card.textContent).not.toContain("נדיר");

    // Any CBS name (count > 0), even if invalid_constraint, still displays its CBS rarity tier badge
    const p2Card = root.querySelector<HTMLElement>('[data-result-player-id="p2"]')!;
    expect(p2Card.querySelector('[data-rank-badge="true"]')?.textContent).toBe("לא עמד באילוץ");
    const p2TierBadge = p2Card.querySelector<HTMLElement>('[data-rarity-tier="legendary"]');
    expect(p2TierBadge).not.toBeNull();
    expect(p2TierBadge?.textContent).toBe("אגדי 💎");

    resultsView.dispose();
  });

  it("shows waiting banner and demoted secondary exit button for guests on Podium without #btn-play-again", () => {
    const room = createRoomState("PODG1", { hostPlays: true });
    room.phase = "podium";
    room.players["p_host"] = makePlayer({ id: "p_host", nickname: "מארח", isHost: true, score: 240 });
    room.players["p_guest"] = makePlayer({ id: "p_guest", nickname: "נועה", score: 185 });

    const onPlayAgain = vi.fn();
    const onReturnHome = vi.fn();
    const podium = createPodiumScreen(room, "player", "p_guest", "https://namesis.app/?room=PODG1", {
      onPlayAgain,
      onReturnHome,
      onNotify: vi.fn(),
      onPlayCue: vi.fn(),
    });
    root.replaceChildren(podium.element);

    // Guest sees waiting banner with role="status" and rematch notice, no #btn-play-again
    const waitingBanner = root.querySelector<HTMLElement>("#podium-guest-waiting");
    expect(waitingBanner).not.toBeNull();
    expect(waitingBanner?.getAttribute("role")).toBe("status");
    expect(waitingBanner?.className).toContain("glass-card");
    expect(waitingBanner?.textContent).toContain("ממתינים למארח");
    expect(waitingBanner?.textContent).toContain("הישארו בחדר");
    expect(root.querySelector("#btn-play-again")).toBeNull();

    // Share button remains present
    expect(root.querySelector<HTMLButtonElement>("#btn-share-summary")).not.toBeNull();

    // Home/exit button is demoted (not flex-1, smaller secondary styling) and still triggers onReturnHome
    const homeBtn = root.querySelector<HTMLButtonElement>("#btn-podium-home");
    expect(homeBtn).not.toBeNull();
    expect(homeBtn?.className).not.toContain("flex-1");
    expect(homeBtn?.className).toContain("min-h-[44px]");
    homeBtn!.click();
    expect(onReturnHome).toHaveBeenCalledTimes(1);
    expect(onPlayAgain).not.toHaveBeenCalled();
  });

  it("shows #btn-play-again and full host home button on Podium without guest waiting banner for hosts", () => {
    const room = createRoomState("PODH1", { hostPlays: true });
    room.phase = "podium";
    room.players["p_host"] = makePlayer({ id: "p_host", nickname: "מארח", isHost: true, score: 240 });
    room.players["p_guest"] = makePlayer({ id: "p_guest", nickname: "נועה", score: 185 });

    const onPlayAgain = vi.fn();
    const onReturnHome = vi.fn();
    const podium = createPodiumScreen(room, "host", "p_host", "https://namesis.app/?room=PODH1", {
      onPlayAgain,
      onReturnHome,
      onNotify: vi.fn(),
      onPlayCue: vi.fn(),
    });
    root.replaceChildren(podium.element);

    // Host sees #btn-play-again and NO guest waiting banner
    expect(root.querySelector("#podium-guest-waiting")).toBeNull();
    const playAgainBtn = root.querySelector<HTMLButtonElement>("#btn-play-again");
    expect(playAgainBtn).not.toBeNull();
    expect(playAgainBtn?.textContent).toContain("משחק חדש באותו חדר");
    playAgainBtn!.click();
    expect(onPlayAgain).toHaveBeenCalledTimes(1);

    // Host retains standard side-by-side home button
    const homeBtn = root.querySelector<HTMLButtonElement>("#btn-podium-home");
    expect(homeBtn).not.toBeNull();
    expect(homeBtn?.className).toContain("flex-1");
    expect(homeBtn?.textContent).toContain("חזרה למסך הבית");
    homeBtn!.click();
    expect(onReturnHome).toHaveBeenCalledTimes(1);
  });
});

describe("Winner Name Insights Card", () => {
  let root: HTMLElement;

  beforeEach(() => {
    root = document.createElement("div");
    document.body.appendChild(root);
  });

  afterEach(() => {
    root.remove();
  });

  it("renders gender bar, non-zero sector chips, peak year pill, and SVG trend chart", () => {
    const sample: NameInsights = {
      name: "נועם",
      total: 42500,
      gender: { male: 26350, female: 16150 },
      sectors: { jewish: 41000, muslim: 1200, christian: 300, druze: 0 },
      decades: [
        { label: "שנות ה-50", shortLabel: "50s", startYear: 1949, endYear: 1959, count: 120 },
        { label: "שנות ה-60", shortLabel: "60s", startYear: 1960, endYear: 1969, count: 380 },
        { label: "שנות ה-70", shortLabel: "70s", startYear: 1970, endYear: 1979, count: 950 },
        { label: "שנות ה-80", shortLabel: "80s", startYear: 1980, endYear: 1989, count: 2400 },
        { label: "שנות ה-90", shortLabel: "90s", startYear: 1990, endYear: 1999, count: 6500 },
        { label: "שנות ה-2000", shortLabel: "2000s", startYear: 2000, endYear: 2009, count: 12500 },
        { label: "שנות ה-2010", shortLabel: "2010s", startYear: 2010, endYear: 2019, count: 14200 },
        { label: "2020–2024", shortLabel: "2020+", startYear: 2020, endYear: 2024, count: 5450 },
      ],
      peakYear: 2018,
      peakYearCount: 1420,
    };

    const body = buildNameInsightsBody(sample);
    root.appendChild(body);

    // Total badge + peak year pill
    expect(root.textContent).toContain("42,500 אנשים בישראל");
    expect(root.textContent).toContain("שיא פופולריות: 2018 (1,420)");

    // Gender split bars & formatted counts
    expect(root.querySelector('[data-gender-segment="male"]')).not.toBeNull();
    expect(root.querySelector('[data-gender-segment="female"]')).not.toBeNull();
    expect(root.textContent).toContain("בנים 62% (26,350)");
    expect(root.textContent).toContain("בנות 38% (16,150)");

    // Non-zero sectors only (druze === 0 omitted)
    expect(root.querySelector('[data-sector-chip="jewish"]')).not.toBeNull();
    expect(root.querySelector('[data-sector-chip="muslim"]')).not.toBeNull();
    expect(root.querySelector('[data-sector-chip="christian"]')).not.toBeNull();
    expect(root.querySelector('[data-sector-chip="druze"]')).toBeNull();
    expect(root.textContent).toContain("יהודים");
    expect(root.textContent).toContain("מוסלמים");
    expect(root.textContent).toContain("נוצרים ערבים");
    expect(root.textContent).not.toContain("דרוזים");

    // Chronological LTR SVG chart with 8 decade points and peak label
    const svg = root.querySelector("svg.insights-chart-svg");
    expect(svg).not.toBeNull();
    expect(svg?.closest('[dir="ltr"]')).not.toBeNull();
    expect(svg?.querySelectorAll("[data-decade-point]").length).toBe(8);
    expect(svg?.querySelector("[data-peak-decade-label]")?.textContent).toBe("14,200");
    expect(svg?.textContent).toContain("50s");
    expect(svg?.textContent).toContain("2020+");
  });

  it("silently omits the trend chart section (and renders NO fallback text) when all decade counts are 0, while keeping gender & sector splits", async () => {
    const rareSample: NameInsights = {
      name: "אחיתופל",
      total: 9,
      gender: { male: 9, female: 0 },
      sectors: { jewish: 9, muslim: 0, christian: 0, druze: 0 },
      decades: [
        { label: "שנות ה-50", shortLabel: "50s", startYear: 1949, endYear: 1959, count: 0 },
        { label: "שנות ה-60", shortLabel: "60s", startYear: 1960, endYear: 1969, count: 0 },
        { label: "שנות ה-70", shortLabel: "70s", startYear: 1970, endYear: 1979, count: 0 },
        { label: "שנות ה-80", shortLabel: "80s", startYear: 1980, endYear: 1989, count: 0 },
        { label: "שנות ה-90", shortLabel: "90s", startYear: 1990, endYear: 1999, count: 0 },
        { label: "שנות ה-2000", shortLabel: "2000s", startYear: 2000, endYear: 2009, count: 0 },
        { label: "שנות ה-2010", shortLabel: "2010s", startYear: 2010, endYear: 2019, count: 0 },
        { label: "2020–2024", shortLabel: "2020+", startYear: 2020, endYear: 2024, count: 0 },
      ],
      peakYear: null,
      peakYearCount: 0,
    };

    const body = buildNameInsightsBody(rareSample);
    root.appendChild(body);

    // No trend chart, no trend heading, and NO privacy-suppression fallback text
    expect(root.querySelector("svg.insights-chart-svg")).toBeNull();
    expect(root.querySelector("[data-insights-trend-section]")).toBeNull();
    expect(root.querySelector("[data-insights-empty-trend]")).toBeNull();
    expect(root.querySelector("[data-insights-peak-year]")).toBeNull();
    expect(root.textContent).not.toContain("הלמ״ס אינה מפרסמת");
    expect(root.textContent).not.toContain("פירוט שנתי");
    expect(root.textContent).not.toContain("גרף פופולריות");

    // Total, gender split, and sector split are still rendered cleanly
    expect(root.textContent).toContain("9 אנשים בישראל");
    expect(root.querySelector('[data-gender-segment="male"]')).not.toBeNull();
    expect(root.textContent).toContain("בנים 100% (9)");
    expect(root.querySelector('[data-sector-chip="jewish"]')).not.toBeNull();
    expect(root.textContent).toContain("יהודים 100% (9)");

    // Card stays hidden when insights is null or total <= 0
    const zeroHandle = createWinnerInsightsCard({
      winners: [{ name: "לאקיים", playerNames: ["יעל"] }],
      loader: async () => ({ ...rareSample, total: 0 }),
    });
    root.appendChild(zeroHandle.element);
    await Promise.resolve();
    await Promise.resolve();
    expect(zeroHandle.element.hidden).toBe(true);
    zeroHandle.dispose();
  });

  it("supports tied winners pill switching with >=44px touch targets and XSS-safe name display", async () => {
    const xssName = '<img src=x onerror=alert(1)>';
    const dataByName: Record<string, NameInsights> = {
      [xssName]: {
        name: xssName,
        total: 12,
        gender: { male: 12, female: 0 },
        sectors: { jewish: 12, muslim: 0, christian: 0, druze: 0 },
        decades: [
          { label: "2020–2024", shortLabel: "2020+", startYear: 2020, endYear: 2024, count: 12 },
        ],
        peakYear: 2021,
        peakYearCount: 6,
      },
      עתליה: MOCK_INSIGHTS_MAP["עתליה"]!,
    };

    const handle = createWinnerInsightsCard({
      winners: [
        { name: xssName, playerNames: ["יעל"] },
        { name: "עתליה", playerNames: ["תומר"] },
      ],
      loader: async (n) => dataByName[n] ?? null,
    });
    root.appendChild(handle.element);

    // Wait for initial async load
    await Promise.resolve();
    await Promise.resolve();

    expect(root.querySelector("#winner-insights-card")).not.toBeNull();
    expect(root.querySelector("img")).toBeNull();
    expect(root.querySelector("script")).toBeNull();
    expect(root.textContent).toContain(`מאחורי השם המנצח: ${xssName}`);

    const pills = root.querySelectorAll<HTMLButtonElement>("[data-winner-switch-index]");
    expect(pills.length).toBe(2);
    const pill0 = pills[0]!;
    const pill1 = pills[1]!;
    expect(pill0.className).toContain("min-h-[44px]");
    expect(pill1.className).toContain("min-h-[44px]");
    expect(pill0.getAttribute("aria-pressed")).toBe("true");

    // Switch to second tied winner
    pill1.click();
    await Promise.resolve();
    await Promise.resolve();

    expect(pill1.getAttribute("aria-pressed")).toBe("true");
    expect(root.textContent).toContain("מאחורי השם המנצח: עתליה");
    expect(root.textContent).toContain("885 אנשים בישראל");

    handle.dispose();
  });

  it("mounts #winner-insights-card inside Results screen for the round winner", async () => {
    const room = createRoomState("INSG1", { hostPlays: false });
    room.players["p1"] = makePlayer({ id: "p1", nickname: "יעל", score: 100 });
    room.roundResults[1] = [
      {
        playerId: "p1",
        nickname: "יעל",
        submittedName: "עתליה",
        canonicalName: "עתליה",
        count: 885,
        status: "valid",
        rank: 1,
        basePoints: 100,
        rarityBonus: 0,
        points: 100,
        rarityTier: "very_rare",
        rarityPct: 41,
        source: "local_db",
      },
    ];

    const resultsView = createResultsScreen(room, "host", null, new Map(), {
      onNextRound: vi.fn(),
      onPlayCue: vi.fn(),
    });
    root.replaceChildren(resultsView.element);

    await Promise.resolve();
    await Promise.resolve();

    const card = root.querySelector<HTMLElement>("#winner-insights-card");
    expect(card).not.toBeNull();
    expect(card?.hidden).toBe(false);
    expect(card?.textContent).toContain("מאחורי השם המנצח: עתליה");
    expect(card?.textContent).toContain("שיא פופולריות: 2018 (42)");

    resultsView.dispose();
  });

  it("ticks non-host client timer smoothly in BOTH countdown and input even with repeated stale SYNC_ROOM updates", () => {
    vi.useFakeTimers();
    const baseNow = 1_700_000_000_000;
    vi.setSystemTime(baseNow);

    type ClientCbs = Parameters<typeof createClientTransport>[0];
    let capturedCallbacks: ClientCbs | null = null;
    vi.mocked(createClientTransport).mockImplementationOnce((cbs) => {
      capturedCallbacks = cbs;
      return {
        get status() {
          return "ready" as const;
        },
        get isLocalTab() {
          return false;
        },
        connect: vi.fn(),
        submitGuess: vi.fn(() => true),
        leave: vi.fn(),
        dispose: vi.fn(),
      };
    });

    const cleanup = mountNamesisApp(root);

    // Join room as non-host player
    const codeInput = root.querySelector<HTMLInputElement>("#inp-room")!;
    const nickInput = root.querySelector<HTMLInputElement>("#inp-nick")!;
    const joinForm = codeInput.closest("form")!;
    codeInput.value = "TMR99";
    nickInput.value = "יעל";
    joinForm.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));

    expect(capturedCallbacks).not.toBeNull();

    const makeSyncedRoom = (overrides: Partial<RoomState>): RoomState => {
      const r = createRoomState("TMR99", {
        hostPlays: false,
        countdownSec: 3,
        roundDurationSec: 30,
      });
      r.players["p_yael"] = makePlayer({ id: "p_yael", nickname: "יעל" });
      r.players["p_other"] = makePlayer({ id: "p_other", nickname: "תומר" });
      return { ...r, ...overrides };
    };

    // 1. Enter lobby via JOIN_ACK
    capturedCallbacks!.onJoinAck({
      type: "JOIN_ACK",
      accepted: true,
      playerId: "p_yael",
      assignedNickname: "יעל",
      room: makeSyncedRoom({ phase: "lobby", version: 1 }),
    });

    // 2. Host starts 3s countdown
    const countdownStart = Date.now();
    const countdownRoom = makeSyncedRoom({
      phase: "countdown",
      round: 1,
      roundToken: 1,
      version: 2,
      roundRemainingMs: 3000,
      roundEndsAt: countdownStart + 3000,
    });
    capturedCallbacks!.onRoomSync(countdownRoom, countdownStart);

    expect(root.querySelector("#countdown-number")?.textContent).toBe("3");

    // Simulate relay polling delivering the SAME stale roundRemainingMs=3000 every 750ms
    vi.advanceTimersByTime(750);
    capturedCallbacks!.onRoomSync(countdownRoom, Date.now());
    vi.advanceTimersByTime(450); // 1200ms elapsed -> ~1.8s left -> "2"
    expect(root.querySelector("#countdown-number")?.textContent).toBe("2");

    vi.advanceTimersByTime(300); // 1500ms elapsed
    capturedCallbacks!.onRoomSync(countdownRoom, Date.now());
    vi.advanceTimersByTime(700); // 2200ms elapsed -> ~0.8s left -> "1"
    expect(root.querySelector("#countdown-number")?.textContent).toBe("1");

    // 3. Host transitions to 30s input phase
    const inputStart = Date.now();
    const inputRoom = makeSyncedRoom({
      phase: "input",
      round: 1,
      roundToken: 1,
      version: 3,
      roundRemainingMs: 30_000,
      roundEndsAt: inputStart + 30_000,
    });
    capturedCallbacks!.onRoomSync(inputRoom, inputStart);

    const guessInput = root.querySelector<HTMLInputElement>("#inp-guess")!;
    expect(guessInput).not.toBeNull();
    guessInput.focus();
    guessInput.value = "עתליה";
    expect(root.querySelector("#timer-seconds")?.textContent).toBe("30");

    // Simulate 4 relay polls (every 750ms = 3000ms) with stale roundRemainingMs=30000
    for (let i = 0; i < 4; i++) {
      vi.advanceTimersByTime(750);
      capturedCallbacks!.onRoomSync(inputRoom, Date.now());
    }
    vi.advanceTimersByTime(200); // 3200ms elapsed -> 26.8s left -> "27"

    expect(root.querySelector("#timer-seconds")?.textContent).toBe("27");
    expect(root.querySelector<HTMLInputElement>("#inp-guess")).toBe(guessInput);
    expect(guessInput.value).toBe("עתליה");
    expect(document.activeElement).toBe(guessInput);

    cleanup();
    vi.useRealTimers();
  });
});

describe("ARIA Field Error Association & Focus Management", () => {
  let root: HTMLElement;

  beforeEach(() => {
    root = document.createElement("div");
    document.body.appendChild(root);
    window.history.replaceState({}, "", "/");
  });

  afterEach(() => {
    root.remove();
    vi.useRealTimers();
    localStorage.clear();
    sessionStorage.clear();
  });

  it("setFieldError toggles aria-invalid and merges/removes aria-describedby tokens safely", () => {
    const input = document.createElement("input");
    input.setAttribute("aria-describedby", "hint-a hint-b");

    // Adding error preserves unrelated tokens and avoids duplicates
    setFieldError(input, "err-banner", true);
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(input.getAttribute("aria-describedby")).toBe("hint-a hint-b err-banner");

    setFieldError(input, "err-banner", true);
    expect(input.getAttribute("aria-describedby")).toBe("hint-a hint-b err-banner");

    // Clearing error removes aria-invalid and only removes err-banner
    setFieldError(input, "err-banner", false);
    expect(input.getAttribute("aria-invalid")).toBeNull();
    expect(input.getAttribute("aria-describedby")).toBe("hint-a hint-b");

    // Removing the last token removes aria-describedby completely
    const bareInput = document.createElement("input");
    setFieldError(bareInput, "err-only", true);
    expect(bareInput.getAttribute("aria-invalid")).toBe("true");
    expect(bareInput.getAttribute("aria-describedby")).toBe("err-only");

    setFieldError(bareInput, "err-only", false);
    expect(bareInput.getAttribute("aria-invalid")).toBeNull();
    expect(bareInput.getAttribute("aria-describedby")).toBeNull();

    // Null/undefined inputs safely no-op
    expect(() => setFieldError(null, "err-only", true)).not.toThrow();
    expect(() => setFieldError(undefined, "err-only", false)).not.toThrow();
  });

  it("links #home-error-banner to #inp-room and #inp-nick on validation errors, manages focus, and clears on edit or valid join", () => {
    const dispose = mountNamesisApp(root);

    const roomInput = root.querySelector<HTMLInputElement>("#inp-room")!;
    const nickInput = root.querySelector<HTMLInputElement>("#inp-nick")!;
    const joinBtn = root.querySelector<HTMLButtonElement>("#btn-join-room")!;
    const banner = root.querySelector<HTMLElement>("#home-error-banner")!;
    const form = joinBtn.closest("form")!;

    // 1. Invalid room code -> marks #inp-room, leaves #inp-nick clean, focuses #inp-room
    joinBtn.focus();
    roomInput.value = "A1";
    nickInput.value = "יעל";
    form.dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));

    expect(banner.hidden).toBe(false);
    expect(roomInput.getAttribute("aria-invalid")).toBe("true");
    expect(roomInput.getAttribute("aria-describedby")).toBe("home-error-banner");
    expect(nickInput.getAttribute("aria-invalid")).toBeNull();
    expect(nickInput.getAttribute("aria-describedby")).toBeNull();
    expect(document.activeElement).toBe(roomInput);

    // Editing #inp-room clears error banner and ARIA attributes
    roomInput.value = "K7P2M";
    roomInput.dispatchEvent(new Event("input", { bubbles: true }));
    expect(banner.hidden).toBe(true);
    expect(banner.textContent).toBe("");
    expect(roomInput.getAttribute("aria-invalid")).toBeNull();
    expect(roomInput.getAttribute("aria-describedby")).toBeNull();

    // 2. Invalid nickname -> marks #inp-nick, leaves #inp-room clean, focuses #inp-nick
    joinBtn.focus();
    nickInput.value = "א";
    form.dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));

    expect(banner.hidden).toBe(false);
    expect(nickInput.getAttribute("aria-invalid")).toBe("true");
    expect(nickInput.getAttribute("aria-describedby")).toBe("home-error-banner");
    expect(roomInput.getAttribute("aria-invalid")).toBeNull();
    expect(roomInput.getAttribute("aria-describedby")).toBeNull();
    expect(document.activeElement).toBe(nickInput);

    // Editing #inp-nick clears error banner and ARIA attributes
    nickInput.value = "יעל";
    nickInput.dispatchEvent(new Event("input", { bubbles: true }));
    expect(banner.hidden).toBe(true);
    expect(nickInput.getAttribute("aria-invalid")).toBeNull();
    expect(nickInput.getAttribute("aria-describedby")).toBeNull();

    // 3. Valid submit starts joining and keeps both inputs clean
    form.dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));
    expect(banner.hidden).toBe(true);
    expect(roomInput.getAttribute("aria-invalid")).toBeNull();
    expect(roomInput.getAttribute("aria-describedby")).toBeNull();
    expect(nickInput.getAttribute("aria-invalid")).toBeNull();
    expect(nickInput.getAttribute("aria-describedby")).toBeNull();

    dispose();
  });

  it("keeps #inp-room and #inp-nick clean on generic form/network errors and never focuses hidden #inp-room in deep-link mode", () => {
    const homeView = createHomeScreen(
      {
        initialRoomCode: "K7P2M",
        initialNickname: "",
        isDeepLinked: true,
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
    root.appendChild(homeView.element);

    const roomInput = root.querySelector<HTMLInputElement>("#inp-room")!;
    const nickInput = root.querySelector<HTMLInputElement>("#inp-nick")!;
    const joinBtn = root.querySelector<HTMLButtonElement>("#btn-join-room")!;
    const banner = root.querySelector<HTMLElement>("#home-error-banner")!;

    // Deep-linked room wrapper is hidden; room error must NOT move focus to hidden #inp-room
    joinBtn.focus();
    homeView.updateJoinStatus(false, "קוד חדר לא תקין", "room");
    expect(banner.hidden).toBe(false);
    expect(document.activeElement).not.toBe(roomInput);

    // Nickname error marks and focuses visible #inp-nick and leaves #inp-room clean
    homeView.updateJoinStatus(false, "הכינוי חייב להיות באורך 2 עד 18 תווים", "nick");
    expect(nickInput.getAttribute("aria-invalid")).toBe("true");
    expect(nickInput.getAttribute("aria-describedby")).toBe("home-error-banner");
    expect(roomInput.getAttribute("aria-invalid")).toBeNull();
    expect(roomInput.getAttribute("aria-describedby")).toBeNull();
    expect(document.activeElement).toBe(nickInput);

    // Generic form error (timeout / host rejection) announces via banner without marking inputs invalid
    homeView.updateJoinStatus(false, "ההצטרפות לחדר נדחתה", "form");
    expect(banner.hidden).toBe(false);
    expect(banner.textContent).toBe("ההצטרפות לחדר נדחתה");
    expect(roomInput.getAttribute("aria-invalid")).toBeNull();
    expect(roomInput.getAttribute("aria-describedby")).toBeNull();
    expect(nickInput.getAttribute("aria-invalid")).toBeNull();
    expect(nickInput.getAttribute("aria-describedby")).toBeNull();
  });

  it("links #submit-error-msg to #inp-guess on validation errors, preserves unrelated tokens, returns focus, and clears on edit or valid submit", () => {
    const onSubmitGuess = vi.fn();
    const room = createRoomState("ARIA1", { hostPlays: true, roundDurationSec: 30 });
    room.phase = "input";
    room.roundRemainingMs = 30000;
    room.players["p1"] = makePlayer({ id: "p1", nickname: "אני", isHost: true });

    const inputView = createInputScreen(room, "host", "p1", {
      onSubmitGuess,
      onFinishRoundEarly: vi.fn(),
      onKickPlayer: vi.fn(),
    });
    root.appendChild(inputView.element);

    const guessInput = root.querySelector<HTMLInputElement>("#inp-guess")!;
    const submitBtn = root.querySelector<HTMLButtonElement>("#btn-submit-guess")!;
    const errorMsg = root.querySelector<HTMLElement>("#submit-error-msg")!;
    const form = submitBtn.closest("form")!;

    // Attach an unrelated describedby token to verify token preservation
    guessInput.setAttribute("aria-describedby", "custom-helper");

    // Submit invalid empty guess while focus is on submit button
    submitBtn.focus();
    guessInput.value = "   ";
    form.dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));

    expect(onSubmitGuess).not.toHaveBeenCalled();
    expect(errorMsg.hidden).toBe(false);
    expect(guessInput.getAttribute("aria-invalid")).toBe("true");
    expect(guessInput.getAttribute("aria-describedby")).toBe("custom-helper submit-error-msg");
    expect(document.activeElement).toBe(guessInput);

    // Editing #inp-guess clears error and removes only submit-error-msg without showing live hints
    guessInput.value = "עת";
    guessInput.dispatchEvent(new Event("input", { bubbles: true }));
    expect(errorMsg.hidden).toBe(true);
    expect(errorMsg.textContent).toBe("");
    expect(guessInput.getAttribute("aria-invalid")).toBeNull();
    expect(guessInput.getAttribute("aria-describedby")).toBe("custom-helper");
    expect(root.querySelector("#live-validation-pill")).toBeNull();

    // Remove custom token and test full attribute removal on valid submit
    guessInput.removeAttribute("aria-describedby");
    guessInput.value = "David123";
    form.dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));
    expect(guessInput.getAttribute("aria-invalid")).toBe("true");
    expect(guessInput.getAttribute("aria-describedby")).toBe("submit-error-msg");

    // Valid submit without intermediate input event also clears ARIA attributes cleanly
    guessInput.value = "עתליה";
    form.dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));
    expect(onSubmitGuess).toHaveBeenCalledWith("עתליה");
    expect(guessInput.getAttribute("aria-invalid")).toBeNull();
    expect(guessInput.getAttribute("aria-describedby")).toBeNull();
  });
});
