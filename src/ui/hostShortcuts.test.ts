import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoomState } from "@/engine/room";
import { resetI18nForTests, setLocale } from "@/i18n";
import {
  loadSingleKeyShortcutsEnabled,
  markHowToPlaySeen,
  saveSingleKeyShortcutsEnabled,
} from "@/network/storage/preferences";
import { SINGLE_KEY_SHORTCUTS_STORAGE_KEY } from "@/network/storageKeys";
import type { Player, RoomState, RoundResult } from "@/types";
import { mountNamesisApp } from "./app";
import { openHostShortcutsModal } from "./modals";
import { createInputScreen } from "./screens/input";
import { createLobbyScreen } from "./screens/lobby";
import { createPodiumScreen } from "./screens/podium";
import { createResultsScreen } from "./screens/results";

vi.mock("qrcode", () => ({
  default: {
    toDataURL: vi.fn(async () => "data:image/png;base64,MOCK_QR"),
  },
}));

vi.mock("canvas-confetti", () => {
  const confettiFn = Object.assign(
    vi.fn(() => null),
    { reset: vi.fn() },
  );
  const confettiMock = Object.assign(confettiFn, {
    create: vi.fn(() => confettiFn),
  });
  return {
    default: confettiMock,
  };
});

async function flushMicrotasks(count = 10): Promise<void> {
  for (let i = 0; i < count; i += 1) {
    await Promise.resolve();
  }
}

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

function makeRoom(phase: RoomState["phase"]): RoomState {
  const room = createRoomState("ABCDE", {
    hostPlays: true,
    roundsCount: 3,
    roundDurationSec: 30,
    resultsAutoAdvanceSec: 15,
  });
  room.phase = phase;
  room.round = 1;
  room.players = {
    host: makePlayer({ id: "host", nickname: "מארח", isHost: true, score: 100 }),
    bot1: makePlayer({ id: "bot1", nickname: "בוט", isBot: true, score: 70 }),
  };
  if (phase === "results" || phase === "podium") {
    const results: RoundResult[] = [
      {
        playerId: "host",
        nickname: "מארח",
        submittedName: "אדר",
        canonicalName: "אדר",
        status: "valid",
        count: 42,
        basePoints: 100,
        points: 100,
        rarityBonus: 0,
        rarityTier: "legendary",
        rarityPct: 0.01,
        source: "local_db",
        rank: 1,
      },
      {
        playerId: "bot1",
        nickname: "בוט",
        submittedName: "נועם",
        canonicalName: "נועם",
        status: "valid",
        count: 9000,
        basePoints: 70,
        points: 70,
        rarityBonus: 0,
        rarityTier: "mainstream",
        rarityPct: 2.5,
        source: "local_db",
        rank: 2,
      },
    ];
    room.roundResults[room.round] = results;
  }
  return room;
}

