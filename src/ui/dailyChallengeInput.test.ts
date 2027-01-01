import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getDailyDateKey, getDailyPuzzleNumber } from "@/engine/daily";
import { createRoomState } from "@/engine/room";
import { resetI18nForTests, setLocale } from "@/i18n";
import { markHowToPlaySeen } from "@/network/storage/preferences";
import type { Player, RoomState } from "@/types";
import { mountNamesisApp } from "./app";
import { openHostShortcutsModal } from "./modals";
import { createInputScreen } from "./screens/input";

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

async function flushMicrotasks(count = 12): Promise<void> {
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

function makeInputRoom(overrides: Partial<RoomState> = {}): RoomState {
  const room = createRoomState("DAILY", {
    hostPlays: true,
    roundsCount: 5,
    roundDurationSec: 30,
  });
  room.phase = "input";
  room.round = 1;
  room.roundRemainingMs = 28_000;
  room.roundTotalDurationMs = 30_000;
  room.players = {
    host: makePlayer({ id: "host", nickname: "Player", isHost: true }),
    bot1: makePlayer({ id: "bot1", nickname: "Maya (Bot)", isBot: true }),
    bot2: makePlayer({ id: "bot2", nickname: "Noah (Bot)", isBot: true }),
    bot3: makePlayer({ id: "bot3", nickname: "Chloe (Bot)", isBot: true }),
  };
  return { ...room, ...overrides };
}

function makeInputCallbacks() {
  return {
    onSubmitGuess: vi.fn(() => true),
    onFinishRoundEarly: vi.fn(),
    onKickPlayer: vi.fn(),
    onTogglePause: vi.fn(),
    onExtendTimer: vi.fn(),
  };
}

describe("Daily Challenge input badge and locked timer controls", () => {
  beforeEach(async () => {
    window.localStorage.clear();
    markHowToPlaySeen();
    resetI18nForTests();
    await setLocale("en");
  });

  afterEach(() => {
    vi.useRealTimers();
    document.body.innerHTML = "";
    resetI18nForTests();
  });

  it("renders amber Daily Challenge badge with LTR-isolated puzzle number and formatted date in English", () => {
    const view = createInputScreen(makeInputRoom(), "host", "host", makeInputCallbacks(), {
      soloMode: true,
      locale: "en",
      dailyChallenge: {
        dateKey: "2026-12-30",
        puzzleNumber: 42,
        isArchive: false,
      },
    });

    const badge = view.element.querySelector<HTMLElement>("#input-daily-badge");
    expect(badge).not.toBeNull();
    expect(badge?.hasAttribute("aria-label")).toBe(false);
    expect(badge?.textContent).toContain("Daily Challenge");
    expect(badge?.textContent).toContain("#42");
    expect(badge?.textContent).toContain("Dec 30");
    expect(badge?.textContent).not.toContain("Archive");
    expect(badge?.dataset.dailyPuzzleNumber).toBe("42");
    expect(badge?.dataset.dailyDateKey).toBe("2026-12-30");
    expect(badge?.dataset.dailyArchive).toBe("false");

    const bdi = badge?.querySelector("bdi");
    expect(bdi).not.toBeNull();
    expect(bdi?.getAttribute("dir")).toBe("ltr");
    expect(bdi?.textContent).toBe("#42");

    // Pause and +15s buttons must be absent during Daily Challenge
    expect(view.element.querySelector("#btn-toggle-pause")).toBeNull();
    expect(view.element.querySelector("#btn-extend-timer")).toBeNull();
    view.dispose();
  });

  it("renders localized Hebrew badge with RTL-isolated puzzle number and archive tag when isArchive is true", async () => {
    await setLocale("he");
    const view = createInputScreen(makeInputRoom(), "host", "host", makeInputCallbacks(), {
      soloMode: true,
      locale: "he",
      dailyChallenge: {
        dateKey: "2026-12-25",
        puzzleNumber: 37,
        isArchive: true,
      },
    });

    const badge = view.element.querySelector<HTMLElement>("#input-daily-badge");
    expect(badge).not.toBeNull();
    expect(badge?.textContent).toContain("אתגר יומי");
    expect(badge?.textContent).toContain("#37");
    expect(badge?.textContent).toContain("ארכיון");
    expect(badge?.dataset.dailyArchive).toBe("true");
    expect(badge?.hasAttribute("aria-label")).toBe(false);

    const bdi = badge?.querySelector("bdi");
    expect(bdi?.getAttribute("dir")).toBe("ltr");
    expect(bdi?.textContent).toBe("#37");

    expect(view.element.querySelector("#btn-toggle-pause")).toBeNull();
    expect(view.element.querySelector("#btn-extend-timer")).toBeNull();
    view.dispose();
  });

  it("keeps Pause Round and +15s controls and omits Daily badge for Solo vs. Bots and multiplayer host", () => {
    const soloView = createInputScreen(makeInputRoom(), "host", "host", makeInputCallbacks(), {
      soloMode: true,
      locale: "en",
    });
    expect(soloView.element.querySelector("#input-daily-badge")).toBeNull();
    expect(soloView.element.querySelector("#btn-toggle-pause")).not.toBeNull();
    expect(soloView.element.querySelector("#btn-extend-timer")).not.toBeNull();
    soloView.dispose();

    const partyView = createInputScreen(makeInputRoom(), "host", "host", makeInputCallbacks(), {
      soloMode: false,
      locale: "en",
    });
    expect(partyView.element.querySelector("#input-daily-badge")).toBeNull();
    expect(partyView.element.querySelector("#btn-toggle-pause")).not.toBeNull();
    expect(partyView.element.querySelector("#btn-extend-timer")).not.toBeNull();
    expect(partyView.element.querySelector("#btn-finish-round-early")).not.toBeNull();
    partyView.dispose();
  });

  it("omits pause and extend rows from Host Shortcuts modal during Daily Challenge", () => {
    const container = document.createElement("div");
    document.body.appendChild(container);

    const dailyModal = openHostShortcutsModal(container, {
      isHost: true,
      isSoloSession: true,
      isDailyChallenge: true,
      singleKeyShortcutsEnabled: true,
      showFullscreenShortcut: true,
    });

    expect(container.querySelector('[data-shortcut-row="advance"]')).not.toBeNull();
    expect(container.querySelector('[data-shortcut-row="pause"]')).toBeNull();
    expect(container.querySelector('[data-shortcut-row="extend"]')).toBeNull();
    const desc = container.querySelector("#single-key-shortcuts-desc")?.textContent ?? "";
    expect(desc).toContain("Space");
    expect(desc).not.toContain("P,");
    expect(desc).not.toContain("+,");
    dailyModal.close();

    const soloModal = openHostShortcutsModal(container, {
      isHost: true,
      isSoloSession: true,
      isDailyChallenge: false,
      singleKeyShortcutsEnabled: true,
      showFullscreenShortcut: true,
    });
    expect(container.querySelector('[data-shortcut-row="pause"]')).not.toBeNull();
    expect(container.querySelector('[data-shortcut-row="extend"]')).not.toBeNull();
    soloModal.close();
  });

  it("ignores P, =, and NumpadAdd shortcuts and hides disabled shortcuts in modal during live Daily Challenge input", async () => {
    vi.useFakeTimers();
    const root = document.createElement("div");
    document.body.appendChild(root);

    const app = mountNamesisApp(root);
    await flushMicrotasks();

    const dailyBtn = root.querySelector<HTMLButtonElement>("#btn-daily-challenge");
    expect(dailyBtn).not.toBeNull();
    dailyBtn!.click();
    await flushMicrotasks();

    // Advance past 3s countdown into round 1 input phase
    await vi.advanceTimersByTimeAsync(3_500);
    await flushMicrotasks();

    const guessInput = root.querySelector<HTMLInputElement>("#inp-guess");
    expect(guessInput).not.toBeNull();

    // Verify Daily badge is rendered with today's puzzle number and pause/+15s are absent
    const todayKey = getDailyDateKey();
    const expectedPuzzleNum = getDailyPuzzleNumber(todayKey);
    const badge = root.querySelector<HTMLElement>("#input-daily-badge");
    expect(badge).not.toBeNull();
    expect(badge?.textContent).toContain(`#${expectedPuzzleNum}`);
    expect(root.querySelector("#btn-toggle-pause")).toBeNull();
    expect(root.querySelector("#btn-extend-timer")).toBeNull();

    // Blur input so global single-key shortcuts would fire if unguarded
    guessInput!.blur();
    const initialSecs = Number(root.querySelector("#timer-seconds")?.textContent ?? "0");
    expect(initialSecs).toBeGreaterThan(0);

    // Press P -> must NOT pause
    const keyPEvent = new KeyboardEvent("keydown", {
      code: "KeyP",
      key: "p",
      bubbles: true,
      cancelable: true,
    });
    document.body.dispatchEvent(keyPEvent);
    await flushMicrotasks();
    const pausedBanner = root.querySelector<HTMLElement>("#paused-banner");
    expect(pausedBanner?.hidden).toBe(true);
    expect(keyPEvent.defaultPrevented).toBe(false);

    // Press = and NumpadAdd -> must NOT extend timer
    const equalEvent = new KeyboardEvent("keydown", {
      code: "Equal",
      key: "=",
      bubbles: true,
      cancelable: true,
    });
    document.body.dispatchEvent(equalEvent);
    const numpadAddEvent = new KeyboardEvent("keydown", {
      code: "NumpadAdd",
      key: "+",
      bubbles: true,
      cancelable: true,
    });
    document.body.dispatchEvent(numpadAddEvent);
    await flushMicrotasks();

    const afterSecs = Number(root.querySelector("#timer-seconds")?.textContent ?? "0");
    expect(afterSecs).toBeLessThanOrEqual(initialSecs);
    expect(equalEvent.defaultPrevented).toBe(false);
    expect(numpadAddEvent.defaultPrevented).toBe(false);

    // Open Host Shortcuts modal -> must NOT advertise pause or extend
    const shortcutsBtn = root.querySelector<HTMLButtonElement>("#btn-host-shortcuts");
    expect(shortcutsBtn).not.toBeNull();
    shortcutsBtn!.click();
    await flushMicrotasks();

    expect(root.querySelector("#host-shortcuts-dialog")).not.toBeNull();
    expect(root.querySelector('[data-shortcut-row="pause"]')).toBeNull();
    expect(root.querySelector('[data-shortcut-row="extend"]')).toBeNull();

    app();
  });

  it("keeps Pause Round, +15s, and P/= shortcuts working in standard Solo vs. Bots", async () => {
    vi.useFakeTimers();
    const root = document.createElement("div");
    document.body.appendChild(root);

    const app = mountNamesisApp(root);
    await flushMicrotasks();

    const soloBtn = root.querySelector<HTMLButtonElement>("#btn-solo-quick-play");
    expect(soloBtn).not.toBeNull();
    soloBtn!.click();
    await flushMicrotasks();

    const startBtn = root.querySelector<HTMLButtonElement>("#btn-start-game");
    expect(startBtn).not.toBeNull();
    startBtn!.click();
    await flushMicrotasks();

    await vi.advanceTimersByTimeAsync(3_500);
    await flushMicrotasks();

    const guessInput = root.querySelector<HTMLInputElement>("#inp-guess");
    expect(guessInput).not.toBeNull();
    expect(root.querySelector("#input-daily-badge")).toBeNull();
    expect(root.querySelector("#btn-toggle-pause")).not.toBeNull();
    expect(root.querySelector("#btn-extend-timer")).not.toBeNull();

    guessInput!.blur();
    const beforeSecs = Number(root.querySelector("#timer-seconds")?.textContent ?? "0");

    // Press = -> extends timer by +15s
    const equalEvent = new KeyboardEvent("keydown", {
      code: "Equal",
      key: "=",
      bubbles: true,
      cancelable: true,
    });
    document.body.dispatchEvent(equalEvent);
    await flushMicrotasks();
    const afterExtendSecs = Number(root.querySelector("#timer-seconds")?.textContent ?? "0");
    expect(afterExtendSecs).toBeGreaterThanOrEqual(beforeSecs + 14);
    expect(equalEvent.defaultPrevented).toBe(true);

    // Press P -> pauses round
    const keyPEvent = new KeyboardEvent("keydown", {
      code: "KeyP",
      key: "p",
      bubbles: true,
      cancelable: true,
    });
    document.body.dispatchEvent(keyPEvent);
    await flushMicrotasks();
    expect(root.querySelector<HTMLElement>("#paused-banner")?.hidden).toBe(false);
    expect(keyPEvent.defaultPrevented).toBe(true);

    app();
  });
});
