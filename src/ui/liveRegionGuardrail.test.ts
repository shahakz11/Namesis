import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getCountryMeta } from "@/data/countryMeta";
import { createNameDatabase } from "@/engine/database";
import { createRoomState } from "@/engine/room";
import { resetI18nForTests, setLocale, t } from "@/i18n";
import { recordDailyChallengeResult } from "@/network/matchRecorder";
import { MAX_SAVED_RULE_PRESETS_PER_COUNTRY, saveRulePreset } from "@/network/rulePresets";
import { collectLocalStatsBackup, encodeTransferCode } from "@/network/statsBackup";
import { loadDailyChallengeState } from "@/network/storage/dailyHistory";
import type { Player, RoomState } from "@/types";
import * as announcer from "./announcer";
import { getActiveAnnouncerElement, mountAnnouncerScope } from "./announcer";
import { openDailyHubModal, openStatsBackupModal } from "./modals";
import { openNameExplorerModal } from "./modals/nameExplorerModal";
import { createInputScreen } from "./screens/input";
import { createLobbyScreen } from "./screens/lobby";
import { createPodiumScreen } from "./screens/podium";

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

const INTERACTIVE_DESCENDANT_SELECTOR = "button, a[href], input, select, textarea";

interface LiveRegionViolation {
  readonly element: HTMLElement;
  readonly id: string;
  readonly reason: "hidden" | "interactive";
}

function hasActiveLiveRegionAttr(el: HTMLElement): boolean {
  const role = el.getAttribute("role")?.trim().toLowerCase();
  if (role === "status" || role === "alert") {
    return true;
  }
  const ariaLive = el.getAttribute("aria-live");
  if (ariaLive !== null && ariaLive.trim().toLowerCase() !== "off") {
    return true;
  }
  return false;
}

function isHiddenLiveRegion(el: HTMLElement): boolean {
  return (
    Boolean(el.hidden) ||
    el.hasAttribute("hidden") ||
    el.classList.contains("hidden") ||
    el.closest("[hidden]") !== null
  );
}

/**
 * Audits a rendered DOM subtree against the Namesis WCAG 2.2 SC 4.1.3 live-region contract:
 * no non-announcer element may attach `role="status"`, `role="alert"`, or active `aria-live`
 * when it is hidden (`hidden` / `.hidden` / inside `[hidden]`) or wraps interactive controls.
 */
function findLiveRegionViolations(root: HTMLElement): LiveRegionViolation[] {
  const violations: LiveRegionViolation[] = [];
  const candidates = root.querySelectorAll<HTMLElement>(
    '[role="status"], [role="alert"], [aria-live]',
  );

  for (const el of candidates) {
    if (el.closest("[data-namesis-announcer-scope]") !== null) {
      continue;
    }
    if (!hasActiveLiveRegionAttr(el)) {
      continue;
    }
    const id = el.id ? `#${el.id}` : el.tagName.toLowerCase();
    if (isHiddenLiveRegion(el)) {
      violations.push({ element: el, id, reason: "hidden" });
    }
    if (
      el.matches(INTERACTIVE_DESCENDANT_SELECTOR) ||
      el.querySelector(INTERACTIVE_DESCENDANT_SELECTOR) !== null
    ) {
      violations.push({ element: el, id, reason: "interactive" });
    }
  }

  return violations;
}

function getPoliteText(): string {
  const scope = getActiveAnnouncerElement();
  if (!scope) return "";
  return Array.from(scope.querySelectorAll<HTMLElement>('[data-namesis-live-region="polite"]'))
    .map((slot) => slot.textContent?.trim() ?? "")
    .filter(Boolean)
    .join(" ");
}

function getAssertiveText(): string {
  const scope = getActiveAnnouncerElement();
  if (!scope) return "";
  return Array.from(scope.querySelectorAll<HTMLElement>('[data-namesis-live-region="assertive"]'))
    .map((slot) => slot.textContent?.trim() ?? "")
    .filter(Boolean)
    .join(" ");
}

function makePlayer(overrides: Partial<Player> & { id: string; nickname: string }): Player {
  return {
    score: 0,
    isBot: false,
    isHost: false,
    connected: true,
    joinedMidRound: false,
    ready: false,
    streak: 0,
    validRounds: 0,
    firstPlaceCount: 0,
    bestRarityCount: null,
    ...overrides,
  };
}

function makeLobbyCallbacks() {
  return {
    onUpdateSettings: vi.fn(),
    onToggleHostPlays: vi.fn(),
    onHostNicknameChange: vi.fn(),
    onAddBot: vi.fn(),
    onKickPlayer: vi.fn(),
    onStartGame: vi.fn(),
    onNotify: vi.fn(),
  };
}