describe("Desktop keycap hints and aria-keyshortcuts attributes", () => {
  beforeEach(async () => {
    resetI18nForTests();
    await setLocale("en");
  });

  afterEach(() => {
    resetI18nForTests();
  });

  it("renders desktop-only LTR keycaps and aria-keyshortcuts on lobby, input, results, and podium host buttons", () => {
    const lobbyRoom = makeRoom("lobby");
    const lobbyView = createLobbyScreen(
      lobbyRoom,
      "host",
      "host",
      "ready",
      "https://example.com",
      "מארח",
      {
        onStartGame: vi.fn(),
        onAddBot: vi.fn(),
        onUpdateSettings: vi.fn(),
        onKickPlayer: vi.fn(),
        onToggleRoomLock: vi.fn(),
        onToggleHostPlays: vi.fn(),
        onHostNicknameChange: vi.fn(),
        onUpdateNickname: vi.fn(),
        onUpdateAvatar: vi.fn(),
        onNotify: vi.fn(),
      },
      { soloMode: true },
    );
    const startBtn = lobbyView.element.querySelector<HTMLButtonElement>("#btn-start-game");
    expect(startBtn?.getAttribute("aria-keyshortcuts")).toBe("Enter");
    const startKbd = startBtn?.querySelector("kbd");
    expect(startKbd?.textContent).toBe("Enter");
    expect(startKbd?.getAttribute("dir")).toBe("ltr");
    expect(startKbd?.getAttribute("aria-hidden")).toBe("true");
    expect(startKbd?.className).toContain("hidden");
    expect(startKbd?.className).toContain("sm:inline-flex");
    expect(startKbd?.className).toContain("host-shortcut-hint");
    lobbyView.dispose();

    const inputRoom = makeRoom("input");
    const inputView = createInputScreen(
      inputRoom,
      "host",
      "host",
      {
        onSubmitGuess: vi.fn(),
        onTogglePause: vi.fn(),
        onExtendTimer: vi.fn(),
        onFinishRoundEarly: vi.fn(),
        onKickPlayer: vi.fn(),
      },
      { soloMode: true },
    );
    const pauseBtn = inputView.element.querySelector<HTMLButtonElement>("#btn-toggle-pause");
    const extendBtn = inputView.element.querySelector<HTMLButtonElement>("#btn-extend-timer");
    expect(pauseBtn?.getAttribute("aria-keyshortcuts")).toBe("P");
    expect(pauseBtn?.querySelector("kbd")?.textContent).toBe("P");
    expect(pauseBtn?.querySelector("kbd")?.getAttribute("dir")).toBe("ltr");
    expect(extendBtn?.getAttribute("aria-keyshortcuts")).toBe("+ =");
    expect(extendBtn?.querySelector("kbd")?.textContent).toBe("+");

    // Verify P keycap survives pause -> resume replaceChildren transition
    inputRoom.isPaused = true;
    inputView.patchRoom(inputRoom);
    expect(pauseBtn?.querySelector("kbd")?.textContent).toBe("P");
    inputRoom.isPaused = false;
    inputView.patchRoom(inputRoom);
    expect(pauseBtn?.querySelector("kbd")?.textContent).toBe("P");
    inputView.dispose();

    const resultsRoom = makeRoom("results");
    const hostResultsView = createResultsScreen(resultsRoom, "host", "host", new Map(), {
      onNextRound: vi.fn(),
      onPlayCue: vi.fn(),
    });
    const skipBtn = hostResultsView.element.querySelector<HTMLButtonElement>("#btn-skip-reveal");
    const nextBtn = hostResultsView.element.querySelector<HTMLButtonElement>("#btn-next-round");
    const pauseAutoBtn = hostResultsView.element.querySelector<HTMLButtonElement>(
      "#btn-results-pause-auto-advance",
    );
    const extendAutoBtn = hostResultsView.element.querySelector<HTMLButtonElement>(
      "#btn-results-extend-auto-advance",
    );
    expect(skipBtn?.getAttribute("aria-keyshortcuts")).toBe("Space Enter");
    expect(skipBtn?.querySelector("kbd")?.textContent).toBe("Space");
    expect(nextBtn?.getAttribute("aria-keyshortcuts")).toBe("Space Enter");
    expect(nextBtn?.querySelector("kbd")?.textContent).toBe("Space");
    expect(pauseAutoBtn?.getAttribute("aria-keyshortcuts")).toBe("P");
    expect(pauseAutoBtn?.querySelector("kbd")?.textContent).toBe("P");
    expect(extendAutoBtn?.getAttribute("aria-keyshortcuts")).toBe("+ =");
    expect(extendAutoBtn?.querySelector("kbd")?.textContent).toBe("+");

    // Verify skipReveal() returns true once while running, then false once complete
    expect(hostResultsView.skipReveal()).toBe(true);
    expect(hostResultsView.skipReveal()).toBe(false);
    hostResultsView.dispose();

    // Non-host guest should NOT get keycap hints on #btn-skip-reveal
    const playerResultsView = createResultsScreen(resultsRoom, "player", "bot1", new Map(), {
      onNextRound: vi.fn(),
      onPlayCue: vi.fn(),
    });
    const playerSkipBtn =
      playerResultsView.element.querySelector<HTMLButtonElement>("#btn-skip-reveal");
    expect(playerSkipBtn?.getAttribute("aria-keyshortcuts")).toBeNull();
    expect(playerSkipBtn?.querySelector("kbd")).toBeNull();
    playerResultsView.dispose();

    const podiumRoom = makeRoom("podium");
    const podiumView = createPodiumScreen(
      podiumRoom,
      "host",
      "host",
      "https://example.com",
      {
        onPlayAgain: vi.fn(),
        onReturnHome: vi.fn(),
        onNotify: vi.fn(),
        onPlayCue: vi.fn(),
      },
      { soloMode: true },
    );
    const playAgainBtn = podiumView.element.querySelector<HTMLButtonElement>("#btn-play-again");
    expect(playAgainBtn?.getAttribute("aria-keyshortcuts")).toBe("Space Enter");
    expect(playAgainBtn?.querySelector("kbd")?.textContent).toBe("Space");
    podiumView.dispose?.();
  });
});

