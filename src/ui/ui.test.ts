import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NAMES_DB_COUNT } from "@/data/namesDb";
import { createRoomState } from "@/engine";
import type { Player, RoomState, RoundResult } from "@/types";
import {
  buildInviteUrl,
  createInputScreen,
  createLobbyScreen,
  createPodiumScreen,
  createResultsScreen,
  escapeHtml,
  isLocalOrUnreachableOrigin,
  mountNamesisApp,
  openExitConfirmModal,
  openHowToPlayModal,
  safeHttpUrl,
} from "./index";

// Mock qrcode & canvas-confetti for fast hermetic jsdom tests
vi.mock("qrcode", () => ({
  default: {
    toDataURL: vi.fn(async () => "data:image/png;base64,MOCK_QR"),
  },
}));

vi.mock("canvas-confetti", () => ({
  default: vi.fn(() => null),
}));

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
    expect(safeHttpUrl("javascript:alert(1)")).toBeNull();
    expect(safeHttpUrl("data:text/html,<script>alert(1)</script>")).toBeNull();
    expect(safeHttpUrl("file:///Users/test/index.html")).toBeNull();
    expect(safeHttpUrl("https://namesis.app/play#secret?foo=1")).toBe(
      "https://namesis.app/play",
    );

    expect(buildInviteUrl("https://namesis.app/#hash", "K7P2M")).toBe(
      "https://namesis.app/?room=K7P2M",
    );
    expect(isLocalOrUnreachableOrigin("http://localhost:5173/")).toBe(true);
    expect(isLocalOrUnreachableOrigin("http://127.0.0.1:4173/")).toBe(true);
    expect(isLocalOrUnreachableOrigin("https://namesis.app/")).toBe(false);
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
    const lobby = createLobbyScreen(room, "host", null, "ready", "https://namesis.app/", "מארח", NAMES_DB_COUNT, {
      onUpdateSettings: vi.fn(),
      onToggleHostPlays: vi.fn(),
      onHostNicknameChange: vi.fn(),
      onAddBot: vi.fn(),
      onKickPlayer: vi.fn(),
      onStartGame: vi.fn(),
      onBaseUrlChange: vi.fn(),
      onUploadCustomDb: vi.fn(),
      onResetCustomDb: vi.fn(),
      onNotify: vi.fn(),
    });
    root.replaceChildren(lobby.element);
    expect(root.querySelector("script")).toBeNull();
    // Only the QR <img> should exist in lobby, never an injected xss <img>
    expect(root.querySelectorAll("img").length).toBe(1);
    expect(root.textContent).toContain(xssNick);
    // Lobby must NOT contain "סגנון אילוצים" or custom constraint dropdown
    expect(root.textContent).not.toContain("סגנון אילוצים");
    expect(root.querySelector("#sel-constraint")).toBeNull();
    expect(root.textContent).toContain("מאגר הלמ״ס המלא");
    expect(root.textContent).toContain(NAMES_DB_COUNT.toLocaleString("he-IL"));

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
    const dispose = mountNamesisApp(root);
    expect(root.textContent).toContain("מאגר הלמ״ס המלא");
    expect(root.textContent).toContain(NAMES_DB_COUNT.toLocaleString("he-IL"));
    dispose();

    const room = createRoomState("PLAYR", { hostPlays: false });
    const playerLobby = createLobbyScreen(room, "player", "p2", "ready", "https://namesis.app/", "מארח", NAMES_DB_COUNT, {
      onUpdateSettings: vi.fn(),
      onToggleHostPlays: vi.fn(),
      onHostNicknameChange: vi.fn(),
      onAddBot: vi.fn(),
      onKickPlayer: vi.fn(),
      onStartGame: vi.fn(),
      onBaseUrlChange: vi.fn(),
      onUploadCustomDb: vi.fn(),
      onResetCustomDb: vi.fn(),
      onNotify: vi.fn(),
    });
    root.replaceChildren(playerLobby.element);
    expect(root.textContent).not.toContain("סגנון אילוצים");
    expect(root.textContent).not.toContain("אילוצים:");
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
});