function makePodiumCallbacks() {
  return {
    onPlayAgain: vi.fn(),
    onReturnHome: vi.fn(),
    onNotify: vi.fn(),
    onPlayCue: vi.fn(),
    onToggleReady: vi.fn(),
  };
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

function makeInputRoom(overrides: Partial<RoomState> = {}): RoomState {
  const room = createRoomState("INP01", {
    country: "IL",
    hostPlays: true,
    roundDurationSec: 30,
  });
  room.phase = "input";
  room.round = 1;
  room.constraint = "unisex";
  room.roundRemainingMs = 30_000;
  room.roundTotalDurationMs = 30_000;
  room.players["host_1"] = makePlayer({
    id: "host_1",
    nickname: "מארח",
    isHost: true,
  });
  room.players["p_g1"] = makePlayer({
    id: "p_g1",
    nickname: "נועה",
  });
  return { ...room, ...overrides };
}

describe("live-region contract guardrail & status announcer migrations", () => {
  let root: HTMLDivElement;
  let unmountAnnouncer: (() => void) | null = null;

  beforeEach(async () => {
    document.body.innerHTML = "";
    localStorage.clear();
    sessionStorage.clear();
    resetI18nForTests();
    await setLocale("he");
    root = document.createElement("div");
    document.body.appendChild(root);
    unmountAnnouncer = mountAnnouncerScope(root, "root");
  });

  afterEach(() => {
    unmountAnnouncer?.();
    unmountAnnouncer = null;
    vi.restoreAllMocks();
    localStorage.clear();
    sessionStorage.clear();
    document.body.innerHTML = "";
  });

  it("guardrail helper flags hidden and interactive-wrapping live regions while allowing persistent non-interactive ones", () => {
    const fixture = document.createElement("div");
    fixture.innerHTML = `
      <div id="bad-hidden-status" role="status" hidden>Hidden status</div>
      <p id="bad-hidden-live" aria-live="polite" class="hidden">Hidden live</p>
      <div id="bad-interactive-status" role="status">
        <span>Notice</span>
        <button type="button">Action</button>
      </div>
      <div id="bad-interactive-alert" role="alert"><a href="#fix">Retry</a></div>
      <div id="bad-interactive-input" aria-live="assertive"><input type="text" /></div>
      <div id="ok-persistent-status" role="status"><span>Waiting for host</span></div>
      <div id="ok-live-off" aria-live="off" hidden><button type="button">Ignored</button></div>
    `;

    const violations = findLiveRegionViolations(fixture);
    expect(violations.map((v) => `${v.id}:${v.reason}`)).toEqual([
      "#bad-hidden-status:hidden",
      "#bad-hidden-live:hidden",
      "#bad-interactive-status:interactive",
      "#bad-interactive-alert:interactive",
      "#bad-interactive-input:interactive",
    ]);
  });

  it("audits rendered Lobby (host & guest) and Podium (host, guest, solo) trees with zero live-region violations", () => {
    const room = createRoomState("GRD01", {
      country: "IL",
      constraintMode: "custom",
      customConstraintPool: ["unisex", "ends_vowel"],
      hostPlays: true,
    });
    room.players["host_1"] = makePlayer({
      id: "host_1",
      nickname: "מארח",
      isHost: true,
      score: 300,
    });
    room.players["p_g1"] = makePlayer({
      id: "p_g1",
      nickname: "נועה",
      ready: false,
      score: 240,
    });
    room.players["p_g2"] = makePlayer({
      id: "p_g2",
      nickname: "דניאל",
      ready: true,
      score: 190,
    });

    // 1. Host Lobby (Custom Rules drawer open)
    const hostLobby = createLobbyScreen(
      room,
      "host",
      "host_1",
      "ready",
      "https://namesis.app/",
      "מארח",
      makeLobbyCallbacks(),
    );
    root.appendChild(hostLobby.element);
    expect(findLiveRegionViolations(hostLobby.element)).toEqual([]);

    const countryNotice = hostLobby.element.querySelector<HTMLElement>(
      "#custom-pool-country-notice",
    );
    const presetFeedback = hostLobby.element.querySelector<HTMLElement>("#custom-preset-feedback");
    expect(countryNotice).not.toBeNull();
    expect(countryNotice?.getAttribute("role")).toBeNull();
    expect(countryNotice?.getAttribute("aria-live")).toBeNull();
    expect(presetFeedback).not.toBeNull();
    expect(presetFeedback?.getAttribute("role")).toBeNull();
    expect(presetFeedback?.getAttribute("aria-live")).toBeNull();
    expect(hostLobby.element.querySelector("#custom-preset-copied-pill")).toBeNull();

    hostLobby.dispose();
    hostLobby.element.remove();

    // 2. Guest Lobby
    const guestLobby = createLobbyScreen(
      room,
      "player",
      "p_g1",
      "ready",
      "https://namesis.app/",
      "נועה",
      makeLobbyCallbacks(),
    );
    root.appendChild(guestLobby.element);
    expect(findLiveRegionViolations(guestLobby.element)).toEqual([]);
    guestLobby.dispose();
    guestLobby.element.remove();

    // 3. Host Podium
    const podiumRoom: RoomState = { ...room, phase: "podium", round: 5 };
    const hostPodium = createPodiumScreen(
      podiumRoom,
      "host",
      "host_1",
      "https://namesis.app/?room=GRD01",
      makePodiumCallbacks(),
    );
    root.appendChild(hostPodium.element);
    expect(findLiveRegionViolations(hostPodium.element)).toEqual([]);
    const hostCounter = hostPodium.element.querySelector<HTMLElement>("#podium-ready-counter");
    expect(hostCounter).not.toBeNull();
    expect(hostCounter?.getAttribute("role")).toBeNull();
    expect(hostCounter?.getAttribute("aria-live")).toBeNull();
    hostPodium.dispose?.();
    hostPodium.element.remove();

    // 4. Guest Podium
    const guestPodium = createPodiumScreen(
      podiumRoom,
      "player",
      "p_g1",
      "https://namesis.app/?room=GRD01",
      makePodiumCallbacks(),
    );
    root.appendChild(guestPodium.element);
    expect(findLiveRegionViolations(guestPodium.element)).toEqual([]);
    const guestCounter = guestPodium.element.querySelector<HTMLElement>("#podium-ready-counter");
    expect(guestCounter).not.toBeNull();
    expect(guestCounter?.getAttribute("role")).toBeNull();
    expect(guestCounter?.getAttribute("aria-live")).toBeNull();
    guestPodium.dispose?.();
    guestPodium.element.remove();

    // 5. Solo Podium (ready counter remains hidden)
    const soloPodium = createPodiumScreen(
      podiumRoom,
      "host",
      "host_1",
      "https://namesis.app/",
      makePodiumCallbacks(),
      { soloMode: true },
    );
    root.appendChild(soloPodium.element);
    expect(findLiveRegionViolations(soloPodium.element)).toEqual([]);
    soloPodium.dispose?.();
    soloPodium.element.remove();
  });

  it("announces #custom-pool-country-notice once via shared announcer on country switch without shifting focus", () => {
    const room = createRoomState("CTR01", {
      country: "IL",
      constraintMode: "custom",
      customConstraintPool: ["unisex", "ends_vowel", "no_yod_vav"],
      hostPlays: true,
    });
    room.players["host_1"] = makePlayer({ id: "host_1", nickname: "מארח", isHost: true });

    const lobby = createLobbyScreen(
      room,
      "host",
      "host_1",
      "ready",
      "https://namesis.app/",
      "מארח",
      makeLobbyCallbacks(),
    );
    root.appendChild(lobby.element);

    const countryFocusEl =
      lobby.element.querySelector<HTMLButtonElement>("#btn-lobby-country-trigger") ??
      lobby.element.querySelector<HTMLButtonElement>("#btn-lobby-country-US")!;
    countryFocusEl.focus();
    const politeSpy = vi.spyOn(announcer, "announcePolite");

    // Simulate switching room country from IL to US (drops IL-only `no_yod_vav` -> 2 of 17)
    const switchedRoom: RoomState = {
      ...room,
      settings: {
        ...room.settings,
        country: "US",
        customConstraintPool: ["unisex", "ends_vowel"],
      },
    };
    lobby.patch(switchedRoom, "ready");

    const notice = lobby.element.querySelector<HTMLElement>("#custom-pool-country-notice")!;
    const noticeText = lobby.element.querySelector<HTMLElement>(
      "#custom-pool-country-notice-text",
    )!;
    const expectedNotice = t("lobby.custom.countrySwitchNotice", {
      country: getCountryMeta("US").shortLabel,
      selected: 2,
      total: 17,
    });

    expect(notice.hidden).toBe(false);
    expect(notice.getAttribute("role")).toBeNull();
    expect(notice.getAttribute("aria-live")).toBeNull();
    expect(noticeText.textContent).toBe(expectedNotice);
    expect(politeSpy).toHaveBeenCalledTimes(1);
    expect(politeSpy).toHaveBeenCalledWith(expectedNotice);
    expect(getPoliteText()).toBe(expectedNotice);
    expect(document.activeElement).toBe(countryFocusEl);

    // Subsequent unrelated patch must not re-announce the same country switch notice
    lobby.patch(switchedRoom, "ready");
    expect(politeSpy).toHaveBeenCalledTimes(1);

    lobby.dispose();
  });

  it("announces #custom-preset-feedback errors once via shared announcer on save error and share copy error", async () => {
    const room = createRoomState("PRS01", {
      country: "IL",
      constraintMode: "custom",
      customConstraintPool: ["unisex", "ends_vowel"],
      hostPlays: true,
    });
    room.players["host_1"] = makePlayer({ id: "host_1", nickname: "מארח", isHost: true });

    const lobby = createLobbyScreen(
      room,
      "host",
      "host_1",
      "ready",
      "https://namesis.app/",
      "מארח",
      makeLobbyCallbacks(),
    );
    root.appendChild(lobby.element);

    const feedbackEl = lobby.element.querySelector<HTMLElement>("#custom-preset-feedback")!;
    const saveBtn = lobby.element.querySelector<HTMLButtonElement>("#btn-save-custom-preset")!;
    const nameInput = lobby.element.querySelector<HTMLInputElement>("#inp-custom-preset-name")!;
    expect(feedbackEl.getAttribute("role")).toBeNull();
    expect(feedbackEl.getAttribute("aria-live")).toBeNull();

    const assertiveSpy = vi.spyOn(announcer, "announceAssertive");
    const politeSpy = vi.spyOn(announcer, "announcePolite");

    // 1. Save with empty/invalid preset name -> announces once assertively, returns focus to input
    nameInput.value = "   ";
    saveBtn.focus();
    saveBtn.click();

    const invalidMsg = t("lobby.custom.invalidNameError");
    expect(feedbackEl.hidden).toBe(false);
    expect(feedbackEl.textContent).toBe(invalidMsg);
    expect(assertiveSpy).toHaveBeenCalledTimes(1);
    expect(assertiveSpy).toHaveBeenCalledWith(invalidMsg);
    expect(politeSpy).not.toHaveBeenCalled();
    expect(getAssertiveText()).toBe(invalidMsg);
    expect(document.activeElement).toBe(nameInput);

    // 2. Typing in input clears feedback without announcing
    nameInput.value = "סט חדש";
    nameInput.dispatchEvent(new Event("input", { bubbles: true }));
    expect(feedbackEl.hidden).toBe(true);
    expect(assertiveSpy).toHaveBeenCalledTimes(1);
    expect(politeSpy).not.toHaveBeenCalled();

    // 3. Hitting preset limit announces limit error once
    for (let i = 0; i < MAX_SAVED_RULE_PRESETS_PER_COUNTRY; i += 1) {
      saveRulePreset({
        name: `סט ${i + 1}`,
        country: "IL",
        ruleIds: ["unisex"],
      });
    }
    nameInput.value = "סט נוסף";
    saveBtn.click();

    const limitMsg = t("lobby.custom.limitReachedError", {
      max: MAX_SAVED_RULE_PRESETS_PER_COUNTRY,
    });
    expect(feedbackEl.hidden).toBe(false);
    expect(feedbackEl.textContent).toBe(limitMsg);
    expect(assertiveSpy).toHaveBeenCalledTimes(2);
    expect(assertiveSpy).toHaveBeenLastCalledWith(limitMsg);
    expect(politeSpy).not.toHaveBeenCalled();
    expect(getAssertiveText()).toBe(limitMsg);

    // 4. Share copy error on preset share button announces linkCopyError once
    Object.defineProperty(navigator, "share", { value: undefined, configurable: true });
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: vi.fn(async () => Promise.reject(new Error("denied"))) },
      configurable: true,
    });
    const copyBtn = lobby.element.querySelector<HTMLButtonElement>("#btn-copy-custom-preset-link")!;
    copyBtn.focus();
    copyBtn.click();
    await new Promise((resolve) => setTimeout(resolve, 0));

    const copyErrMsg = t("lobby.custom.linkCopyError");
    expect(feedbackEl.hidden).toBe(false);
    expect(feedbackEl.textContent).toBe(copyErrMsg);
    expect(assertiveSpy).toHaveBeenCalledTimes(3);
    expect(assertiveSpy).toHaveBeenLastCalledWith(copyErrMsg);
    expect(getAssertiveText()).toBe(copyErrMsg);
    expect(document.activeElement).toBe(copyBtn);

    lobby.dispose();
  });

  it("suppresses initial Podium mount announcement and announces changed #podium-ready-counter counts once", () => {
    const room = createRoomState("PRD01", {
      country: "IL",
      hostPlays: true,
    });
    room.phase = "podium";
    room.round = 5;
    room.players["host_1"] = makePlayer({
      id: "host_1",
      nickname: "מארח",
      isHost: true,
      score: 300,
    });
    room.players["p_g1"] = makePlayer({
      id: "p_g1",
      nickname: "נועה",
      ready: false,
      score: 240,
    });
    room.players["p_g2"] = makePlayer({
      id: "p_g2",
      nickname: "דניאל",
      ready: false,
      score: 180,
    });

    const politeSpy = vi.spyOn(announcer, "announcePolite");

    const podium = createPodiumScreen(
      room,
      "host",
      "host_1",
      "https://namesis.app/?room=PRD01",
      makePodiumCallbacks(),
    );
    root.appendChild(podium.element);

    const counter = podium.element.querySelector<HTMLElement>("#podium-ready-counter")!;
    expect(counter.hidden).toBe(false);
    expect(counter.getAttribute("role")).toBeNull();
    expect(counter.getAttribute("aria-live")).toBeNull();
    expect(counter.textContent).toContain(t("podium.readyCounter", { ready: 0, total: 2 }));

    // Initial mount must NOT announce
    expect(politeSpy).not.toHaveBeenCalled();
    expect(getPoliteText()).toBe("");

    // Unchanged ready count (still 0/2) must NOT announce
    podium.patch({ ...room, version: room.version + 1 });
    expect(politeSpy).not.toHaveBeenCalled();
    expect(getPoliteText()).toBe("");

    // 0/2 -> 1/2 announces once
    const playAgainBtn = podium.element.querySelector<HTMLButtonElement>("#btn-play-again")!;
    playAgainBtn.focus();
    const oneReadyRoom: RoomState = {
      ...room,
      version: room.version + 2,
      players: {
        ...room.players,
        p_g1: { ...room.players["p_g1"]!, ready: true },
      },
    };
    podium.patch(oneReadyRoom);

    const oneReadyLabel = t("podium.readyCounter", { ready: 1, total: 2 });
    expect(counter.textContent).toContain(oneReadyLabel);
    expect(politeSpy).toHaveBeenCalledTimes(1);
    expect(politeSpy).toHaveBeenLastCalledWith(oneReadyLabel);
    expect(getPoliteText()).toBe(oneReadyLabel);
    expect(document.activeElement).toBe(playAgainBtn);

    // Repeating 1/2 must NOT re-announce
    podium.patch({ ...oneReadyRoom, version: oneReadyRoom.version + 1 });
    expect(politeSpy).toHaveBeenCalledTimes(1);

    // 1/2 -> 2/2 announces once
    const twoReadyRoom: RoomState = {
      ...oneReadyRoom,
      version: oneReadyRoom.version + 2,
      players: {
        ...oneReadyRoom.players,
        p_g2: { ...oneReadyRoom.players["p_g2"]!, ready: true },
      },
    };
    podium.patch(twoReadyRoom);

    const twoReadyLabel = t("podium.readyCounter", { ready: 2, total: 2 });
    expect(counter.textContent).toContain(twoReadyLabel);
    expect(politeSpy).toHaveBeenCalledTimes(2);
    expect(politeSpy).toHaveBeenLastCalledWith(twoReadyLabel);
    expect(getPoliteText()).toBe(twoReadyLabel);
    expect(document.activeElement).toBe(playAgainBtn);

    podium.dispose?.();
  });

  it("audits rendered Input screen with zero live-region violations and no local assertive live region", () => {
    const room = makeInputRoom();
    const inputView = createInputScreen(room, "host", "host_1", makeInputCallbacks());
    root.appendChild(inputView.element);

    expect(findLiveRegionViolations(inputView.element)).toEqual([]);

    const nonAnnouncerAssertive = Array.from(
      inputView.element.querySelectorAll<HTMLElement>('[aria-live="assertive"], [role="alert"]'),
    ).filter((el) => el.closest("[data-namesis-announcer-scope]") === null);
    expect(nonAnnouncerAssertive).toEqual([]);

    const timerPill = inputView.element.querySelector<HTMLElement>("#timer-pill");
    expect(timerPill).not.toBeNull();
    expect(timerPill?.getAttribute("aria-live")).toBe("off");

    inputView.dispose();
  });

  it("routes input 5-second warning once via announceAssertive, works across inert background + dialog scope, and preserves focus", () => {
    const room = makeInputRoom();
    const inputView = createInputScreen(room, "player", "p_g1", makeInputCallbacks());
    root.appendChild(inputView.element);

    const guessInput = inputView.element.querySelector<HTMLInputElement>("#inp-guess")!;
    guessInput.focus();
    const assertiveSpy = vi.spyOn(announcer, "announceAssertive");
    const expectedWarning = t("input.fiveSecsLeftSr");

    // Above 5 seconds -> silent
    inputView.updateTimer(6_000, 30_000);
    expect(assertiveSpy).not.toHaveBeenCalled();
    expect(getAssertiveText()).toBe("");

    // Entering <= 5s -> announces once without moving focus
    inputView.updateTimer(5_000, 30_000);
    expect(assertiveSpy).toHaveBeenCalledTimes(1);
    expect(assertiveSpy).toHaveBeenLastCalledWith(expectedWarning);
    expect(getAssertiveText()).toBe(expectedWarning);
    expect(document.activeElement).toBe(guessInput);

    // Subsequent urgent ticks preserve focus on enabled input; 0s tick locks input and transfers focus off disabled control without dropping to document.body
    inputView.updateTimer(4_000, 30_000);
    inputView.updateTimer(1_000, 30_000);
    expect(document.activeElement).toBe(guessInput);
    inputView.updateTimer(0, 30_000);
    expect(assertiveSpy).toHaveBeenCalledTimes(1);
    expect(guessInput.disabled).toBe(true);
    expect(document.activeElement).not.toBe(guessInput);
    expect(document.activeElement).not.toBe(document.body);

    // Extend timer above 5s, mark background inert, and mount an active dialog announcer scope
    inputView.updateTimer(15_000, 45_000);
    root.inert = true;
    root.setAttribute("inert", "");
    const dialog = document.createElement("dialog");
    dialog.setAttribute("open", "");
    const dialogBtn = document.createElement("button");
    dialogBtn.type = "button";
    dialogBtn.textContent = "Close";
    dialog.appendChild(dialogBtn);
    document.body.appendChild(dialog);
    const unmountDialogScope = mountAnnouncerScope(dialog, "dialog");
    dialogBtn.focus();

    try {
      inputView.updateTimer(5_000, 45_000);
      expect(assertiveSpy).toHaveBeenCalledTimes(2);
      expect(assertiveSpy).toHaveBeenLastCalledWith(expectedWarning);

      const activeScope = getActiveAnnouncerElement();
      expect(activeScope).not.toBeNull();
      expect(dialog.contains(activeScope)).toBe(true);
      expect(getAssertiveText()).toBe(expectedWarning);
      expect(document.activeElement).toBe(dialogBtn);
    } finally {
      unmountDialogScope();
      dialog.remove();
      root.inert = false;
      root.removeAttribute("inert");
      inputView.dispose();
    }
  });

  it("allows a second 5-second warning after extending timer and keeps paused ticks silent", () => {
    const room = makeInputRoom();
    const inputView = createInputScreen(room, "host", "host_1", makeInputCallbacks());
    root.appendChild(inputView.element);

    const assertiveSpy = vi.spyOn(announcer, "announceAssertive");
    const expectedWarning = t("input.fiveSecsLeftSr");

    // First 5-second warning
    inputView.updateTimer(5_000, 30_000);
    expect(assertiveSpy).toHaveBeenCalledTimes(1);
    expect(getAssertiveText()).toBe(expectedWarning);

    // Host extends timer above 5s -> resets alertedUrgent
    inputView.updateTimer(20_000, 45_000);
    expect(assertiveSpy).toHaveBeenCalledTimes(1);

    // Dropping back to <= 5s announces a second time
    inputView.updateTimer(5_000, 45_000);
    expect(assertiveSpy).toHaveBeenCalledTimes(2);
    expect(assertiveSpy).toHaveBeenLastCalledWith(expectedWarning);
    expect(getAssertiveText()).toBe(expectedWarning);

    // Extend again and pause the room -> ticks at <= 5s must stay silent while paused
    inputView.updateTimer(15_000, 60_000);
    inputView.patchRoom({ ...room, isPaused: true, version: room.version + 1 });
    inputView.updateTimer(5_000, 60_000);
    inputView.updateTimer(3_000, 60_000);
    expect(assertiveSpy).toHaveBeenCalledTimes(2);

    inputView.dispose();
  });

  it("audits openDailyHubModal across default, all-caught-up, and empty-month filter states with zero live-region violations", async () => {
    const recordDay = (dateKey: string, puzzleNumber: number): void => {
      recordDailyChallengeResult(
        {
          dateKey,
          puzzleNumber,
          score: 340,
          rank: 1,
          rounds: ["legendary", "rare", "very_rare", "rare", "familiar"],
        },
        Date.parse(`${dateKey}T12:00:00Z`),
        "IL",
      );
    };

    for (const locale of ["en", "he"] as const) {
      localStorage.clear();
      await setLocale(locale, { persist: false });

      // 1. Completed Feb 2026 (Feb 1..3), Jan 2026 unplayed -> empty-month banner state
      recordDay("2026-02-01", 32);
      recordDay("2026-02-02", 33);
      recordDay("2026-02-03", 34);

      const politeSpy = vi.spyOn(announcer, "announcePolite");
      const emptyMonthHandle = openDailyHubModal(root, {
        country: "IL",
        todayDateKey: "2026-02-03",
        storage: loadDailyChallengeState(Date.parse("2026-02-03T15:00:00Z"), "IL"),
        initialTab: "archive",
        onPlayDate: vi.fn(),
        onViewResult: vi.fn(),
      });

      try {
        expect(findLiveRegionViolations(emptyMonthHandle.element)).toEqual([]);

        const caughtUpEl = emptyMonthHandle.element.querySelector<HTMLElement>(
          "#daily-archive-all-caught-up",
        )!;
        const emptyBannerEl = emptyMonthHandle.element.querySelector<HTMLElement>(
          "#daily-archive-month-empty-banner",
        )!;
        expect(caughtUpEl.getAttribute("role")).toBeNull();
        expect(caughtUpEl.getAttribute("aria-live")).toBeNull();
        expect(emptyBannerEl.getAttribute("role")).toBeNull();
        expect(emptyBannerEl.getAttribute("aria-live")).toBeNull();
        expect(emptyBannerEl.hidden).toBe(true);

        // Enable Unplayed-only filter -> banner becomes visible and announces once in dialog scope
        politeSpy.mockClear();
        emptyMonthHandle.element
          .querySelector<HTMLButtonElement>("#daily-archive-unplayed-toggle")!
          .click();

        expect(emptyBannerEl.hidden).toBe(false);
        expect(findLiveRegionViolations(emptyMonthHandle.element)).toEqual([]);
        expect(politeSpy).toHaveBeenCalledTimes(1);
        const activeScope = getActiveAnnouncerElement();
        expect(activeScope).not.toBeNull();
        expect(emptyMonthHandle.element.contains(activeScope)).toBe(true);
        expect(getPoliteText()).toContain(t("modals.daily.noUnplayedInMonth"));
      } finally {
        emptyMonthHandle.close();
        politeSpy.mockRestore();
      }

      // 2. All-caught-up state (Jan 1..3 completed when today is Jan 3)
      localStorage.clear();
      recordDay("2026-01-01", 1);
      recordDay("2026-01-02", 2);
      recordDay("2026-01-03", 3);

      const caughtUpHandle = openDailyHubModal(root, {
        country: "IL",
        todayDateKey: "2026-01-03",
        storage: loadDailyChallengeState(Date.parse("2026-01-03T15:00:00Z"), "IL"),
        initialTab: "archive",
        onPlayDate: vi.fn(),
        onViewResult: vi.fn(),
      });

      try {
        const caughtUpEl = caughtUpHandle.element.querySelector<HTMLElement>(
          "#daily-archive-all-caught-up",
        )!;
        expect(caughtUpEl.hidden).toBe(false);
        expect(caughtUpEl.getAttribute("role")).toBeNull();
        expect(caughtUpEl.getAttribute("aria-live")).toBeNull();
        expect(findLiveRegionViolations(caughtUpHandle.element)).toEqual([]);
      } finally {
        caughtUpHandle.close();
      }
    }
  });

  it("audits openStatsBackupModal across default, error, preview, and post-restore states with zero live-region violations", async () => {
    const flushMicrotasks = (): Promise<void> =>
      new Promise((resolve) => {
        setTimeout(resolve, 25);
      });

    for (const locale of ["en", "he"] as const) {
      localStorage.clear();
      await setLocale(locale, { persist: false });

      recordDailyChallengeResult(
        {
          dateKey: "2026-04-12",
          puzzleNumber: 102,
          score: 370,
          rank: 1,
          rounds: ["legendary", "rare", "very_rare", "rare", "familiar"],
        },
        Date.parse("2026-04-12T12:00:00Z"),
        "IL",
      );
      const validCode = await encodeTransferCode(collectLocalStatsBackup());
      localStorage.clear();

      const assertiveSpy = vi.spyOn(announcer, "announceAssertive");
      const politeSpy = vi.spyOn(announcer, "announcePolite");

      const handle = openStatsBackupModal(root, {});
      try {
        await flushMicrotasks();

        // 1. Default state
        expect(findLiveRegionViolations(handle.element)).toEqual([]);
        const errorBanner = handle.element.querySelector<HTMLElement>("#backup-error-banner")!;
        const successBanner = handle.element.querySelector<HTMLElement>("#backup-success-banner")!;
        const input = handle.element.querySelector<HTMLInputElement>("#backup-restore-code-input")!;
        const previewBtn = handle.element.querySelector<HTMLButtonElement>(
          "#btn-backup-preview-restore",
        )!;
        const previewCard = handle.element.querySelector<HTMLElement>("#backup-preview-card")!;
        const confirmBtn = handle.element.querySelector<HTMLButtonElement>(
          "#btn-backup-confirm-restore",
        )!;

        expect(errorBanner.getAttribute("role")).toBeNull();
        expect(errorBanner.getAttribute("aria-live")).toBeNull();
        expect(successBanner.getAttribute("role")).toBeNull();
        expect(successBanner.getAttribute("aria-live")).toBeNull();

        // 2. Error state -> announces once assertively via dialog scope
        assertiveSpy.mockClear();
        input.value = "NOT-A-VALID-CODE";
        previewBtn.click();
        await flushMicrotasks();

        expect(errorBanner.hidden).toBe(false);
        expect(findLiveRegionViolations(handle.element)).toEqual([]);
        expect(assertiveSpy).toHaveBeenCalledTimes(1);
        const activeScope = getActiveAnnouncerElement();
        expect(activeScope).not.toBeNull();
        expect(handle.element.contains(activeScope)).toBe(true);
        expect(getAssertiveText()).toBe(t("modals.backup.errInvalidPrefix"));

        // 3. Preview state
        input.value = validCode;
        previewBtn.click();
        await flushMicrotasks();

        expect(previewCard.hidden).toBe(false);
        expect(document.activeElement).toBe(confirmBtn);
        expect(findLiveRegionViolations(handle.element)).toEqual([]);

        // 4. Post-restore state -> announces once politely and moves focus to restoreInput
        politeSpy.mockClear();
        confirmBtn.click();
        await flushMicrotasks();

        expect(previewCard.hidden).toBe(true);
        expect(successBanner.hidden).toBe(false);
        expect(findLiveRegionViolations(handle.element)).toEqual([]);
        expect(politeSpy).toHaveBeenCalledTimes(1);
        expect(politeSpy).toHaveBeenCalledWith(t("modals.backup.restoreSuccess"));
        expect(getPoliteText()).toBe(t("modals.backup.restoreSuccess"));
        expect(document.activeElement).toBe(input);
      } finally {
        handle.close();
        assertiveSpy.mockRestore();
        politeSpy.mockRestore();
      }
    }
  });

  it("audits #away-banner and Name Explorer zero-match state with zero live-region violations and routes status messages through announcer", async () => {
    await setLocale("en", { includeDeferred: true });

    // 1. Input screen #away-banner (hidden -> visible) has no live-region attrs and announces via root scope
    const room = makeInputRoom();
    const inputView = createInputScreen(room, "player", "p_g1", makeInputCallbacks(), {
      locale: "en",
    });
    root.appendChild(inputView.element);

    const awayBanner = inputView.element.querySelector<HTMLElement>("#away-banner")!;
    expect(awayBanner.hidden).toBe(true);
    expect(awayBanner.getAttribute("role")).toBeNull();
    expect(awayBanner.getAttribute("aria-live")).toBeNull();
    expect(findLiveRegionViolations(inputView.element)).toEqual([]);

    const politeSpy = vi.spyOn(announcer, "announcePolite");
    const benchedRoom: RoomState = {
      ...room,
      version: room.version + 1,
      players: {
        ...room.players,
        p_g1: { ...room.players["p_g1"]!, isAfkBenched: true, consecutiveMissedRounds: 2 },
      },
    };
    inputView.patchRoom(benchedRoom);

    expect(awayBanner.hidden).toBe(false);
    expect(awayBanner.getAttribute("role")).toBeNull();
    expect(awayBanner.getAttribute("aria-live")).toBeNull();
    expect(findLiveRegionViolations(inputView.element)).toEqual([]);
    expect(politeSpy).toHaveBeenCalledTimes(1);
    expect(getPoliteText()).toContain(t("input.awayBannerTitle"));
    inputView.dispose();
    inputView.element.remove();

    // 2. Name Explorer #name-explorer-suggestions / #name-explorer-no-matches has no live-region attrs and announces via dialog scope
    vi.useFakeTimers();
    politeSpy.mockClear();
    const mockDb = createNameDatabase({ Noah: 510000, Olivia: 420000 }, { country: "US" });
    const explorerHandle = openNameExplorerModal(root, {
      country: "US",
      loadDatabase: async () => mockDb,
      insightsLoader: async () => null,
    });

    try {
      for (let i = 0; i < 6; i += 1) {
        await Promise.resolve();
      }
      expect(findLiveRegionViolations(explorerHandle.element)).toEqual([]);

      const suggestions = explorerHandle.element.querySelector<HTMLElement>(
        "#name-explorer-suggestions",
      )!;
      expect(suggestions.getAttribute("role")).toBe("group");
      expect(suggestions.getAttribute("aria-live")).toBeNull();

      const searchInput = explorerHandle.element.querySelector<HTMLInputElement>(
        "#inp-name-explorer-search",
      )!;
      searchInput.value = "zzzz";
      searchInput.dispatchEvent(new Event("input", { bubbles: true }));
      vi.advanceTimersByTime(300);

      const noMatches = explorerHandle.element.querySelector<HTMLElement>(
        "#name-explorer-no-matches",
      )!;
      expect(noMatches).not.toBeNull();
      expect(noMatches.getAttribute("role")).toBeNull();
      expect(noMatches.getAttribute("aria-live")).toBeNull();
      expect(findLiveRegionViolations(explorerHandle.element)).toEqual([]);

      const activeScope = getActiveAnnouncerElement();
      expect(activeScope).not.toBeNull();
      expect(explorerHandle.element.contains(activeScope)).toBe(true);
      expect(getPoliteText()).toBe(t("modals.explorer.noMatches"));
    } finally {
      explorerHandle.close();
      vi.useRealTimers();
    }
  });
});