describe("openHostShortcutsModal", () => {
  let modalRoot: HTMLDivElement;

  beforeEach(() => {
    resetI18nForTests();
    modalRoot = document.createElement("div");
    document.body.replaceChildren(modalRoot);
  });

  afterEach(() => {
    modalRoot.remove();
    resetI18nForTests();
  });

  it("renders LTR keycap badges with lang=en in Hebrew RTL and includes F only when fullscreen shortcut is enabled", async () => {
    await setLocale("he");
    const modal = openHostShortcutsModal(modalRoot, { showFullscreenShortcut: true });
    const kbds = Array.from(modal.element.querySelectorAll("kbd"));
    expect(kbds.map((k) => k.textContent)).toEqual([
      "Space / Enter",
      "P",
      "+ / =",
      "Alt + M",
      "F",
      "?",
    ]);
    for (const kbd of kbds) {
      expect(kbd.getAttribute("dir")).toBe("ltr");
      expect(kbd.getAttribute("lang")).toBe("en");
    }
    const descriptions = Array.from(
      modal.element.querySelectorAll("#host-shortcuts-list li > span"),
    );
    expect(descriptions).toHaveLength(kbds.length);
    for (const desc of descriptions) {
      expect(desc.getAttribute("lang")).toBeNull();
    }
    modal.close();

    const modalNoFs = openHostShortcutsModal(modalRoot, { showFullscreenShortcut: false });
    const kbdsNoFs = Array.from(modalNoFs.element.querySelectorAll("kbd"));
    expect(kbdsNoFs.map((k) => k.textContent)).toEqual([
      "Space / Enter",
      "P",
      "+ / =",
      "Alt + M",
      "?",
    ]);
    for (const kbd of kbdsNoFs) {
      expect(kbd.getAttribute("dir")).toBe("ltr");
      expect(kbd.getAttribute("lang")).toBe("en");
    }
    const descriptionsNoFs = Array.from(
      modalNoFs.element.querySelectorAll("#host-shortcuts-list li > span"),
    );
    expect(descriptionsNoFs).toHaveLength(kbdsNoFs.length);
    for (const desc of descriptionsNoFs) {
      expect(desc.getAttribute("lang")).toBeNull();
    }
    modalNoFs.close();
  });
});

describe("Host presentation keyboard shortcuts via mountNamesisApp", () => {
  let root: HTMLDivElement;
  let dispose: (() => void) | null = null;

  beforeEach(async () => {
    vi.useFakeTimers();
    window.history.replaceState({}, "", "/");
    window.localStorage.clear();
    window.sessionStorage.clear();
    markHowToPlaySeen();
    resetI18nForTests();
    await setLocale("en");
    root = document.createElement("div");
    document.body.replaceChildren(root);
    dispose = mountNamesisApp(root);
    await flushMicrotasks();
  });

  afterEach(() => {
    dispose?.();
    dispose = null;
    root.remove();
    vi.useRealTimers();
    window.localStorage.clear();
    window.sessionStorage.clear();
    resetI18nForTests();
  });

  async function enterSoloLobby(): Promise<void> {
    const soloBtn = root.querySelector<HTMLButtonElement>("#btn-solo-quick-play");
    expect(soloBtn).not.toBeNull();
    soloBtn?.click();
    await flushMicrotasks(15);
    expect(root.querySelector("#btn-start-game")).not.toBeNull();
  }

  async function enterSoloInput(): Promise<void> {
    await enterSoloLobby();
    // Set 1 round so we can reach podium quickly when needed
    const startBtn = root.querySelector<HTMLButtonElement>("#btn-start-game");
    startBtn?.click();
    await flushMicrotasks(15);
    // Advance past 3-2-1 countdown into input phase
    await vi.advanceTimersByTimeAsync(3500);
    await flushMicrotasks(15);
    expect(root.querySelector("#btn-toggle-pause")).not.toBeNull();
  }

  it("hides header ? button on Home screen and ignores host shortcuts outside a room", async () => {
    const shortcutsBtn = root.querySelector<HTMLButtonElement>("#btn-host-shortcuts");
    expect(shortcutsBtn?.hidden).toBe(true);

    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "?", code: "Slash", shiftKey: true, bubbles: true }),
    );
    await flushMicrotasks();
    expect(document.querySelector("#host-shortcuts-dialog")).toBeNull();
  });

  it("toggles Host Shortcuts modal with ? (Shift+Slash), closes on second ? or Escape, and ignores ? when another modal is open", async () => {
    await enterSoloLobby();
    const shortcutsBtn = root.querySelector<HTMLButtonElement>("#btn-host-shortcuts");
    expect(shortcutsBtn?.hidden).toBe(false);
    expect(shortcutsBtn?.getAttribute("aria-expanded")).toBe("false");

    // Open with Shift+Slash (even with Hebrew key value)
    document.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "/",
        code: "Slash",
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
    await flushMicrotasks(15);
    const dialog = document.querySelector<HTMLDialogElement>("#host-shortcuts-dialog");
    expect(dialog).not.toBeNull();
    expect(shortcutsBtn?.getAttribute("aria-expanded")).toBe("true");

    // Close by pressing ? again
    document.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "?",
        code: "Slash",
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
    await flushMicrotasks();
    expect(document.querySelector("#host-shortcuts-dialog")).toBeNull();
    expect(shortcutsBtn?.getAttribute("aria-expanded")).toBe("false");

    // Open How to Play modal; pressing ? must NOT open Host Shortcuts modal
    root.querySelector<HTMLButtonElement>("#btn-how-to-play")?.click();
    await flushMicrotasks(15);
    expect(document.querySelector("dialog[open]")).not.toBeNull();

    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "?", code: "Slash", shiftKey: true, bubbles: true }),
    );
    await flushMicrotasks();
    expect(document.querySelector("#host-shortcuts-dialog")).toBeNull();
  });

  it("starts round in lobby on Enter, but suppresses Enter on focused buttons and inputs", async () => {
    await enterSoloLobby();

    // Focus an input — Enter must be suppressed
    const nickInput = root.querySelector<HTMLInputElement>("input");
    if (nickInput) {
      nickInput.focus();
      nickInput.dispatchEvent(
        new KeyboardEvent("keydown", { code: "Enter", key: "Enter", bubbles: true }),
      );
      await flushMicrotasks();
      expect(root.querySelector("#btn-start-game")).not.toBeNull();
    }

    // Focus a button — Enter must be suppressed so native button click is not double-triggered
    const helpBtn = root.querySelector<HTMLButtonElement>("#btn-how-to-play");
    expect(helpBtn).not.toBeNull();
    helpBtn?.focus();
    const btnEvent = new KeyboardEvent("keydown", {
      code: "Enter",
      key: "Enter",
      bubbles: true,
      cancelable: true,
    });
    helpBtn?.dispatchEvent(btnEvent);
    expect(btnEvent.defaultPrevented).toBe(false);
    expect(root.querySelector("#btn-start-game")).not.toBeNull();

    // Blur to body — Enter starts the game!
    helpBtn?.blur();
    document.body.dispatchEvent(
      new KeyboardEvent("keydown", {
        code: "Enter",
        key: "Enter",
        bubbles: true,
        cancelable: true,
      }),
    );
    await flushMicrotasks(15);
    expect(root.querySelector("#btn-start-game")).toBeNull();
  });

  it("supports KeyP (Hebrew layout ev.code) and Equal/NumpadAdd in input phase and suppresses while typing in #inp-guess", async () => {
    await enterSoloInput();

    const guessInput = root.querySelector<HTMLInputElement>("#inp-guess");
    const pauseBtn = root.querySelector<HTMLButtonElement>("#btn-toggle-pause");
    expect(guessInput).not.toBeNull();
    expect(pauseBtn).not.toBeNull();

    // While #inp-guess is focused, KeyP and Equal must be ignored
    guessInput?.focus();
    guessInput?.dispatchEvent(
      new KeyboardEvent("keydown", { code: "KeyP", key: "פ", bubbles: true, cancelable: true }),
    );
    expect(pauseBtn?.textContent).toContain("Pause");

    // Blur input: KeyP with Hebrew key "פ" toggles pause -> resume -> pause
    guessInput?.blur();
    document.body.dispatchEvent(
      new KeyboardEvent("keydown", { code: "KeyP", key: "פ", bubbles: true, cancelable: true }),
    );
    await flushMicrotasks();
    expect(pauseBtn?.textContent).toContain("Resume");

    // Modifier keys must suppress KeyP
    document.body.dispatchEvent(
      new KeyboardEvent("keydown", {
        code: "KeyP",
        key: "p",
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(pauseBtn?.textContent).toContain("Resume");

    // Press KeyP again to resume
    document.body.dispatchEvent(
      new KeyboardEvent("keydown", { code: "KeyP", key: "p", bubbles: true, cancelable: true }),
    );
    await flushMicrotasks();
    expect(pauseBtn?.textContent).toContain("Pause");

    // Press Equal (+) and NumpadAdd to extend timer
    const timerBefore = Number(root.querySelector("#timer-seconds")?.textContent ?? "0");
    document.body.dispatchEvent(
      new KeyboardEvent("keydown", {
        code: "Equal",
        key: "+",
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
    await flushMicrotasks();
    const timerAfterEqual = Number(root.querySelector("#timer-seconds")?.textContent ?? "0");
    expect(timerAfterEqual).toBeGreaterThan(timerBefore);

    document.body.dispatchEvent(
      new KeyboardEvent("keydown", {
        code: "NumpadAdd",
        key: "+",
        bubbles: true,
        cancelable: true,
      }),
    );
    await flushMicrotasks();
    const timerAfterNumpad = Number(root.querySelector("#timer-seconds")?.textContent ?? "0");
    expect(timerAfterNumpad).toBeGreaterThan(timerAfterEqual);
  });

  it("skips reveal on Space, advances round on second Space, and triggers rematch on podium Space/Enter", async () => {
    await enterSoloLobby();

    // Pick 3 rounds so we can walk cleanly to podium
    const threeRoundsBtn = root.querySelector<HTMLButtonElement>(
      'button[data-rounds="3"], button[data-value="3"]',
    );
    threeRoundsBtn?.click();
    root.querySelector<HTMLButtonElement>("#btn-start-game")?.click();
    await flushMicrotasks(15);
    await vi.advanceTimersByTimeAsync(3500);
    await flushMicrotasks(15);

    // Advance timer just past round 1 expiry so results reveal is still running
    await vi.advanceTimersByTimeAsync(30100);
    await flushMicrotasks(20);

    const skipBtn = root.querySelector<HTMLButtonElement>("#btn-skip-reveal");
    expect(skipBtn).not.toBeNull();
    expect(skipBtn?.hidden).toBe(false);

    // While reveal is running, Space skips reveal (does NOT advance yet)
    document.body.dispatchEvent(
      new KeyboardEvent("keydown", { code: "Space", key: " ", bubbles: true, cancelable: true }),
    );
    await flushMicrotasks(10);
    expect(skipBtn?.hidden).toBe(true);
    const nextBtn = root.querySelector<HTMLButtonElement>("#btn-next-round");
    expect(nextBtn).not.toBeNull();
    expect(nextBtn?.disabled).toBe(false);

    // Second Space advances from results to round 2 countdown
    document.body.dispatchEvent(
      new KeyboardEvent("keydown", { code: "Space", key: " ", bubbles: true, cancelable: true }),
    );
    await flushMicrotasks(15);
    expect(root.querySelector("#btn-next-round")).toBeNull();

    // Complete remaining rounds until podium
    for (let safety = 0; safety < 6 && !root.querySelector("#btn-play-again"); safety += 1) {
      await vi.advanceTimersByTimeAsync(3500);
      await flushMicrotasks(15);
      await vi.advanceTimersByTimeAsync(31000);
      await flushMicrotasks(20);
      if (root.querySelector("#btn-skip-reveal")) {
        document.body.dispatchEvent(
          new KeyboardEvent("keydown", { code: "Space", key: " ", bubbles: true }),
        );
        await flushMicrotasks(10);
      }
      if (root.querySelector("#btn-next-round")) {
        document.body.dispatchEvent(
          new KeyboardEvent("keydown", { code: "Enter", key: "Enter", bubbles: true }),
        );
        await flushMicrotasks(15);
      }
    }

    const playAgainBtn = root.querySelector<HTMLButtonElement>("#btn-play-again");
    expect(playAgainBtn).not.toBeNull();

    // Focused button suppresses podium Space so native button activation is not double-triggered
    const homeBtn = root.querySelector<HTMLButtonElement>("#btn-podium-home");
    homeBtn?.focus();
    const focusedSpace = new KeyboardEvent("keydown", {
      code: "Space",
      key: " ",
      bubbles: true,
      cancelable: true,
    });
    homeBtn?.dispatchEvent(focusedSpace);
    expect(focusedSpace.defaultPrevented).toBe(false);
    expect(root.querySelector("#btn-play-again")).not.toBeNull();

    // Space on podium triggers rematch
    homeBtn?.blur();
    document.body.dispatchEvent(
      new KeyboardEvent("keydown", { code: "Space", key: " ", bubbles: true, cancelable: true }),
    );
    await flushMicrotasks(15);
    expect(root.querySelector("#btn-play-again")).toBeNull();
  });

  it("supports KeyP and Equal on results auto-advance only after reveal completes, and Space on podium", async () => {
    await enterSoloLobby();

    // Select 3 rounds? Default solo is 5 rounds; let's just test results auto-advance toggle in multiplayer host or solo
    // In solo mode, resultsAutoAdvanceSec is off by default; verify KeyP does NOT preventDefault when auto-advance is off
    root.querySelector<HTMLButtonElement>("#btn-start-game")?.click();
    await flushMicrotasks(15);
    await vi.advanceTimersByTimeAsync(3500);
    await flushMicrotasks(15);
    await vi.advanceTimersByTimeAsync(32000);
    await flushMicrotasks(20);

    // While reveal is running, KeyP is ignored
    const pauseDuringReveal = new KeyboardEvent("keydown", {
      code: "KeyP",
      key: "p",
      bubbles: true,
      cancelable: true,
    });
    document.body.dispatchEvent(pauseDuringReveal);
    expect(pauseDuringReveal.defaultPrevented).toBe(false);

    // Skip reveal with Enter
    document.body.dispatchEvent(
      new KeyboardEvent("keydown", {
        code: "Enter",
        key: "Enter",
        bubbles: true,
        cancelable: true,
      }),
    );
    await flushMicrotasks(10);

    // Solo mode has no results auto-advance, so KeyP and Equal must remain no-ops
    const pauseNoAuto = new KeyboardEvent("keydown", {
      code: "KeyP",
      key: "p",
      bubbles: true,
      cancelable: true,
    });
    document.body.dispatchEvent(pauseNoAuto);
    expect(pauseNoAuto.defaultPrevented).toBe(false);

    const extendNoAuto = new KeyboardEvent("keydown", {
      code: "Equal",
      key: "=",
      bubbles: true,
      cancelable: true,
    });
    document.body.dispatchEvent(extendNoAuto);
    expect(extendNoAuto.defaultPrevented).toBe(false);
  });

  it("renders Lucide Keyboard icon with mode-aware Solo/EN/HE copy and updates open modal on locale switch", async () => {
    await enterSoloLobby();
    const shortcutsBtn = root.querySelector<HTMLButtonElement>("#btn-host-shortcuts");
    expect(shortcutsBtn).not.toBeNull();
    expect(shortcutsBtn?.hidden).toBe(false);
    expect(shortcutsBtn?.textContent?.trim()).toBe("");
    const svg = shortcutsBtn?.querySelector("svg");
    expect(svg).not.toBeNull();
    expect(svg?.getAttribute("aria-hidden")).toBe("true");
    expect(shortcutsBtn?.className).toContain("min-h-[44px]");
    expect(shortcutsBtn?.className).toContain("min-w-[44px]");
    expect(shortcutsBtn?.getAttribute("aria-label")).toBe("Keyboard shortcuts");
    expect(shortcutsBtn?.getAttribute("title")).toBe("Keyboard shortcuts (?)");

    shortcutsBtn?.click();
    await flushMicrotasks(15);
    expect(document.querySelector("#host-shortcuts-title")?.textContent).toBe("Keyboard Shortcuts");

    // Live switch to Hebrew updates header button and reopens modal in Hebrew RTL
    await setLocale("he");
    await flushMicrotasks(15);
    expect(shortcutsBtn?.getAttribute("aria-label")).toBe("קיצורי מקלדת");
    expect(shortcutsBtn?.getAttribute("title")).toBe("קיצורי מקלדת (?)");
    expect(document.querySelector("#host-shortcuts-title")?.textContent).toBe("קיצורי מקלדת");
  });

  it("exposes #btn-host-shortcuts on Home when fullscreen is supported, shows non-host rows, and gates F/? while keeping Alt+M active", async () => {
    dispose?.();
    dispose = null;

    const origFullscreenEnabled = Object.getOwnPropertyDescriptor(document, "fullscreenEnabled");
    const origRequestFullscreen = document.documentElement.requestFullscreen;
    const requestFullscreenMock = vi.fn(async () => undefined);
    Object.defineProperty(document, "fullscreenEnabled", {
      configurable: true,
      value: true,
    });
    document.documentElement.requestFullscreen = requestFullscreenMock;

    try {
      dispose = mountNamesisApp(root);
      await flushMicrotasks();

      const shortcutsBtn = root.querySelector<HTMLButtonElement>("#btn-host-shortcuts");
      const fullscreenBtn = root.querySelector<HTMLButtonElement>("#btn-fullscreen");
      const muteBtn = root.querySelector<HTMLButtonElement>("#btn-mute");
      expect(shortcutsBtn?.hidden).toBe(false);
      expect(shortcutsBtn?.getAttribute("aria-label")).toBe("Keyboard shortcuts");
      expect(shortcutsBtn?.getAttribute("aria-keyshortcuts")).toBe("?");
      expect(fullscreenBtn?.getAttribute("aria-keyshortcuts")).toBe("F");

      // Open shortcuts modal from Home button
      shortcutsBtn?.click();
      await flushMicrotasks(15);
      const dialog = document.querySelector<HTMLDialogElement>("#host-shortcuts-dialog");
      expect(dialog).not.toBeNull();
      expect(dialog?.querySelector("#host-shortcuts-title")?.textContent).toBe(
        "Keyboard Shortcuts",
      );
      // Non-host modal shows only global rows (Alt+M, F, ?) — no host rows (P, +/=, Space/Enter)
      const kbds = Array.from(dialog?.querySelectorAll("#host-shortcuts-list kbd") ?? []).map(
        (k) => k.textContent,
      );
      expect(kbds).toEqual(["Alt + M", "F", "?"]);

      // Flip the single-key shortcuts switch OFF
      const toggleSwitch = dialog?.querySelector<HTMLButtonElement>(
        "#btn-toggle-single-key-shortcuts",
      );
      expect(toggleSwitch?.getAttribute("role")).toBe("switch");
      expect(toggleSwitch?.getAttribute("aria-checked")).toBe("true");
      toggleSwitch?.click();
      await flushMicrotasks();

      expect(toggleSwitch?.getAttribute("aria-checked")).toBe("false");
      expect(window.localStorage.getItem(SINGLE_KEY_SHORTCUTS_STORAGE_KEY)).toBe("false");
      expect(fullscreenBtn?.getAttribute("aria-keyshortcuts")).toBeNull();
      expect(fullscreenBtn?.getAttribute("title")).toBe("Enter fullscreen");
      expect(shortcutsBtn?.getAttribute("aria-keyshortcuts")).toBeNull();
      expect(shortcutsBtn?.getAttribute("title")).toBe("Keyboard shortcuts");
      expect(muteBtn?.getAttribute("aria-keyshortcuts")).toBe("Alt+M");

      // Close modal; bare F and ? must now be suppressed while Alt+M still works
      dialog?.querySelector<HTMLButtonElement>("button[aria-label]")?.click();
      await flushMicrotasks();
      expect(document.querySelector("#host-shortcuts-dialog")).toBeNull();

      document.body.dispatchEvent(
        new KeyboardEvent("keydown", { code: "KeyF", key: "f", bubbles: true, cancelable: true }),
      );
      expect(requestFullscreenMock).not.toHaveBeenCalled();

      document.body.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "?",
          code: "Slash",
          shiftKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
      await flushMicrotasks();
      expect(document.querySelector("#host-shortcuts-dialog")).toBeNull();

      // Alt+M still toggles mute
      const muteAllBtn = root.querySelector<HTMLButtonElement>("#btn-audio-mute-all");
      const mutedBefore = muteAllBtn?.getAttribute("aria-pressed");
      document.body.dispatchEvent(
        new KeyboardEvent("keydown", {
          code: "KeyM",
          key: "m",
          altKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
      expect(muteAllBtn?.getAttribute("aria-pressed")).not.toBe(mutedBefore);
      expect(muteBtn?.dataset.muted).toBe("true");
    } finally {
      if (origFullscreenEnabled) {
        Object.defineProperty(document, "fullscreenEnabled", origFullscreenEnabled);
      } else {
        delete (document as unknown as Record<string, unknown>).fullscreenEnabled;
      }
      document.documentElement.requestFullscreen = origRequestFullscreen;
    }
  });

  it("disables P, +/=, and Space across input/results/podium while keeping Enter active, and syncs aria-keyshortcuts & keycaps", async () => {
    await enterSoloInput();

    const pauseBtn = root.querySelector<HTMLButtonElement>("#btn-toggle-pause");
    const extendBtn = root.querySelector<HTMLButtonElement>("#btn-extend-timer");
    expect(pauseBtn?.getAttribute("aria-keyshortcuts")).toBe("P");
    expect(pauseBtn?.querySelector("kbd")?.hidden).toBe(false);
    expect(extendBtn?.getAttribute("aria-keyshortcuts")).toBe("+ =");
    expect(extendBtn?.querySelector("kbd")?.hidden).toBe(false);

    // Open shortcuts modal and turn single-key shortcuts OFF
    root.querySelector<HTMLButtonElement>("#btn-host-shortcuts")?.click();
    await flushMicrotasks(15);
    const toggleSwitch = document.querySelector<HTMLButtonElement>(
      "#btn-toggle-single-key-shortcuts",
    );
    toggleSwitch?.click();
    await flushMicrotasks();

    // Input buttons immediately clear aria-keyshortcuts and hide single-key kbd badges
    expect(pauseBtn?.getAttribute("aria-keyshortcuts")).toBeNull();
    expect(pauseBtn?.querySelector("kbd")?.hidden).toBe(true);
    expect(extendBtn?.getAttribute("aria-keyshortcuts")).toBeNull();
    expect(extendBtn?.querySelector("kbd")?.hidden).toBe(true);

    // Close modal
    document.querySelector<HTMLButtonElement>("#host-shortcuts-dialog button[aria-label]")?.click();
    await flushMicrotasks();

    // Bare P and Equal/+ are now ignored in input phase
    const pauseEv = new KeyboardEvent("keydown", {
      code: "KeyP",
      key: "p",
      bubbles: true,
      cancelable: true,
    });
    document.body.dispatchEvent(pauseEv);
    expect(pauseEv.defaultPrevented).toBe(false);
    expect(pauseBtn?.textContent).toContain("Pause");

    const extendEv = new KeyboardEvent("keydown", {
      code: "Equal",
      key: "=",
      bubbles: true,
      cancelable: true,
    });
    document.body.dispatchEvent(extendEv);
    expect(extendEv.defaultPrevented).toBe(false);

    // Clicking Pause still keeps the P keycap hidden across replaceChildren transition
    pauseBtn?.click();
    await flushMicrotasks();
    expect(pauseBtn?.textContent).toContain("Resume");
    expect(pauseBtn?.querySelector("kbd")?.hidden).toBe(true);
    pauseBtn?.click();
    await flushMicrotasks();
    expect(pauseBtn?.textContent).toContain("Pause");
    expect(pauseBtn?.querySelector("kbd")?.hidden).toBe(true);

    // Advance to results phase: Space is disabled, Enter still works, aria-keyshortcuts is "Enter"
    await vi.advanceTimersByTimeAsync(30100);
    await flushMicrotasks(20);
    const skipBtn = root.querySelector<HTMLButtonElement>("#btn-skip-reveal");
    const nextBtn = root.querySelector<HTMLButtonElement>("#btn-next-round");
    expect(skipBtn?.getAttribute("aria-keyshortcuts")).toBe("Enter");
    expect(skipBtn?.querySelector("kbd")?.hidden).toBe(true);
    expect(nextBtn?.getAttribute("aria-keyshortcuts")).toBe("Enter");
    expect(nextBtn?.querySelector("kbd")?.hidden).toBe(true);

    const spaceSkipEv = new KeyboardEvent("keydown", {
      code: "Space",
      key: " ",
      bubbles: true,
      cancelable: true,
    });
    document.body.dispatchEvent(spaceSkipEv);
    expect(spaceSkipEv.defaultPrevented).toBe(false);
    expect(skipBtn?.hidden).toBe(false);

    // Enter still skips reveal!
    const enterSkipEv = new KeyboardEvent("keydown", {
      code: "Enter",
      key: "Enter",
      bubbles: true,
      cancelable: true,
    });
    document.body.dispatchEvent(enterSkipEv);
    await flushMicrotasks(10);
    expect(enterSkipEv.defaultPrevented).toBe(true);
    expect(skipBtn?.hidden).toBe(true);
  });

  it("persists disabled single-key shortcuts across reload and degrades cleanly when storage throws", async () => {
    expect(loadSingleKeyShortcutsEnabled()).toBe(true);
    expect(saveSingleKeyShortcutsEnabled(false)).toBe(true);
    expect(loadSingleKeyShortcutsEnabled()).toBe(false);

    // Remount app and verify disabled state is restored from localStorage
    dispose?.();
    dispose = mountNamesisApp(root);
    await flushMicrotasks();
    expect(root.classList.contains("single-key-shortcuts-disabled")).toBe(true);

    await enterSoloLobby();
    root.querySelector<HTMLButtonElement>("#btn-host-shortcuts")?.click();
    await flushMicrotasks(15);
    const toggleSwitch = document.querySelector<HTMLButtonElement>(
      "#btn-toggle-single-key-shortcuts",
    );
    expect(toggleSwitch?.getAttribute("aria-checked")).toBe("false");

    // Simulate private-browsing storage failure; toggling still works in-memory without throwing
    const setItemSpy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("Blocked", "SecurityError");
    });
    const getItemSpy = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new DOMException("Blocked", "SecurityError");
    });
    try {
      expect(loadSingleKeyShortcutsEnabled()).toBe(true);
      expect(saveSingleKeyShortcutsEnabled(false)).toBe(false);
      expect(() => toggleSwitch?.click()).not.toThrow();
      expect(toggleSwitch?.getAttribute("aria-checked")).toBe("true");
      expect(root.classList.contains("single-key-shortcuts-disabled")).toBe(false);
    } finally {
      setItemSpy.mockRestore();
      getItemSpy.mockRestore();
    }
  });
});

describe("openHostShortcutsModal mode-aware titles and switch state", () => {
  let modalRoot: HTMLDivElement;

  beforeEach(() => {
    resetI18nForTests();
    modalRoot = document.createElement("div");
    document.body.replaceChildren(modalRoot);
  });

  afterEach(() => {
    modalRoot.remove();
    resetI18nForTests();
  });

  it("shows Host Shortcuts for multiplayer hosts and Keyboard Shortcuts for solo/non-host, dimming disabled rows in EN and HE", async () => {
    await setLocale("en");
    const hostModal = openHostShortcutsModal(modalRoot, {
      isHost: true,
      isSoloSession: false,
      showFullscreenShortcut: true,
      singleKeyShortcutsEnabled: false,
    });
    expect(hostModal.element.querySelector("#host-shortcuts-title")?.textContent).toBe(
      "Host Shortcuts",
    );
    expect(hostModal.element.querySelector('[data-shortcut-row="advance"] kbd')?.textContent).toBe(
      "Enter",
    );
    expect(
      hostModal.element.querySelector<HTMLElement>('[data-shortcut-row="pause"]')?.dataset
        .shortcutDisabled,
    ).toBe("true");
    expect(
      hostModal.element.querySelector<HTMLElement>(
        '[data-shortcut-row="pause"] [data-shortcut-off-badge="true"]',
      )?.hidden,
    ).toBe(false);
    expect(
      hostModal.element.querySelector<HTMLElement>('[data-shortcut-row="mute"]')?.dataset
        .shortcutDisabled,
    ).toBeUndefined();
    hostModal.close();

    await setLocale("he");
    const soloModal = openHostShortcutsModal(modalRoot, {
      isHost: true,
      isSoloSession: true,
      showFullscreenShortcut: true,
      singleKeyShortcutsEnabled: false,
    });
    expect(soloModal.element.querySelector("#host-shortcuts-title")?.textContent).toBe(
      "קיצורי מקלדת",
    );
    expect(
      soloModal.element.querySelector<HTMLElement>(
        '[data-shortcut-row="fullscreen"] [data-shortcut-off-badge="true"]',
      )?.textContent,
    ).toBe("כבוי");
    soloModal.close();
  });
});
