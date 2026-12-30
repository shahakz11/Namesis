import { existsSync, readdirSync, readFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import QRCode from "qrcode";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSoundController } from "@/audio";
import { CANONICAL_ORIGIN } from "@/config/site";
import { NAMES_DB, NAMES_DB_COUNT } from "@/data/namesDb";
import { getLoadedNamesDb } from "@/data/namesMeta";
import {
  createNameDatabase,
  createRoomState,
  getAllActiveConstraintIds,
  getClassicActiveConstraintIds,
  getCountryCalibration,
  getSpicyActiveConstraintIds,
  loadDefaultNameDatabase,
  loadNameDatabaseForCountry,
  ROUND_CONSTRAINTS,
  sanitizeRoomForPeer,
  scoreRound,
} from "@/engine";
import * as botsModule from "@/engine/bots";
import { getDailyDateKey, getDailyPuzzleNumber } from "@/engine/dailyDate";
import { formatRankOrdinal, getLocale, resetI18nForTests, setLocale, t } from "@/i18n";
import {
  buildInviteUrl,
  buildRulePresetUrl,
  clearHostSession,
  clearHostSettings,
  clearPlayerSession,
  clearSoloCareerStats,
  createClientTransport,
  createHostTransport,
  extractRoomCodeFromUrl,
  extractRulePresetFromUrl,
  HOST_SESSION_STORAGE_KEY,
  HOST_SETTINGS_STORAGE_KEY,
  INVALID_REJOIN_REASON,
  isLocalhostUrl,
  loadHostSession,
  loadHostSettings,
  loadPlayerAvatar,
  loadPlayerProfile,
  loadPlayerSession,
  loadRulePresets,
  loadSoloCareerStats,
  PLAYER_AVATAR_STORAGE_KEY,
  PLAYER_PROFILE_STORAGE_KEY,
  recordDailyChallengeResult,
  SOLO_NICKNAME_STORAGE_KEY,
  sanitizeBaseUrl,
  saveHostSession,
  saveHostSettings,
  savePlayerAvatar,
  savePlayerProfile,
  savePlayerSession,
} from "@/network";
import { type DiagnosticRecord, registerDiagnosticSink } from "@/telemetry/diagnostics";
import {
  AVATAR_COLORS,
  AVATAR_EMOJIS,
  type Player,
  REACTION_EMOJIS,
  type RoomState,
  type RoundResult,
} from "@/types";
import relayHandler, { resetMemoryStoreForTests } from "../../server/room";
import type { NameInsights } from "../data/nameInsights";
import { getActiveAnnouncerElement, mountAnnouncerScope } from "./announcer";
import {
  createToastController,
  formatDocumentTitle,
  mountNamesisApp,
  SEAT_CLAIM_TIMEOUT_MS,
} from "./app";
import { AVATAR_COLOR_STYLES } from "./components/avatarBadge";
import {
  AVATAR_EMOJI_LABELS,
  createAvatarPicker,
  describeAvatar,
  formatAvatarTriggerLabel,
} from "./components/avatarPicker";
import {
  createKickConfirmationController,
  createKickPlayerButton,
  createStandingsKickControls,
  getStandingsKickSignature,
  KICK_CONFIRM_TIMEOUT_MS,
  reconcileStandingsKickRender,
} from "./components/kickPlayerButton";
import { buildNameInsightsBody, createNameInsightsCard } from "./components/nameInsightsCard";
import {
  createReactionOverlay,
  MAX_CONCURRENT_REACTION_NODES,
  REACTION_ANNOUNCE_THROTTLE_MS,
  REACTION_LABELS,
} from "./components/reactions";
import { createRecoveryActionButton, createRecoveryBanner } from "./components/recoveryBanner";
import {
  getNonValidStatusBadge,
  getRarityTierBadge,
  RARITY_TIER_META,
} from "./components/roundBadges";
import {
  copyToClipboard,
  formatHebrewCount,
  replaceChildrenPreservingFocus,
  setFieldError,
  shareOrCopy,
  stopConfetti,
  syncActionButton,
  syncToggleButton,
  transferFocusIfContained,
  triggerConfetti,
} from "./dom";
import { botsLoader, nameInsightsCardLoader } from "./lazyModules";
import {
  createHostReconnectingOverlay,
  openDailySummaryModal,
  openExitConfirmModal,
  openHowToPlayModal,
  openRoomInviteModal,
} from "./modals";
import { createCountdownScreen } from "./screens/countdown";
import { createHomeScreen } from "./screens/home";
import { createInputScreen } from "./screens/input";
import {
  createLobbyScreen,
  normalizeCustomConstraintPool,
  resolveLobbyMode,
} from "./screens/lobby";
import { createPodiumScreen } from "./screens/podium";
import { createResultsScreen } from "./screens/results";
import { createSwUpdateCoordinator } from "./swUpdate";

// Mock qrcode & canvas-confetti for fast hermetic jsdom tests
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

const MOCK_INSIGHTS_MAP: Record<string, NameInsights> = {
  עתליה: {
    name: "עתליה",
    total: 885,
    gender: { male: 15, female: 870 },
    sectors: { jewish: 880, muslim: 5, christian: 0, druze: 0 },
    decades: [
      { label: "שנות ה-50", shortLabel: "50׳", startYear: 1949, endYear: 1959, count: 40 },
      { label: "שנות ה-60", shortLabel: "60׳", startYear: 1960, endYear: 1969, count: 65 },
      { label: "שנות ה-70", shortLabel: "70׳", startYear: 1970, endYear: 1979, count: 95 },
      { label: "שנות ה-80", shortLabel: "80׳", startYear: 1980, endYear: 1989, count: 120 },
      { label: "שנות ה-90", shortLabel: "90׳", startYear: 1990, endYear: 1999, count: 140 },
      { label: "שנות ה-2000", shortLabel: "2000׳", startYear: 2000, endYear: 2009, count: 175 },
      { label: "שנות ה-2010", shortLabel: "2010׳", startYear: 2010, endYear: 2019, count: 190 },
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

const soundPlaySpy = vi.fn();

vi.mock("@/audio", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/audio")>();
  return {
    ...actual,
    createSoundController: vi.fn((...args: Parameters<typeof actual.createSoundController>) => {
      const ctrl = actual.createSoundController(...args);
      const origPlay = ctrl.play.bind(ctrl);
      return {
        ...ctrl,
        play: (cue: Parameters<typeof ctrl.play>[0], opts?: Parameters<typeof ctrl.play>[1]) => {
          soundPlaySpy(cue, opts);
          return origPlay(cue, opts);
        },
      };
    }),
  };
});

vi.mock("@/data/namesMeta", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/data/namesMeta")>();
  return {
    ...actual,
    getLoadedNamesDb: vi.fn(actual.getLoadedNamesDb),
  };
});

vi.mock("@/engine", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/engine")>();
  return {
    ...actual,
    createNameDatabase: vi.fn(actual.createNameDatabase),
    loadDefaultNameDatabase: vi.fn(actual.loadDefaultNameDatabase),
    loadNameDatabaseForCountry: vi.fn(actual.loadNameDatabaseForCountry),
    scoreRound: vi.fn(actual.scoreRound),
  };
});

vi.mock("@/i18n", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/i18n")>();
  return {
    ...actual,
    setLocale: vi.fn(actual.setLocale),
  };
});

// Mock network transport so UI tests remain 100% hermetic (no real PeerJS / sockets)
vi.mock("@/network", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/network")>();
  return {
    ...actual,
    createHostTransport: vi.fn((callbacks) => {
      let currentCode = "";
      let currentToken = "mock_relay_token";
      return {
        get status() {
          return "ready" as const;
        },
        get roomCode() {
          return currentCode;
        },
        get relayHostToken() {
          return currentToken;
        },
        start(code: string, persistedRelayHostToken?: string) {
          currentCode = code;
          if (persistedRelayHostToken) {
            currentToken = persistedRelayHostToken;
          }
          callbacks.onPeerStatusChange("ready", code);
        },
        reconnect: vi.fn(),
        broadcast: vi.fn(),
        kickPeer: vi.fn(),
        dispose: vi.fn(),
      };
    }),
    createClientTransport: vi.fn(() => ({
      get status() {
        return "connecting" as const;
      },
      get isLocalTab() {
        return false;
      },
      get reconnectState() {
        return {
          state: "idle" as const,
          attempt: 0,
          maxAttempts: 3,
          reason: null,
        };
      },
      connect: vi.fn(),
      reconnect: vi.fn(() => true),
      submitGuess: vi.fn(() => Promise.resolve(true)),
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

const openModalDialogs: HTMLDialogElement[] = [];

const onTestEscape = (ev: KeyboardEvent): void => {
  if (ev.key !== "Escape") return;
  for (let i = openModalDialogs.length - 1; i >= 0; i -= 1) {
    const dlg = openModalDialogs[i];
    if (!dlg?.isConnected || !dlg.hasAttribute("open")) continue;
    const cancelEv = new Event("cancel", { cancelable: true });
    dlg.dispatchEvent(cancelEv);
    if (!cancelEv.defaultPrevented && typeof dlg.close === "function") {
      dlg.close();
    }
    break;
  }
};

beforeEach(() => {
  if (typeof window !== "undefined") {
    window.scrollTo = vi.fn();
  }
  const dialogProto = HTMLDialogElement.prototype as HTMLDialogElement & {
    showModal?: () => void;
    close?: () => void;
  };
  if (typeof dialogProto.showModal !== "function") {
    dialogProto.showModal = function showModal(this: HTMLDialogElement) {
      this.setAttribute("open", "");
      if (!openModalDialogs.includes(this)) {
        openModalDialogs.push(this);
      }
    };
  }
  if (typeof dialogProto.close !== "function") {
    dialogProto.close = function close(this: HTMLDialogElement) {
      const wasOpen = this.hasAttribute("open");
      this.removeAttribute("open");
      const idx = openModalDialogs.indexOf(this);
      if (idx >= 0) openModalDialogs.splice(idx, 1);
      if (wasOpen) {
        this.dispatchEvent(new Event("close"));
      }
    };
  }
  document.addEventListener("keydown", onTestEscape);
});

afterEach(() => {
  document.removeEventListener("keydown", onTestEscape);
  openModalDialogs.length = 0;
});

describe("UI Security & XSS Helpers", () => {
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
    room.players["p1"] = makePlayer({
      id: "p1",
      nickname: xssNick,
      score: 115,
      firstPlaceCount: 1,
      validRounds: 1,
      bestRarityCount: 9,
    });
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

    // Podium check (also verifies mobile-first 1st place ordering on 3-player podium!)
    room.players["p3"] = makePlayer({ id: "p3", nickname: "תומר", score: 40, validRounds: 1 });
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

  it("validates live input spoiler-free across all levels, reserves feedback slot, reflects canSubmit on submit button, keeps unisex deferred, and preserves focus", () => {
    const dbFactoryMock = vi.mocked(createNameDatabase);
    dbFactoryMock.mockClear();

    const onSubmitGuess = vi.fn();
    const room = createRoomState("LIVEC", { hostPlays: true, roundDurationSec: 30 });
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

    const inputEl = root.querySelector<HTMLInputElement>("#inp-guess")!;
    const feedbackSlot = root.querySelector<HTMLElement>("#guess-feedback-slot")!;
    const liveFeedbackEl = root.querySelector<HTMLElement>("#live-constraint-feedback")!;
    const submitErrorEl = root.querySelector<HTMLElement>("#submit-error-msg")!;
    const submitBtn = root.querySelector<HTMLButtonElement>("#btn-submit-guess")!;
    const form = submitBtn.closest("form")!;

    expect(feedbackSlot).not.toBeNull();
    expect(feedbackSlot.hidden).toBe(false);
    expect(feedbackSlot.className).toContain("min-h-[2.25rem]");
    expect(feedbackSlot.contains(liveFeedbackEl)).toBe(true);
    expect(feedbackSlot.contains(submitErrorEl)).toBe(true);
    expect(liveFeedbackEl.getAttribute("aria-live")).toBeNull();
    expect(liveFeedbackEl.getAttribute("role")).toBeNull();
    expect(submitErrorEl.getAttribute("role")).toBeNull();
    expect(submitErrorEl.getAttribute("aria-live")).toBeNull();
    expect(liveFeedbackEl.hidden).toBe(true);
    expect(inputEl.getAttribute("aria-describedby")).toBe("live-constraint-feedback");

    // Initial empty state: submit button shows aria-disabled muted styling but remains clickable
    expect(submitBtn.disabled).toBe(false);
    expect(submitBtn.getAttribute("aria-disabled")).toBe("true");
    expect(submitBtn.className).not.toContain("btn-primary-glow");

    // Focus input and verify focus + element identity survive all live feedback transitions
    inputEl.focus();
    expect(document.activeElement).toBe(inputEl);

    // 1a. Empty & whitespace-only input stay silent in the reserved slot
    for (const quietSample of ["", "   "]) {
      inputEl.value = quietSample;
      inputEl.dispatchEvent(new Event("input", { bubbles: true }));
      expect(liveFeedbackEl.hidden).toBe(true);
      expect(liveFeedbackEl.textContent).toBe("");
      expect(feedbackSlot.hidden).toBe(false);
      expect(submitBtn.getAttribute("aria-disabled")).toBe("true");
      expect(submitBtn.className).not.toContain("btn-primary-glow");
      expect(root.querySelector("#inp-guess")).toBe(inputEl);
      expect(document.activeElement).toBe(inputEl);
    }

    // 1b. Single-letter Hebrew input shows neutral minimum-letter hint in slate tone
    inputEl.value = "א";
    inputEl.dispatchEvent(new Event("input", { bubbles: true }));
    expect(liveFeedbackEl.hidden).toBe(false);
    expect(liveFeedbackEl.textContent).toContain("הקלידו לפחות");
    expect(liveFeedbackEl.className).toContain("text-slate-300");
    expect(submitBtn.getAttribute("aria-disabled")).toBe("true");
    expect(submitBtn.className).not.toContain("btn-primary-glow");
    expect(document.activeElement).toBe(inputEl);

    // 1c. Non-Hebrew characters show live error feedback in rose tone without losing focus
    inputEl.value = "David123";
    inputEl.dispatchEvent(new Event("input", { bubbles: true }));
    expect(liveFeedbackEl.hidden).toBe(false);
    expect(liveFeedbackEl.textContent).toContain("אותיות בעברית בלבד");
    expect(liveFeedbackEl.className).toContain("text-rose-300");
    expect(submitBtn.getAttribute("aria-disabled")).toBe("true");
    expect(submitBtn.className).not.toContain("btn-primary-glow");
    expect(document.activeElement).toBe(inputEl);

    // 1d. Deterministic constraint mismatch shows amber warning live, blocks submit, and keeps #inp-guess active
    inputEl.value = "דוד";
    inputEl.dispatchEvent(new Event("input", { bubbles: true }));
    expect(liveFeedbackEl.hidden).toBe(false);
    expect(liveFeedbackEl.textContent).toContain("השם חייב להתחיל באות א");
    expect(liveFeedbackEl.className).toContain("text-amber-300");
    expect(submitBtn.getAttribute("aria-disabled")).toBe("true");
    expect(submitBtn.disabled).toBe(false);
    expect(document.activeElement).toBe(inputEl);

    // Clicking or submitting while blocked still triggers showSubmitError and focuses #inp-guess
    form.dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));
    expect(onSubmitGuess).not.toHaveBeenCalled();
    expect(submitErrorEl.hidden).toBe(false);
    expect(submitErrorEl.textContent).toContain("השם חייב להתחיל באות א");
    expect(liveFeedbackEl.hidden).toBe(true);
    expect(liveFeedbackEl.textContent).toBe("");
    expect(feedbackSlot.hidden).toBe(false);
    expect(root.querySelector<HTMLInputElement>("#inp-guess")).toBe(inputEl);
    expect(inputEl.disabled).toBe(false);
    expect(document.activeElement).toBe(inputEl);

    // 2. Valid deterministic input shows emerald positive feedback, enables glow CTA, and submits cleanly
    inputEl.value = "אבגדהוז";
    inputEl.dispatchEvent(new Event("input", { bubbles: true }));
    expect(submitErrorEl.hidden).toBe(true);
    expect(liveFeedbackEl.hidden).toBe(false);
    expect(liveFeedbackEl.textContent).toContain("✓ עומד באילוץ הסיבוב");
    expect(liveFeedbackEl.className).toContain("text-emerald-300");
    expect(submitBtn.getAttribute("aria-disabled")).toBeNull();
    expect(submitBtn.className).toContain("btn-primary-glow");
    expect(document.activeElement).toBe(inputEl);

    form.dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));
    expect(onSubmitGuess).toHaveBeenCalledWith("אבגדהוז");
    expect(root.querySelector("#inp-guess")).toBeNull();

    // 3. Unisex constraint shows deferred sky guidance, enables CTA, submits cleanly without touching NAMES_DB
    const onSubmitUnisex = vi.fn();
    const unisexRoom = createRoomState("UNISX", { hostPlays: true, roundDurationSec: 30 });
    unisexRoom.phase = "input";
    unisexRoom.constraint = "unisex";
    unisexRoom.roundRemainingMs = 30000;
    unisexRoom.players["p1"] = makePlayer({ id: "p1", nickname: "אני", isHost: true });

    root.replaceChildren();
    const unisexView = createInputScreen(unisexRoom, "host", "p1", {
      onSubmitGuess: onSubmitUnisex,
      onFinishRoundEarly: vi.fn(),
      onKickPlayer: vi.fn(),
    });
    root.appendChild(unisexView.element);

    const unisexInput = root.querySelector<HTMLInputElement>("#inp-guess")!;
    const unisexFeedback = root.querySelector<HTMLElement>("#live-constraint-feedback")!;
    const unisexSubmitBtn = root.querySelector<HTMLButtonElement>("#btn-submit-guess")!;
    const unisexForm = unisexSubmitBtn.closest("form")!;

    unisexInput.focus();
    unisexInput.value = "דוד";
    unisexInput.dispatchEvent(new Event("input", { bubbles: true }));
    expect(unisexFeedback.hidden).toBe(false);
    expect(unisexFeedback.textContent).toContain("שם יוניסקס — נבדק בסיום הסיבוב");
    expect(unisexFeedback.className).toContain("text-sky-300");
    expect(unisexSubmitBtn.getAttribute("aria-disabled")).toBeNull();
    expect(unisexSubmitBtn.className).toContain("btn-primary-glow");
    expect(document.activeElement).toBe(unisexInput);

    unisexForm.dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));
    expect(onSubmitUnisex).toHaveBeenCalledWith("דוד");

    // 4. Open round ("none") shows emerald valid feedback and finalizing disables both input and submit button
    const openRoom = createRoomState("OPEN1", { hostPlays: true, roundDurationSec: 30 });
    openRoom.phase = "input";
    openRoom.constraint = "none";
    openRoom.roundRemainingMs = 30000;
    openRoom.players["p1"] = makePlayer({ id: "p1", nickname: "אני", isHost: true });

    root.replaceChildren();
    const openView = createInputScreen(openRoom, "host", "p1", {
      onSubmitGuess: vi.fn(),
      onFinishRoundEarly: vi.fn(),
      onKickPlayer: vi.fn(),
    });
    root.appendChild(openView.element);

    const openInput = root.querySelector<HTMLInputElement>("#inp-guess")!;
    const openFeedback = root.querySelector<HTMLElement>("#live-constraint-feedback")!;
    const openSubmitBtn = root.querySelector<HTMLButtonElement>("#btn-submit-guess")!;

    openInput.value = "מתן";
    openInput.dispatchEvent(new Event("input", { bubbles: true }));
    expect(openFeedback.hidden).toBe(false);
    expect(openFeedback.textContent).toContain("✓ שם תקין בעברית — אפשר לשלוח");
    expect(openFeedback.className).toContain("text-emerald-300");
    expect(openSubmitBtn.getAttribute("aria-disabled")).toBeNull();
    expect(openSubmitBtn.className).toContain("btn-primary-glow");

    openRoom.phase = "finalizing";
    openView.patchRoom(openRoom);
    expect(openInput.disabled).toBe(true);
    expect(openSubmitBtn.disabled).toBe(true);

    expect(dbFactoryMock).not.toHaveBeenCalled();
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
    const playerLobby = createLobbyScreen(
      room,
      "player",
      "p2",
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
    root.replaceChildren(playerLobby.element);
    expect(root.textContent).not.toContain("סגנון אילוצים");
    expect(root.textContent).not.toContain("אילוצים:");
    expect(root.textContent).not.toContain("אפשרויות מתקדמות");

    const copyCodeBtn = Array.from(root.querySelectorAll<HTMLButtonElement>("button")).find(
      (btn) => btn.textContent?.trim() === "העתק",
    );
    expect(copyCodeBtn).toBeDefined();
    expect(copyCodeBtn?.getAttribute("aria-label")).toBe("העתק קוד חדר");
    expect(
      copyCodeBtn?.getAttribute("aria-label")?.startsWith(copyCodeBtn.textContent?.trim() ?? ""),
    ).toBe(true);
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
    const exitDialog = root.querySelector('[role="alertdialog"]');
    expect(exitDialog?.tagName).toBe("DIALOG");
    expect(exitDialog?.getAttribute("aria-modal")).toBe("true");
    expect(exitDialog?.getAttribute("aria-labelledby")).toBe("modal-exit-confirm-title");
    expect(exitDialog?.getAttribute("aria-describedby")).toBe("modal-exit-confirm-desc");
    const exitDesc = exitDialog?.querySelector<HTMLParagraphElement>("#modal-exit-confirm-desc");
    expect(exitDesc).not.toBeNull();
    expect(exitDesc?.textContent).toContain("יציאה תסגור את החדר");
    const confirmBtn = root.querySelector<HTMLButtonElement>("#btn-confirm-exit");
    confirmBtn?.click();
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(root.querySelector('[role="alertdialog"]')).toBeNull();
  });

  it("renders How-to-Play modal with unwrapped <bdi> title, 90vh fallback class, and verified CBS examples", () => {
    const modal = openHowToPlayModal(root);
    const dialog = root.querySelector<HTMLDialogElement>("dialog#modal-how-to-play");
    expect(dialog).not.toBeNull();
    expect(dialog?.classList.contains("namesis-dialog-max-h")).toBe(true);
    expect(dialog?.className).not.toContain("max-h-[90dvh]");

    const heading = dialog?.querySelector<HTMLHeadingElement>("#modal-how-to-play-title");
    expect(heading).not.toBeNull();
    expect(heading?.classList.contains("truncate")).toBe(false);
    expect(heading?.classList.contains("leading-tight")).toBe(true);
    expect(heading?.classList.contains("break-words")).toBe(true);
    expect(heading?.textContent).toBe("איך משחקים ב-Namesis?");

    const bdi = heading?.querySelector("bdi");
    expect(bdi).not.toBeNull();
    expect(bdi?.getAttribute("dir")).toBe("ltr");
    expect(bdi?.textContent).toBe("Namesis");

    // Verified CBS examples from NAMES_DB (מתושלח replaces missing אחיתופל)
    expect(NAMES_DB["דוד"]).toBe(97354);
    expect(NAMES_DB["עתליה"]).toBe(615);
    expect(NAMES_DB["מתושלח"]).toBe(5);
    expect(NAMES_DB["מתושלח"]!).toBeLessThan(getCountryCalibration("IL").ultraRareThreshold);
    expect(NAMES_DB["אחיתופל"]).toBeUndefined();

    expect(dialog?.textContent).toContain("דוד");
    expect(dialog?.textContent).toContain("97,354 אנשים");
    expect(dialog?.textContent).toContain("עתליה");
    expect(dialog?.textContent).toContain("615 אנשים");
    expect(dialog?.textContent).toContain("מתושלח");
    expect(dialog?.textContent).toContain("5 אנשים");
    expect(dialog?.textContent).not.toContain("אחיתופל");

    modal.close();
  });

  it("renders How-to-Play modal with all 4 steps and 3 CBS examples using compact spacing", () => {
    const modal = openHowToPlayModal(root);
    const dialog = root.querySelector<HTMLDialogElement>("dialog#modal-how-to-play")!;
    expect(dialog).not.toBeNull();

    const stepsList = dialog.querySelector<HTMLOListElement>("ol");
    expect(stepsList).not.toBeNull();
    expect(stepsList?.classList.contains("space-y-2")).toBe(true);

    const stepItems = Array.from(stepsList?.querySelectorAll<HTMLLIElement>(":scope > li") ?? []);
    expect(stepItems).toHaveLength(4);
    for (const item of stepItems) {
      expect(item.classList.contains("px-3")).toBe(true);
      expect(item.classList.contains("py-2.5")).toBe(true);
      const desc = item.querySelector("p");
      expect(desc?.classList.contains("leading-snug")).toBe(true);
      expect(desc?.classList.contains("leading-relaxed")).toBe(false);
    }

    const exampleStrip = stepsList?.nextElementSibling as HTMLElement | null;
    expect(exampleStrip).not.toBeNull();
    expect(exampleStrip?.classList.contains("mt-2.5")).toBe(true);

    const exampleGrid = exampleStrip?.querySelector<HTMLElement>(".grid");
    const exampleCards = Array.from(exampleGrid?.children ?? []) as HTMLElement[];
    expect(exampleCards).toHaveLength(3);
    expect(exampleCards.map((c) => c.firstElementChild?.textContent)).toEqual([
      "דוד",
      "עתליה",
      "מתושלח",
    ]);
    for (const card of exampleCards) {
      expect(card.classList.contains("p-2")).toBe(true);
      expect(card.classList.contains("p-2.5")).toBe(false);
    }

    modal.close();
  });

  it("toggles the non-interactive dialog scroll fade only during vertical overflow and cleans up listeners on close", () => {
    const addWindowListenerSpy = vi.spyOn(window, "addEventListener");
    const removeWindowListenerSpy = vi.spyOn(window, "removeEventListener");

    const modal = openHowToPlayModal(root);
    const dialog = root.querySelector<HTMLDialogElement>("dialog#modal-how-to-play")!;
    const scrollBody = dialog.querySelector<HTMLElement>('[role="region"]')!;
    const scrollWrapper = scrollBody.parentElement as HTMLElement;
    const scrollFade = scrollWrapper.querySelector<HTMLElement>(".namesis-dialog-scroll-fade");

    expect(scrollWrapper).not.toBeNull();
    expect(scrollWrapper.classList.contains("relative")).toBe(true);
    expect(scrollFade).not.toBeNull();
    expect(scrollFade?.getAttribute("aria-hidden")).toBe("true");

    // Default jsdom layout (scrollHeight === 0, clientHeight === 0) keeps fade hidden
    expect(scrollWrapper.dataset.scrollFade).toBe("false");

    // Simulate vertical overflow via configurable layout getters
    const mockScrollHeight = 600;
    let mockClientHeight = 320;
    let mockScrollTop = 0;
    Object.defineProperties(scrollBody, {
      scrollHeight: { configurable: true, get: () => mockScrollHeight },
      clientHeight: { configurable: true, get: () => mockClientHeight },
      scrollTop: {
        configurable: true,
        get: () => mockScrollTop,
        set: (value: number) => {
          mockScrollTop = value;
        },
      },
    });

    // Resize triggers recomputation -> remaining = 280px > 2px -> fade visible
    window.dispatchEvent(new Event("resize"));
    expect(scrollWrapper.dataset.scrollFade).toBe("true");

    // Scrolling near bottom (remaining = 3px > 2px) keeps fade visible
    mockScrollTop = 277;
    scrollBody.dispatchEvent(new Event("scroll"));
    expect(scrollWrapper.dataset.scrollFade).toBe("true");

    // Scrolling within 2px of bottom (remaining = 2px) hides fade
    mockScrollTop = 278;
    scrollBody.dispatchEvent(new Event("scroll"));
    expect(scrollWrapper.dataset.scrollFade).toBe("false");

    // Scrolling back up reveals fade again
    mockScrollTop = 100;
    scrollBody.dispatchEvent(new Event("scroll"));
    expect(scrollWrapper.dataset.scrollFade).toBe("true");

    // Viewport resize where content fits (clientHeight >= scrollHeight) hides fade
    mockScrollTop = 0;
    mockClientHeight = 600;
    window.dispatchEvent(new Event("resize"));
    expect(scrollWrapper.dataset.scrollFade).toBe("false");

    const resizeAddCall = addWindowListenerSpy.mock.calls.find(([type]) => type === "resize");
    expect(resizeAddCall).toBeDefined();
    const resizeHandler = resizeAddCall?.[1];

    const removeScrollListenerSpy = vi.spyOn(scrollBody, "removeEventListener");
    modal.close();

    expect(removeScrollListenerSpy).toHaveBeenCalledWith("scroll", resizeHandler);
    expect(removeWindowListenerSpy).toHaveBeenCalledWith("resize", resizeHandler);

    // Events dispatched after close must not mutate data-scroll-fade
    mockClientHeight = 200;
    window.dispatchEvent(new Event("resize"));
    scrollBody.dispatchEvent(new Event("scroll"));
    expect(scrollWrapper.dataset.scrollFade).toBe("false");

    addWindowListenerSpy.mockRestore();
    removeWindowListenerSpy.mockRestore();
  });

  it("applies bottom safe-area clearance classes to #main-content and Home container", () => {
    const dispose = mountNamesisApp(root);
    const screenMount = root.querySelector<HTMLElement>("main#main-content");
    const homeContainer = screenMount?.firstElementChild as HTMLElement | null;

    expect(screenMount).not.toBeNull();
    expect(screenMount?.classList.contains("safe-area-bottom")).toBe(true);

    expect(homeContainer).not.toBeNull();
    expect(homeContainer?.classList.contains("safe-bottom-clearance")).toBe(true);
    expect(homeContainer?.classList.contains("pb-10")).toBe(false);

    dispose();
  });

  it("uses min-h-dvh on #app and applies safe-area shell classes and CSS rules to topNav, skipLink, and reducedStrip", () => {
    const indexHtml = readFileSync(resolve(process.cwd(), "index.html"), "utf8");
    expect(indexHtml).toContain('<div id="app" class="min-h-dvh flex flex-col">');
    expect(indexHtml).not.toMatch(/<div[^>]*id="app"[^>]*min-h-screen/);
    expect(indexHtml).toMatch(/min-height:\s*100vh;[\s\S]*?min-height:\s*100dvh;/);

    const mainCss = readFileSync(resolve(process.cwd(), "src/styles/main.css"), "utf8");
    expect(mainCss).toMatch(/min-height:\s*100vh;[\s\S]*?min-height:\s*100dvh;/);

    const topNavRuleMatch = mainCss.match(/\.safe-area-top-nav\s*\{[\s\S]*?\}/);
    expect(topNavRuleMatch).not.toBeNull();
    expect(topNavRuleMatch![0]).toContain(
      "padding-top: calc(0.75rem + env(safe-area-inset-top, 0px));",
    );
    expect(topNavRuleMatch![0]).toContain(
      "padding-left: calc(0.75rem + env(safe-area-inset-left, 0px));",
    );
    expect(topNavRuleMatch![0]).toContain(
      "padding-right: calc(0.75rem + env(safe-area-inset-right, 0px));",
    );

    const topNavSmRuleMatch = mainCss.match(
      /@media\s*\(min-width:\s*640px\)\s*\{\s*\.safe-area-top-nav\s*\{[\s\S]*?\}\s*\}/,
    );
    expect(topNavSmRuleMatch).not.toBeNull();
    expect(topNavSmRuleMatch![0]).toContain(
      "padding-left: calc(1rem + env(safe-area-inset-left, 0px));",
    );
    expect(topNavSmRuleMatch![0]).toContain(
      "padding-right: calc(1rem + env(safe-area-inset-right, 0px));",
    );

    const skipLinkRuleMatch = mainCss.match(/\.safe-area-skip-link:focus\s*\{[\s\S]*?\}/);
    expect(skipLinkRuleMatch).not.toBeNull();
    expect(skipLinkRuleMatch![0]).toContain("top: calc(0.75rem + env(safe-area-inset-top, 0px));");
    expect(skipLinkRuleMatch![0]).toContain(
      "inset-inline-start: calc(0.75rem + env(safe-area-inset-left, 0px));",
    );

    const skipLinkRtlRuleMatch = mainCss.match(
      /\[dir="rtl"\]\s+\.safe-area-skip-link:focus\s*\{[\s\S]*?\}/,
    );
    expect(skipLinkRtlRuleMatch).not.toBeNull();
    expect(skipLinkRtlRuleMatch![0]).toContain(
      "inset-inline-start: calc(0.75rem + env(safe-area-inset-right, 0px));",
    );

    const bottomOffsetRuleMatch = mainCss.match(/\.safe-area-bottom-offset\s*\{[\s\S]*?\}/);
    expect(bottomOffsetRuleMatch).not.toBeNull();
    expect(bottomOffsetRuleMatch![0]).toContain(
      "bottom: var(--namesis-toast-bottom-offset, calc(env(safe-area-inset-bottom, 0px) + 0.75rem));",
    );
    expect(bottomOffsetRuleMatch![0]).toContain(
      "padding-left: calc(0.75rem + env(safe-area-inset-left, 0px));",
    );
    expect(bottomOffsetRuleMatch![0]).toContain(
      "padding-right: calc(0.75rem + env(safe-area-inset-right, 0px));",
    );

    const dispose = mountNamesisApp(root);
    const topNav = root.querySelector<HTMLElement>("nav");
    const skipLink = root.querySelector<HTMLAnchorElement>("#skip-to-main");

    expect(topNav).not.toBeNull();
    expect(topNav?.classList.contains("safe-area-top-nav")).toBe(true);
    expect(topNav?.classList.contains("px-3")).toBe(false);
    expect(topNav?.classList.contains("sm:px-4")).toBe(false);
    expect(topNav?.classList.contains("px-4")).toBe(false);
    expect(topNav?.classList.contains("pt-3")).toBe(false);

    expect(skipLink).not.toBeNull();
    expect(skipLink?.classList.contains("safe-area-skip-link")).toBe(true);
    expect(skipLink?.classList.contains("focus:top-3")).toBe(false);
    expect(skipLink?.classList.contains("focus:start-3")).toBe(false);

    const overlay = createReactionOverlay();
    const reducedStrip = overlay.element.querySelector<HTMLElement>(".reaction-reduced-strip");
    expect(reducedStrip).not.toBeNull();
    expect(reducedStrip?.classList.contains("safe-area-bottom-offset")).toBe(true);
    expect(reducedStrip?.classList.contains("bottom-3")).toBe(false);
    expect(reducedStrip?.classList.contains("px-3")).toBe(false);

    overlay.dispose();
    dispose();
  });

  it("dismisses native <dialog> on outside backdrop click but stays open on inside card click", () => {
    const triggerBtn = document.createElement("button");
    triggerBtn.textContent = "פתח";
    root.appendChild(triggerBtn);
    triggerBtn.focus();

    const modal = openHowToPlayModal(root);
    const dialog = root.querySelector<HTMLDialogElement>("dialog#modal-how-to-play");
    expect(dialog).not.toBeNull();
    expect(dialog?.hasAttribute("open")).toBe(true);

    vi.spyOn(dialog!, "getBoundingClientRect").mockReturnValue({
      left: 100,
      right: 500,
      top: 100,
      bottom: 400,
      width: 400,
      height: 300,
      x: 100,
      y: 100,
      toJSON: () => ({}),
    });

    // Click inside dialog bounds -> remains open
    dialog!.dispatchEvent(new MouseEvent("click", { bubbles: true, clientX: 250, clientY: 200 }));
    expect(root.querySelector("dialog#modal-how-to-play")).not.toBeNull();

    // Click outside dialog bounds (on ::backdrop) -> closes & restores focus
    dialog!.dispatchEvent(new MouseEvent("click", { bubbles: true, clientX: 20, clientY: 20 }));
    expect(root.querySelector("dialog#modal-how-to-play")).toBeNull();
    expect(document.activeElement).toBe(triggerBtn);
    modal.close();
  });

  it("wraps Tab and Shift+Tab focus strictly inside open native <dialog>", () => {
    const modal = openHowToPlayModal(root);
    const dialog = root.querySelector<HTMLDialogElement>("dialog#modal-how-to-play")!;
    const buttons = Array.from(dialog.querySelectorAll<HTMLButtonElement>("button"));
    expect(buttons.length).toBe(2);
    const [closeBtn, okBtn] = buttons;

    const bodyWrapper = dialog.querySelector<HTMLElement>('[role="region"]');
    expect(bodyWrapper).not.toBeNull();
    expect(bodyWrapper?.hasAttribute("tabindex")).toBe(false);
    expect(bodyWrapper?.getAttribute("aria-labelledby")).toBe("modal-how-to-play-title");

    const focusableSelector =
      'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

    // Without vertical overflow, bodyWrapper is omitted from the Tab order
    expect(Array.from(dialog.querySelectorAll<HTMLElement>(focusableSelector))).toEqual([
      closeBtn,
      okBtn,
    ]);

    // Initial focus is on closeBtn; Shift+Tab wraps to okBtn
    expect(document.activeElement).toBe(closeBtn);
    const shiftTab = new KeyboardEvent("keydown", {
      key: "Tab",
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    dialog.dispatchEvent(shiftTab);
    expect(shiftTab.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(okBtn);

    // Tab from okBtn wraps back to closeBtn
    const forwardTab = new KeyboardEvent("keydown", {
      key: "Tab",
      bubbles: true,
      cancelable: true,
    });
    dialog.dispatchEvent(forwardTab);
    expect(forwardTab.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(closeBtn);

    // Tab from closeBtn defers to native Tab order
    const tabFromClose = new KeyboardEvent("keydown", {
      key: "Tab",
      bubbles: true,
      cancelable: true,
    });
    dialog.dispatchEvent(tabFromClose);
    expect(tabFromClose.defaultPrevented).toBe(false);

    // When content overflows vertically, bodyWrapper becomes keyboard-scrollable (tabindex="0")
    let mockClientHeight = 320;
    Object.defineProperties(bodyWrapper!, {
      scrollHeight: { configurable: true, get: () => 600 },
      clientHeight: { configurable: true, get: () => mockClientHeight },
    });
    window.dispatchEvent(new Event("resize"));
    expect(bodyWrapper?.getAttribute("tabindex")).toBe("0");
    expect(Array.from(dialog.querySelectorAll<HTMLElement>(focusableSelector))).toEqual([
      closeBtn,
      bodyWrapper,
      okBtn,
    ]);

    bodyWrapper!.focus();
    expect(document.activeElement).toBe(bodyWrapper);

    const tabFromBody = new KeyboardEvent("keydown", {
      key: "Tab",
      bubbles: true,
      cancelable: true,
    });
    dialog.dispatchEvent(tabFromBody);
    expect(tabFromBody.defaultPrevented).toBe(false);

    const shiftTabFromBody = new KeyboardEvent("keydown", {
      key: "Tab",
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    dialog.dispatchEvent(shiftTabFromBody);
    expect(shiftTabFromBody.defaultPrevented).toBe(false);

    // When overflow disappears while bodyWrapper holds focus, tabindex is removed and focus stays inside dialog
    mockClientHeight = 600;
    window.dispatchEvent(new Event("resize"));
    expect(bodyWrapper?.hasAttribute("tabindex")).toBe(false);
    expect(Array.from(dialog.querySelectorAll<HTMLElement>(focusableSelector))).toEqual([
      closeBtn,
      okBtn,
    ]);
    expect(document.activeElement).toBe(closeBtn);

    modal.close();
  });

  it("opens Host Reconnecting alertdialog with aria-describedby, blocks Escape, and restores focus on close", () => {
    const gameBtn = document.createElement("button");
    gameBtn.textContent = "שליחה";
    root.appendChild(gameBtn);
    gameBtn.focus();

    const onReturnHome = vi.fn();
    const overlay = createHostReconnectingOverlay(root, onReturnHome);
    const dialog = root.querySelector<HTMLDialogElement>("dialog#overlay-host-reconnecting");

    expect(dialog).not.toBeNull();
    expect(dialog?.getAttribute("role")).toBe("alertdialog");
    expect(dialog?.getAttribute("aria-modal")).toBe("true");
    expect(dialog?.getAttribute("aria-labelledby")).toBe("overlay-reconnecting-title");
    expect(dialog?.getAttribute("aria-describedby")).toBe("overlay-reconnecting-desc");
    expect(root.querySelector("#overlay-reconnecting-desc")).not.toBeNull();

    // Initial focus moves immediately to the return-home button
    const returnHomeBtn = dialog?.querySelector<HTMLButtonElement>("button");
    expect(returnHomeBtn).not.toBeNull();
    expect(document.activeElement).toBe(returnHomeBtn);

    // Escape is prevented and does not dismiss the alertdialog
    const cancelEv = new Event("cancel", { cancelable: true });
    dialog!.dispatchEvent(cancelEv);
    expect(cancelEv.defaultPrevented).toBe(true);
    expect(root.querySelector("dialog#overlay-host-reconnecting")).not.toBeNull();

    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(root.querySelector("dialog#overlay-host-reconnecting")).not.toBeNull();

    // Return-home button remains keyboard/click operable
    returnHomeBtn!.click();
    expect(onReturnHome).toHaveBeenCalledTimes(1);

    // Closing on reconnect removes dialog and restores focus to prior element
    overlay.close();
    expect(root.querySelector("dialog#overlay-host-reconnecting")).toBeNull();
    expect(document.activeElement).toBe(gameBtn);
  });

  it("suppresses global Alt+M mute shortcut while a modal dialog is open", () => {
    const dispose = mountNamesisApp(root);
    const muteBtn = root.querySelector<HTMLButtonElement>("#btn-mute")!;
    const helpBtn = root.querySelector<HTMLButtonElement>("#btn-how-to-play")!;

    expect(muteBtn.getAttribute("aria-pressed")).toBe("false");

    // Open How-to-Play modal and press Alt+M -> mute state must NOT change
    helpBtn.click();
    expect(root.querySelector("dialog#modal-how-to-play")).not.toBeNull();

    const modalKeyEv = new KeyboardEvent("keydown", {
      key: "m",
      code: "KeyM",
      altKey: true,
      bubbles: true,
      cancelable: true,
    });
    document.dispatchEvent(modalKeyEv);
    expect(muteBtn.getAttribute("aria-pressed")).toBe("false");
    expect(modalKeyEv.defaultPrevented).toBe(false);

    // Close modal via Escape -> Alt+M shortcut works again
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(root.querySelector("dialog#modal-how-to-play")).toBeNull();

    const postCloseEv = new KeyboardEvent("keydown", {
      key: "m",
      code: "KeyM",
      altKey: true,
      bubbles: true,
      cancelable: true,
    });
    document.dispatchEvent(postCloseEv);
    expect(muteBtn.getAttribute("aria-pressed")).toBe("true");
    expect(postCloseEv.defaultPrevented).toBe(true);

    dispose();
  });

  it("requires Alt+M for the global mute shortcut, exposes shortcut metadata, and ignores bare keys or editable fields", () => {
    vi.useFakeTimers();
    const dispose = mountNamesisApp(root);
    const muteBtn = root.querySelector<HTMLButtonElement>("#btn-mute")!;
    const soloBtn = root.querySelector<HTMLButtonElement>("#btn-solo-quick-play")!;

    // Metadata communicates Alt+M shortcut
    expect(muteBtn.getAttribute("aria-keyshortcuts")).toBe("Alt+M");
    expect(muteBtn.getAttribute("title")).toBe("השתק צלילים (Alt+M)");
    expect(muteBtn.getAttribute("aria-pressed")).toBe("false");

    // Bare single-character presses (m, M, Hebrew צ) on a focused non-editable control must NOT toggle mute
    soloBtn.focus();
    for (const init of [
      { key: "m", code: "KeyM" },
      { key: "M", code: "KeyM", shiftKey: true },
      { key: "צ", code: "KeyM" },
    ]) {
      const ev = new KeyboardEvent("keydown", { ...init, bubbles: true, cancelable: true });
      soloBtn.dispatchEvent(ev);
      expect(muteBtn.getAttribute("aria-pressed")).toBe("false");
      expect(ev.defaultPrevented).toBe(false);
    }

    // Extra modifiers alongside Alt (Ctrl, Meta, Shift) and held-key repeats must NOT toggle mute
    for (const init of [
      { key: "m", code: "KeyM", altKey: true, ctrlKey: true },
      { key: "m", code: "KeyM", altKey: true, metaKey: true },
      { key: "M", code: "KeyM", altKey: true, shiftKey: true },
      { key: "m", code: "KeyM", altKey: true, repeat: true },
    ]) {
      const ev = new KeyboardEvent("keydown", { ...init, bubbles: true, cancelable: true });
      soloBtn.dispatchEvent(ev);
      expect(muteBtn.getAttribute("aria-pressed")).toBe("false");
      expect(ev.defaultPrevented).toBe(false);
    }

    // Alt+M (including macOS Option+M producing 'µ' with code KeyM) toggles mute and calls preventDefault()
    const macOptionMEv = new KeyboardEvent("keydown", {
      key: "µ",
      code: "KeyM",
      altKey: true,
      bubbles: true,
      cancelable: true,
    });
    soloBtn.dispatchEvent(macOptionMEv);
    expect(muteBtn.getAttribute("aria-pressed")).toBe("true");
    expect(muteBtn.getAttribute("title")).toBe("הפעל צלילים (Alt+M)");
    expect(macOptionMEv.defaultPrevented).toBe(true);

    // Fallback key match (Hebrew צ without code) also toggles mute when Alt is held
    const hebrewAltEv = new KeyboardEvent("keydown", {
      key: "צ",
      altKey: true,
      bubbles: true,
      cancelable: true,
    });
    soloBtn.dispatchEvent(hebrewAltEv);
    expect(muteBtn.getAttribute("aria-pressed")).toBe("false");
    expect(muteBtn.getAttribute("title")).toBe("השתק צלילים (Alt+M)");
    expect(hebrewAltEv.defaultPrevented).toBe(true);

    // Start a Solo round and verify Alt+M does NOT toggle mute when dispatched inside #inp-guess
    soloBtn.click();
    root.querySelector<HTMLButtonElement>("#btn-start-game")!.click();
    vi.advanceTimersByTime(3200);

    const guessInput = root.querySelector<HTMLInputElement>("#inp-guess")!;
    expect(guessInput).not.toBeNull();
    guessInput.focus();

    const insideInputEv = new KeyboardEvent("keydown", {
      key: "m",
      code: "KeyM",
      altKey: true,
      bubbles: true,
      cancelable: true,
    });
    guessInput.dispatchEvent(insideInputEv);
    expect(muteBtn.getAttribute("aria-pressed")).toBe("false");
    expect(insideInputEv.defaultPrevented).toBe(false);

    dispose();
  });

  it("runs compact Solo Quick Play without multiplayer chrome or hostTransport, persists solo nickname, and completes a round", async () => {
    vi.useFakeTimers();
    const hostTransportMock = vi.mocked(createHostTransport);
    hostTransportMock.mockClear();

    const dispose = mountNamesisApp(root);

    // 1-click Solo Quick Play from Home with empty #inp-nick uses "שחקן" fallback
    const joinNickInput = root.querySelector<HTMLInputElement>("#inp-nick")!;
    expect(joinNickInput.value).toBe("");

    const exitBtn = root.querySelector<HTMLButtonElement>("#btn-exit-room");
    expect(exitBtn?.hidden).toBe(true);
    const soloBtn = root.querySelector<HTMLButtonElement>("#btn-solo-quick-play");
    expect(soloBtn).not.toBeNull();
    soloBtn!.click();
    expect(exitBtn?.hidden).toBe(false);

    // Zero multiplayer hostTransport / POST /api/room calls in solo mode
    expect(hostTransportMock).not.toHaveBeenCalled();

    // Compact solo setup omits QR, room code, invite buttons, peer badge, localhost warning, and hostPlays toggle
    expect(root.querySelector("#peer-status-badge")).toBeNull();
    expect(root.querySelector("#lobby-qr-img")).toBeNull();
    expect(root.querySelector("#lobby-room-code")).toBeNull();
    expect(root.querySelector("#qr-local-warning")).toBeNull();
    expect(root.querySelector("#btn-copy-invite")).toBeNull();
    expect(root.querySelector("#btn-share-invite")).toBeNull();
    expect(root.querySelector("#btn-toggle-host-plays")).toBeNull();

    // Header room code pill is hidden in solo mode
    const headerRoomPill = root.querySelector<HTMLButtonElement>("#btn-room-invite");
    expect(headerRoomPill?.hidden).toBe(true);
    expect(headerRoomPill?.textContent).toBe("");

    // First-time solo player with empty Home nickname starts with empty #inp-host-nick (placeholder "שחקן")
    const soloNickInput = root.querySelector<HTMLInputElement>("#inp-host-nick");
    expect(soloNickInput).not.toBeNull();
    expect(soloNickInput?.value).toBe("");
    expect(root.textContent).not.toContain("שחקן/ית");

    // Editing inline nickname persists it for future solo matches after 250ms debounce
    soloNickInput!.value = "רוני";
    soloNickInput!.dispatchEvent(new Event("input", { bubbles: true }));
    expect(loadPlayerProfile().nickname).toBeNull();
    vi.advanceTimersByTime(250);
    expect(loadPlayerProfile().nickname).toBe("רוני");

    // Compact bot roster starts with 3 bots; adding and removing bots works
    expect(root.querySelectorAll("#player-list > li").length).toBe(3);
    root.querySelector<HTMLButtonElement>("#btn-add-bot")!.click();
    expect(root.querySelectorAll("#player-list > li").length).toBe(4);
    const firstRemoveBotBtn = root.querySelector<HTMLButtonElement>("#player-list > li button");
    firstRemoveBotBtn!.click();
    expect(root.querySelectorAll("#player-list > li").length).toBe(3);

    // Start CTA is pinned inside the sticky bottom bar and enabled
    const startBar = root.querySelector<HTMLElement>("#lobby-start-bar");
    expect(startBar).not.toBeNull();
    const startBtn = startBar!.querySelector<HTMLButtonElement>("#btn-start-game");
    expect(startBtn).not.toBeNull();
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
    submitBtn!
      .closest("form")!
      .dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));

    // Locked confirmation card appears
    expect(root.textContent).toContain("הניחוש נשלח");

    // Advance timers so bots finish and round finalizes to Results with the edited solo nickname
    await vi.advanceTimersByTimeAsync(31_000);
    expect(root.textContent).toContain("חשיפת הנדירות");
    expect(root.textContent).toContain("רוני");

    dispose();

    // Re-mounting and starting Solo Quick Play pre-fills the persisted solo nickname
    const dispose2 = mountNamesisApp(root);
    root.querySelector<HTMLButtonElement>("#btn-solo-quick-play")!.click();
    expect(root.querySelector<HTMLInputElement>("#inp-host-nick")?.value).toBe("רוני");

    // Switch-to-party action opens a networked multiplayer host room with QR & invite controls
    const switchBtn = root.querySelector<HTMLButtonElement>("#btn-switch-to-party");
    expect(switchBtn).not.toBeNull();
    switchBtn!.click();
    expect(hostTransportMock).toHaveBeenCalledTimes(1);
    expect(root.querySelector("#peer-status-badge")?.textContent).toContain("חיבור חי");
    expect(root.querySelector("#lobby-room-code")).not.toBeNull();
    expect(root.querySelector("#btn-toggle-host-plays")).not.toBeNull();

    dispose2();
  });

  it("carries Home nickname and avatar into Solo Quick Play, preserves saved nickname on empty input, and syncs across Home, Solo, Join, and legacy storage", async () => {
    vi.useFakeTimers();

    // 1. First-run: typing "נועה" in #inp-nick and picking frog avatar carries both into Solo Lobby
    const dispose = mountNamesisApp(root);
    const homeNickInput = root.querySelector<HTMLInputElement>("#inp-nick")!;
    homeNickInput.value = "  נועה  ";
    homeNickInput.dispatchEvent(new Event("input", { bubbles: true }));

    // Open Home avatar picker and choose frog emoji
    root.querySelector<HTMLButtonElement>("#btn-home-avatar-toggle")!.click();
    const frogBtn = root.querySelector<HTMLButtonElement>(
      '#home-avatar-picker button[data-avatar-emoji-option="🐸"]',
    )!;
    expect(frogBtn).not.toBeNull();
    frogBtn.click();

    root.querySelector<HTMLButtonElement>("#btn-solo-quick-play")!.click();
    const soloNickInput = root.querySelector<HTMLInputElement>("#inp-host-nick")!;
    expect(soloNickInput.value).toBe("נועה");
    expect(root.querySelector("#solo-avatar-preview")?.textContent).toContain("🐸");
    expect(loadPlayerProfile().nickname).toBe("נועה");
    expect(loadPlayerProfile().avatar?.emoji).toBe("🐸");

    // Verify host player record in Solo receives "נועה" by playing through a round
    root.querySelector<HTMLButtonElement>("#btn-start-game")!.click();
    vi.advanceTimersByTime(3200);
    const guessInput = root.querySelector<HTMLInputElement>("#inp-guess")!;
    guessInput.value = "עתליה";
    guessInput.dispatchEvent(new Event("input", { bubbles: true }));
    root
      .querySelector<HTMLButtonElement>("#btn-submit-guess")!
      .closest("form")!
      .dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));
    await vi.advanceTimersByTimeAsync(31_000);
    expect(root.textContent).toContain("נועה");

    // Return to Home (confirm exit during active Solo results), re-enter Solo Lobby, and edit #inp-host-nick
    root.querySelector<HTMLButtonElement>("#btn-exit-room")!.click();
    root.querySelector<HTMLButtonElement>("#btn-confirm-exit")!.click();
    expect(root.querySelector<HTMLInputElement>("#inp-nick")?.value).toBe("נועה");

    root.querySelector<HTMLButtonElement>("#btn-solo-quick-play")!.click();
    const soloNickInput2 = root.querySelector<HTMLInputElement>("#inp-host-nick")!;
    soloNickInput2.value = "דנה";
    soloNickInput2.dispatchEvent(new Event("input", { bubbles: true }));
    vi.advanceTimersByTime(250);
    expect(loadPlayerProfile().nickname).toBe("דנה");

    // Exit Solo back to Home -> #inp-nick reflects "דנה"
    root.querySelector<HTMLButtonElement>("#btn-exit-room")!.click();
    const homeNickAfterExit = root.querySelector<HTMLInputElement>("#inp-nick")!;
    expect(homeNickAfterExit.value).toBe("דנה");

    // 3. Clearing #inp-nick (or whitespace-only) and clicking Solo Quick Play loads saved nickname without clearing it
    homeNickAfterExit.value = "   ";
    homeNickAfterExit.dispatchEvent(new Event("input", { bubbles: true }));
    expect(loadPlayerProfile().nickname).toBe("דנה");
    root.querySelector<HTMLButtonElement>("#btn-solo-quick-play")!.click();
    expect(root.querySelector<HTMLInputElement>("#inp-host-nick")?.value).toBe("דנה");

    dispose();

    // 4. Legacy SOLO_NICKNAME_STORAGE_KEY migration on first visit after upgrade
    localStorage.clear();
    localStorage.setItem(SOLO_NICKNAME_STORAGE_KEY, "יובל");
    expect(localStorage.getItem(PLAYER_PROFILE_STORAGE_KEY)).toBeNull();

    const disposeLegacy = mountNamesisApp(root);
    expect(root.querySelector<HTMLInputElement>("#inp-nick")?.value).toBe("יובל");
    root.querySelector<HTMLButtonElement>("#btn-solo-quick-play")!.click();
    expect(root.querySelector<HTMLInputElement>("#inp-host-nick")?.value).toBe("יובל");
    disposeLegacy();

    // 5. Active SavedPlayerSession overrides unified profile on Home, while Join persists nickname
    localStorage.clear();
    savePlayerProfile({ nickname: "רוני" });
    savePlayerSession({
      roomCode: "ABCDE",
      playerId: "p_active_1",
      nickname: "שחקן-פעיל",
      savedAt: Date.now(),
    });
    const disposeWithSession = mountNamesisApp(root);
    expect(root.querySelector<HTMLInputElement>("#inp-nick")?.value).toBe("שחקן-פעיל");
    disposeWithSession();

    // 6. Submitting Join form persists nickname into unified profile for subsequent Solo sessions
    localStorage.clear();
    const disposeJoin = mountNamesisApp(root);
    const joinRoomInput = root.querySelector<HTMLInputElement>("#inp-room")!;
    const joinNick = root.querySelector<HTMLInputElement>("#inp-nick")!;
    joinRoomInput.value = "ROOM1";
    joinNick.value = "מיכל";
    root
      .querySelector<HTMLButtonElement>("#btn-join-room")!
      .closest("form")!
      .dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));
    expect(loadPlayerProfile().nickname).toBe("מיכל");
    disposeJoin();
  });

  it("emits 0 /api/room requests and 0 hostTransport/PeerJS connections over a 5-minute solo session", async () => {
    vi.useFakeTimers();
    const hostTransportMock = vi.mocked(createHostTransport);
    hostTransportMock.mockClear();
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    const dispose = mountNamesisApp(root);
    root.querySelector<HTMLButtonElement>("#btn-solo-quick-play")!.click();

    // Advance through a full 5-minute solo session (300,000 ms)
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000);

    expect(hostTransportMock).not.toHaveBeenCalled();
    const roomApiCalls = fetchSpy.mock.calls.filter(([input]) =>
      String(input).includes("/api/room"),
    );
    expect(roomApiCalls).toHaveLength(0);

    dispose();
  });

  it("preserves multiplayer host lobby QR, peer badge, sticky Start bar, and hostPlays toggle without ghosts", () => {
    savePlayerProfile({ nickname: "סולו" });
    const hostTransportMock = vi.mocked(createHostTransport);
    hostTransportMock.mockClear();

    const dispose = mountNamesisApp(root);
    root.querySelector<HTMLButtonElement>("#btn-create-room")!.click();

    expect(hostTransportMock).toHaveBeenCalledTimes(1);
    expect(root.querySelector("#peer-status-badge")?.textContent).toContain("חיבור חי");
    expect(root.querySelector("#lobby-room-code")).not.toBeNull();
    expect(root.querySelector("#btn-copy-invite")).not.toBeNull();
    expect(root.querySelector("#btn-share-invite")).not.toBeNull();
    expect(root.querySelector("#lobby-start-bar #btn-start-game")).not.toBeNull();

    // Add 3 bots, toggle hostPlays ON then OFF -> no ghost host player
    root.querySelector<HTMLButtonElement>("#btn-add-3-bots")!.click();
    expect(root.querySelectorAll("#player-list > li").length).toBe(3);

    const hostSwitch = root.querySelector<HTMLButtonElement>("#btn-toggle-host-plays");
    expect(hostSwitch?.getAttribute("aria-checked")).toBe("false");
    hostSwitch!.click();
    expect(hostSwitch?.getAttribute("aria-checked")).toBe("true");
    expect(root.querySelectorAll("#player-list > li").length).toBe(4);

    hostSwitch!.click();
    expect(hostSwitch?.getAttribute("aria-checked")).toBe("false");
    expect(root.querySelectorAll("#player-list > li").length).toBe(3);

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

    // Dismiss button aria-label starts with its visible Hebrew label (WCAG 2.5.3 Label in Name)
    const dismissResumeBtn = root.querySelector<HTMLButtonElement>("#btn-dismiss-resume");
    expect(dismissResumeBtn).not.toBeNull();
    expect(dismissResumeBtn?.textContent?.trim()).toBe("התעלם");
    expect(dismissResumeBtn?.getAttribute("aria-label")).toBe("התעלם מחזרה למשחק");
    expect(
      dismissResumeBtn
        ?.getAttribute("aria-label")
        ?.startsWith(dismissResumeBtn.textContent?.trim() ?? ""),
    ).toBe(true);

    // Dismissing removes banner and clears saved session
    dismissResumeBtn!.click();
    expect(root.querySelector("#resume-session-banner")).toBeNull();
    expect(loadPlayerSession()).toBeNull();
    dispose();

    // Intentional exit from a solo lobby does NOT wipe a saved guest player session,
    // while intentional exit as a joined guest player clears the saved session and ?room= URL param
    savePlayerSession({
      roomCode: "EXIT1",
      playerId: "p_saved_2",
      nickname: "דני",
      reconnectToken: "b".repeat(64),
      savedAt: Date.now(),
    });
    window.history.replaceState({}, "", "/");

    const disposeSoloCheck = mountNamesisApp(root);
    root.querySelector<HTMLButtonElement>("#btn-solo-quick-play")!.click();
    root.querySelector<HTMLButtonElement>("#btn-exit-room")!.click();
    expect(root.querySelector("#modal-exit-confirm")).toBeNull();
    expect(loadPlayerSession()?.roomCode).toBe("EXIT1");
    disposeSoloCheck();

    vi.mocked(createClientTransport).mockImplementationOnce((callbacks) => ({
      get status() {
        return "ready" as const;
      },
      get isLocalTab() {
        return false;
      },
      get reconnectState() {
        return { state: "idle" as const, attempt: 0, maxAttempts: 3, reason: null };
      },
      connect: vi.fn((code: string, playerId: string, nickname: string) => {
        const joinedRoom = createRoomState(code);
        joinedRoom.players[playerId] = makePlayer({ id: playerId, nickname });
        callbacks.onJoinAck({
          type: "JOIN_ACK",
          accepted: true,
          playerId,
          assignedNickname: nickname,
          room: joinedRoom,
        });
      }),
      reconnect: vi.fn(() => true),
      submitGuess: vi.fn(async () => true),
      leave: vi.fn(),
      dispose: vi.fn(),
    }));
    window.history.replaceState({}, "", "/?room=EXIT1");

    const dispose2 = mountNamesisApp(root);
    root.querySelector<HTMLButtonElement>("#btn-exit-room")!.click();
    root.querySelector<HTMLButtonElement>("#btn-confirm-exit")!.click();
    expect(root.querySelector("#modal-exit-confirm")).toBeNull();

    expect(loadPlayerSession()).toBeNull();
    expect(window.location.search).toBe("");
    expect(root.querySelector("#resume-session-banner")).toBeNull();

    clearPlayerSession();
    dispose2();
  });

  it("auto-rejoins on startup when ?room=CODE matches saved player session and guards beforeunload during active rounds", () => {
    const clientMock = vi.mocked(createClientTransport);
    clientMock.mockClear();

    const savedToken = "a".repeat(64);
    savePlayerSession({
      roomCode: "AUTO7",
      playerId: "p_auto_7",
      nickname: "איתי",
      reconnectToken: savedToken,
      savedAt: Date.now(),
    });
    window.history.replaceState({}, "", "/?room=AUTO7");

    const dispose = mountNamesisApp(root);

    expect(clientMock).toHaveBeenCalledTimes(1);
    const transportInstance = clientMock.mock.results[0]?.value as {
      connect: ReturnType<typeof vi.fn>;
    };
    expect(transportInstance.connect).toHaveBeenCalledWith(
      "AUTO7",
      "p_auto_7",
      "איתי",
      true,
      savedToken,
    );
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

  it("keeps Round Results rarity badges single-line (whitespace-nowrap shrink-0) while allowing sibling population counts to wrap (min-w-0)", () => {
    const room = createRoomState("WRAP1", { hostPlays: false });
    room.players["p1"] = makePlayer({ id: "p1", nickname: "Player 1", score: 100 });
    room.players["p2"] = makePlayer({ id: "p2", nickname: "Player 2", score: 70 });
    room.players["p3"] = makePlayer({ id: "p3", nickname: "Player 3", score: 50 });
    room.players["p4"] = makePlayer({ id: "p4", nickname: "Player 4", score: 0 });
    room.roundResults[1] = [
      {
        playerId: "p1",
        nickname: "Player 1",
        submittedName: "אחיתופל",
        canonicalName: "אחיתופל",
        count: 12,
        status: "valid",
        rank: 1,
        basePoints: 100,
        rarityBonus: 20,
        points: 120,
        rarityTier: "legendary",
        rarityPct: 95,
        source: "local_db",
      },
      {
        playerId: "p2",
        nickname: "Player 2",
        submittedName: "דוד",
        canonicalName: "דוד",
        count: 1234567,
        status: "valid",
        rank: 2,
        basePoints: 70,
        rarityBonus: 0,
        points: 70,
        rarityTier: "very_rare",
        rarityPct: 80,
        source: "local_db",
      },
      {
        playerId: "p3",
        nickname: "Player 3",
        submittedName: "נועה",
        canonicalName: "נועה",
        count: 50000,
        status: "valid",
        rank: 3,
        basePoints: 50,
        rarityBonus: 0,
        points: 50,
        rarityTier: null,
        rarityPct: 10,
        source: "local_db",
      },
      {
        playerId: "p4",
        nickname: "Player 4",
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
    ];

    const resultsView = createResultsScreen(room, "host", null, new Map(), {
      onNextRound: vi.fn(),
      onPlayCue: vi.fn(),
    });
    root.replaceChildren(resultsView.element);

    for (const [playerId, tier] of [
      ["p1", "legendary"],
      ["p2", "very_rare"],
    ] as const) {
      const card = root.querySelector<HTMLElement>(`[data-result-player-id="${playerId}"]`)!;
      const tierBadge = card.querySelector<HTMLElement>(`[data-rarity-tier="${tier}"]`);
      expect(tierBadge).not.toBeNull();
      expect(tierBadge?.classList.contains("whitespace-nowrap")).toBe(true);
      expect(tierBadge?.classList.contains("shrink-0")).toBe(true);

      const countSpan =
        tierBadge?.parentElement?.querySelector<HTMLSpanElement>("span:first-child");
      expect(countSpan).not.toBeNull();
      expect(countSpan).not.toBe(tierBadge);
      expect(countSpan?.classList.contains("min-w-0")).toBe(true);
    }

    // Cards with count > 0 and rarityTier === null omit the badge while keeping min-w-0 on the count span
    const p3Card = root.querySelector<HTMLElement>('[data-result-player-id="p3"]')!;
    const p3RarityRow = p3Card.querySelector<HTMLElement>('[data-cbs-rarity-row="true"]');
    expect(p3RarityRow).not.toBeNull();
    expect(p3RarityRow?.querySelector("[data-rarity-tier]")).toBeNull();
    expect(p3RarityRow?.querySelector("span")?.classList.contains("min-w-0")).toBe(true);

    // Cards with count === 0 still omit the rarity row entirely
    const p4Card = root.querySelector<HTMLElement>('[data-result-player-id="p4"]')!;
    expect(p4Card.querySelector('[data-cbs-rarity-row="true"]')).toBeNull();

    resultsView.dispose();
  });

  it("applies high-contrast emerald fill and border on #btn-share-summary-whatsapp, keeps #btn-share-summary accessible, and preserves .btn-primary-glow on #btn-play-again", () => {
    const room = createRoomState("CNTR1", { hostPlays: false });
    room.players["p1"] = makePlayer({ id: "p1", nickname: "יעל", score: 100 });
    const podium = createPodiumScreen(room, "host", null, "https://namesis.app/?room=CNTR1", {
      onPlayAgain: vi.fn(),
      onReturnHome: vi.fn(),
      onNotify: vi.fn(),
      onPlayCue: vi.fn(),
    });
    root.replaceChildren(podium.element);

    const whatsappBtn = root.querySelector<HTMLButtonElement>("#btn-share-summary-whatsapp");
    expect(whatsappBtn).not.toBeNull();
    expect(whatsappBtn?.className).toContain("bg-emerald-700");
    expect(whatsappBtn?.className).toContain("hover:bg-emerald-800");
    expect(whatsappBtn?.className).toContain("border-emerald-300/40");
    expect(whatsappBtn?.className).toContain("text-white");
    expect(whatsappBtn?.className).not.toContain("bg-emerald-600");
    expect(whatsappBtn?.className).not.toContain("hover:bg-emerald-500");

    const shareBtn = root.querySelector<HTMLButtonElement>("#btn-share-summary");
    expect(shareBtn).not.toBeNull();
    expect(shareBtn?.className).toContain("min-h-[48px]");

    const playAgainBtn = root.querySelector<HTMLButtonElement>("#btn-play-again");
    expect(playAgainBtn).not.toBeNull();
    expect(playAgainBtn?.className).toContain("btn-primary-glow");
    expect(playAgainBtn?.className).toContain("text-white");
  });

  it("shows waiting banner and demoted secondary exit button for guests on Podium without #btn-play-again", () => {
    const room = createRoomState("PODG1", { hostPlays: true });
    room.phase = "podium";
    room.players["p_host"] = makePlayer({
      id: "p_host",
      nickname: "מארח",
      isHost: true,
      score: 240,
    });
    room.players["p_guest"] = makePlayer({ id: "p_guest", nickname: "נועה", score: 185 });

    const onPlayAgain = vi.fn();
    const onReturnHome = vi.fn();
    const podium = createPodiumScreen(
      room,
      "player",
      "p_guest",
      "https://namesis.app/?room=PODG1",
      {
        onPlayAgain,
        onReturnHome,
        onNotify: vi.fn(),
        onPlayCue: vi.fn(),
      },
    );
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
    room.players["p_host"] = makePlayer({
      id: "p_host",
      nickname: "מארח",
      isHost: true,
      score: 240,
    });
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
        { label: "שנות ה-50", shortLabel: "50׳", startYear: 1949, endYear: 1959, count: 120 },
        { label: "שנות ה-60", shortLabel: "60׳", startYear: 1960, endYear: 1969, count: 380 },
        { label: "שנות ה-70", shortLabel: "70׳", startYear: 1970, endYear: 1979, count: 950 },
        { label: "שנות ה-80", shortLabel: "80׳", startYear: 1980, endYear: 1989, count: 2400 },
        { label: "שנות ה-90", shortLabel: "90׳", startYear: 1990, endYear: 1999, count: 6500 },
        { label: "שנות ה-2000", shortLabel: "2000׳", startYear: 2000, endYear: 2009, count: 12500 },
        { label: "שנות ה-2010", shortLabel: "2010׳", startYear: 2010, endYear: 2019, count: 14200 },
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

    // Non-zero sectors only (druze === 0 omitted) with accessible role="img" summary
    expect(root.querySelector('[data-sector-chip="jewish"]')).not.toBeNull();
    expect(root.querySelector('[data-sector-chip="muslim"]')).not.toBeNull();
    expect(root.querySelector('[data-sector-chip="christian"]')).not.toBeNull();
    expect(root.querySelector('[data-sector-chip="druze"]')).toBeNull();
    expect(root.textContent).toContain("יהודים");
    expect(root.textContent).toContain("מוסלמים");
    expect(root.textContent).toContain("נוצרים ערבים");
    expect(root.textContent).not.toContain("דרוזים");

    const sectorBar = root.querySelector('[data-sector-segment="jewish"]')?.parentElement;
    expect(sectorBar?.getAttribute("role")).toBe("img");
    expect(sectorBar?.getAttribute("aria-label")).toBe(
      "פיצול לפי אוכלוסייה: יהודים 96%, מוסלמים 3%, נוצרים ערבים <1%",
    );

    // Chronological LTR SVG chart with 8 decade points, peak label, and sr-only RTL summary
    const svg = root.querySelector("svg.insights-chart-svg");
    expect(svg).not.toBeNull();
    expect(svg?.closest('[dir="ltr"]')).not.toBeNull();
    expect(svg?.querySelectorAll("[data-decade-point]").length).toBe(8);
    expect(svg?.querySelector("[data-peak-decade-label]")?.textContent).toBe("14,200 בעשור");
    expect(svg?.textContent).toContain("50׳");
    expect(svg?.textContent).not.toContain("50s");
    expect(svg?.textContent).toContain("2020+");

    const summaryId = svg?.getAttribute("aria-describedby");
    expect(summaryId).toBeTruthy();
    const srSummary = summaryId ? root.querySelector(`#${summaryId}`) : null;
    expect(srSummary).not.toBeNull();
    expect(srSummary?.tagName).toBe("UL");
    expect(srSummary?.classList.contains("sr-only")).toBe(true);
    expect(srSummary?.getAttribute("dir")).toBe("rtl");
    const srItems = Array.from(srSummary?.querySelectorAll("li") ?? []).map((li) => li.textContent);
    expect(srItems).toEqual([
      "שנות ה-50: 120",
      "שנות ה-60: 380",
      "שנות ה-70: 950",
      "שנות ה-80: 2,400",
      "שנות ה-90: 6,500",
      "שנות ה-2000: 12,500",
      "שנות ה-2010: 14,200",
      "2020–2024: 5,450",
    ]);
  });

  it("silently omits the trend chart section (and renders NO fallback text) when all decade counts are 0, while keeping gender & sector splits", async () => {
    const rareSample: NameInsights = {
      name: "אחיתופל",
      total: 9,
      gender: { male: 9, female: 0 },
      sectors: { jewish: 9, muslim: 0, christian: 0, druze: 0 },
      decades: [
        { label: "שנות ה-50", shortLabel: "50׳", startYear: 1949, endYear: 1959, count: 0 },
        { label: "שנות ה-60", shortLabel: "60׳", startYear: 1960, endYear: 1969, count: 0 },
        { label: "שנות ה-70", shortLabel: "70׳", startYear: 1970, endYear: 1979, count: 0 },
        { label: "שנות ה-80", shortLabel: "80׳", startYear: 1980, endYear: 1989, count: 0 },
        { label: "שנות ה-90", shortLabel: "90׳", startYear: 1990, endYear: 1999, count: 0 },
        { label: "שנות ה-2000", shortLabel: "2000׳", startYear: 2000, endYear: 2009, count: 0 },
        { label: "שנות ה-2010", shortLabel: "2010׳", startYear: 2010, endYear: 2019, count: 0 },
        { label: "2020–2024", shortLabel: "2020+", startYear: 2020, endYear: 2024, count: 0 },
      ],
      peakYear: null,
      peakYearCount: 0,
    };

    const body = buildNameInsightsBody(rareSample);
    root.appendChild(body);

    // No trend chart, no sr-only decade summary, no trend heading, and NO privacy-suppression fallback text
    expect(root.querySelector("svg.insights-chart-svg")).toBeNull();
    expect(root.querySelector("[data-insights-trend-summary]")).toBeNull();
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
    const rareSectorBar = root.querySelector('[data-sector-segment="jewish"]')?.parentElement;
    expect(rareSectorBar?.getAttribute("role")).toBe("img");
    expect(rareSectorBar?.getAttribute("aria-label")).toBe("פיצול לפי אוכלוסייה: יהודים 100%");

    // Card stays hidden when insights is null or total <= 0
    const zeroHandle = createNameInsightsCard({
      candidates: [{ name: "לאקיים", playerNames: ["יעל"], isWinner: true }],
      loader: async () => ({ ...rareSample, total: 0 }),
    });
    root.appendChild(zeroHandle.element);
    await Promise.resolve();
    await Promise.resolve();
    expect(zeroHandle.element.hidden).toBe(true);
    zeroHandle.dispose();
  });

  it("renders decorative confetti on a shared aria-hidden canvas and never leaves an unhidden canvas on error", async () => {
    const confettiMod = await import("canvas-confetti");
    const createMock = vi.mocked(confettiMod.default.create);

    // Clear any existing confetti canvases from earlier tests
    for (const canvas of Array.from(document.body.querySelectorAll("canvas"))) {
      canvas.remove();
    }
    createMock.mockClear();

    triggerConfetti("gem");
    triggerConfetti("gem");
    await Promise.resolve();
    await Promise.resolve();

    const canvases = Array.from(document.body.querySelectorAll("canvas"));
    expect(canvases.length).toBe(1);
    expect(createMock).toHaveBeenCalledTimes(1);
    expect(createMock).toHaveBeenCalledWith(canvases[0], { resize: true, useWorker: false });
    expect(canvases[0]?.getAttribute("aria-hidden")).toBe("true");
    expect(canvases[0]?.getAttribute("tabindex")).toBe("-1");
    expect(canvases[0]?.className).toContain("pointer-events-none");
    expect(canvases[0]?.className).toContain("fixed");

    // If confetti.create throws (e.g. canvas context failure), no unhidden canvas is left behind
    canvases[0]?.remove();
    createMock.mockImplementationOnce(() => {
      throw new Error("canvas 2d context unavailable");
    });

    expect(() => triggerConfetti("gem")).not.toThrow();
    await Promise.resolve();
    await Promise.resolve();
    expect(document.body.querySelectorAll("canvas").length).toBe(0);
  });

  it("supports tied winners pill switching with >=44px touch targets and XSS-safe name display", async () => {
    const xssName = "<img src=x onerror=alert(1)>";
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

    const handle = createNameInsightsCard({
      candidates: [
        { name: xssName, playerNames: ["יעל"], isWinner: true },
        { name: "עתליה", playerNames: ["תומר"], isWinner: true },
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

  it("renders Hebrew error and retry button when loader rejects for a single winner, and recovers on retry", async () => {
    let attempts = 0;
    const loader = vi.fn(async () => {
      attempts += 1;
      if (attempts === 1) {
        throw new Error("Chunk load failed");
      }
      return MOCK_INSIGHTS_MAP["עתליה"]!;
    });

    const handle = createNameInsightsCard({
      candidates: [{ name: "עתליה", playerNames: ["יעל"], isWinner: true }],
      loader,
    });
    root.appendChild(handle.element);

    await Promise.resolve();
    await Promise.resolve();

    expect(handle.element.hidden).toBe(false);
    expect(handle.element.textContent).toContain("מאחורי השם המנצח: עתליה");

    const alertBox = handle.element.querySelector<HTMLElement>('[data-insights-error="true"]');
    expect(alertBox).not.toBeNull();
    expect(alertBox?.textContent).toContain("לא הצלחנו לטעון את נתוני הלמ״ס");
    expect(alertBox?.textContent).toContain("אפשר לנסות שוב בלי לעזוב את המשחק");

    const retryBtn = handle.element.querySelector<HTMLButtonElement>("[data-insights-retry-btn]");
    expect(retryBtn).not.toBeNull();
    expect(retryBtn?.textContent).toContain("נסה שוב");
    expect(retryBtn?.className).toContain("min-h-[44px]");
    expect(retryBtn?.getAttribute("aria-label")).toContain("נסה שוב");

    // Click retry -> recovers and renders demographic insights
    retryBtn!.click();
    await Promise.resolve();
    await Promise.resolve();

    expect(loader).toHaveBeenCalledTimes(2);
    expect(handle.element.querySelector('[data-insights-error="true"]')).toBeNull();
    expect(handle.element.querySelector('[data-insights-loaded="true"]')).not.toBeNull();
    expect(handle.element.textContent).toContain("885 אנשים בישראל");

    handle.dispose();
  });

  it("preserves keyboard focus across retry loading, repeated error, and successful reload", async () => {
    let settleAttempt!: (action: "resolve" | "reject") => void;
    let attempts = 0;
    const loader = vi.fn(() => {
      attempts += 1;
      if (attempts === 1) {
        return Promise.reject(new Error("Initial load failed"));
      }
      return new Promise<NameInsights | null>((resolve, reject) => {
        settleAttempt = (action) => {
          if (action === "reject") {
            reject(new Error("Retry failed"));
          } else {
            resolve(MOCK_INSIGHTS_MAP["עתליה"]!);
          }
        };
      });
    });

    const externalBtn = document.createElement("button");
    externalBtn.type = "button";
    externalBtn.textContent = "External";
    root.appendChild(externalBtn);
    externalBtn.focus();

    const handle = createNameInsightsCard({
      candidates: [{ name: "עתליה", playerNames: ["יעל"], isWinner: true }],
      loader,
    });
    root.appendChild(handle.element);

    await Promise.resolve();
    await Promise.resolve();

    // Initial load / error must not steal focus from outside the card
    expect(document.activeElement).toBe(externalBtn);

    const headingTitle = handle.element.querySelector<HTMLElement>("h2");
    expect(headingTitle).not.toBeNull();
    expect(headingTitle?.getAttribute("tabindex")).toBe("-1");

    const firstRetryBtn = handle.element.querySelector<HTMLButtonElement>(
      '[data-insights-retry-btn="true"]',
    );
    expect(firstRetryBtn).not.toBeNull();

    const focusSpy = vi.spyOn(HTMLElement.prototype, "focus");
    firstRetryBtn!.focus();
    focusSpy.mockClear();

    // 1. Activate retry -> focus moves to loading status container with preventScroll: true
    firstRetryBtn!.click();
    const loadingEl = handle.element.querySelector<HTMLElement>(
      '[data-insights-skeleton="true"][role="status"]',
    );
    expect(loadingEl).not.toBeNull();
    expect(loadingEl?.getAttribute("tabindex")).toBe("-1");
    expect(document.activeElement).toBe(loadingEl);
    expect(focusSpy).toHaveBeenCalledWith({ preventScroll: true });

    // 2. Repeated error -> focus moves to the newly rendered retry button
    focusSpy.mockClear();
    settleAttempt("reject");
    await Promise.resolve();
    await Promise.resolve();

    const secondRetryBtn = handle.element.querySelector<HTMLButtonElement>(
      '[data-insights-retry-btn="true"]',
    );
    expect(secondRetryBtn).not.toBeNull();
    expect(secondRetryBtn).not.toBe(firstRetryBtn);
    expect(document.activeElement).toBe(secondRetryBtn);
    expect(focusSpy).toHaveBeenCalledWith({ preventScroll: true });

    // 3. Second retry succeeds -> loading gets focus while pending, then headingTitle gets focus
    focusSpy.mockClear();
    secondRetryBtn!.click();
    const secondLoadingEl = handle.element.querySelector<HTMLElement>(
      '[data-insights-skeleton="true"][role="status"]',
    );
    expect(document.activeElement).toBe(secondLoadingEl);

    focusSpy.mockClear();
    settleAttempt("resolve");
    await Promise.resolve();
    await Promise.resolve();

    expect(handle.element.querySelector('[data-insights-loaded="true"]')).not.toBeNull();
    expect(document.activeElement).toBe(headingTitle);
    expect(focusSpy).toHaveBeenCalledWith({ preventScroll: true });

    focusSpy.mockRestore();
    handle.dispose();
  });

  it("restores focus to headingTitle on visible multi-candidate empty state and skips when single-candidate empty hides the card", async () => {
    let multiAttempts = 0;
    const multiLoader = vi.fn(async () => {
      multiAttempts += 1;
      if (multiAttempts === 1) throw new Error("Network error");
      return null;
    });

    const multiHandle = createNameInsightsCard({
      candidates: [
        { name: "עתליה", playerNames: ["יעל"], isWinner: true },
        { name: "יואל", playerNames: ["דנה"], isWinner: true },
      ],
      loader: multiLoader,
    });
    root.appendChild(multiHandle.element);

    await Promise.resolve();
    await Promise.resolve();

    const multiRetryBtn = multiHandle.element.querySelector<HTMLButtonElement>(
      '[data-insights-retry-btn="true"]',
    );
    expect(multiRetryBtn).not.toBeNull();
    multiRetryBtn!.focus();
    multiRetryBtn!.click();

    await Promise.resolve();
    await Promise.resolve();

    expect(multiHandle.element.hidden).toBe(false);
    expect(multiHandle.element.querySelector('[data-insights-empty="true"]')).not.toBeNull();
    expect(document.activeElement).toBe(multiHandle.element.querySelector("h2"));
    multiHandle.dispose();

    // Single-candidate empty hides the card -> must NOT focus hidden headingTitle
    let singleAttempts = 0;
    const singleLoader = vi.fn(async () => {
      singleAttempts += 1;
      if (singleAttempts === 1) throw new Error("Network error");
      return null;
    });

    const singleHandle = createNameInsightsCard({
      candidates: [{ name: "עתליה", playerNames: ["יעל"], isWinner: true }],
      loader: singleLoader,
    });
    root.appendChild(singleHandle.element);

    await Promise.resolve();
    await Promise.resolve();

    const singleHeading = singleHandle.element.querySelector<HTMLElement>("h2")!;
    const headingFocusSpy = vi.spyOn(singleHeading, "focus");
    const singleRetryBtn = singleHandle.element.querySelector<HTMLButtonElement>(
      '[data-insights-retry-btn="true"]',
    );
    singleRetryBtn!.focus();
    singleRetryBtn!.click();

    await Promise.resolve();
    await Promise.resolve();

    expect(singleHandle.element.hidden).toBe(true);
    expect(headingFocusSpy).not.toHaveBeenCalled();
    expect(document.activeElement).not.toBe(singleHeading);
    headingFocusSpy.mockRestore();
    singleHandle.dispose();
  });

  it("does not steal focus if user tabs away or switches pills during a pending retry", async () => {
    let resolvePending!: (val: NameInsights | null) => void;
    let attempts = 0;
    const loader = vi.fn((name: string) => {
      attempts += 1;
      if (attempts === 1) return Promise.reject(new Error("Initial error"));
      if (name === "עתליה") {
        return new Promise<NameInsights | null>((resolve) => {
          resolvePending = resolve;
        });
      }
      return Promise.resolve(MOCK_INSIGHTS_MAP["יואל"]!);
    });

    const outsideBtn = document.createElement("button");
    outsideBtn.type = "button";
    outsideBtn.textContent = "Outside control";
    root.appendChild(outsideBtn);

    const handle = createNameInsightsCard({
      candidates: [
        { name: "עתליה", playerNames: ["יעל"], isWinner: true },
        { name: "יואל", playerNames: ["דנה"], isWinner: true },
      ],
      loader,
    });
    root.appendChild(handle.element);

    await Promise.resolve();
    await Promise.resolve();

    // Case 1: user focuses retry, activates it, then tabs to outsideBtn before request settles
    const retryBtn = handle.element.querySelector<HTMLButtonElement>(
      '[data-insights-retry-btn="true"]',
    );
    retryBtn!.focus();
    retryBtn!.click();
    expect(document.activeElement).toBe(
      handle.element.querySelector('[data-insights-skeleton="true"][role="status"]'),
    );

    outsideBtn.focus();
    expect(document.activeElement).toBe(outsideBtn);

    resolvePending(MOCK_INSIGHTS_MAP["עתליה"]!);
    await Promise.resolve();
    await Promise.resolve();

    expect(handle.element.querySelector('[data-insights-loaded="true"]')).not.toBeNull();
    expect(document.activeElement).toBe(outsideBtn);

    // Case 2: switching pills from switcherRow keeps focus on the clicked pill
    const pills = handle.element.querySelectorAll<HTMLButtonElement>("[data-winner-switch-index]");
    pills[1]!.focus();
    pills[1]!.click();
    await Promise.resolve();
    await Promise.resolve();

    expect(document.activeElement).toBe(pills[1]);

    handle.dispose();
  });

  it("preserves focus across handleWindowOnline auto-reload when offline retry button is focused", async () => {
    let offline = true;
    let attempts = 0;
    const loader = vi.fn(async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("Offline");
      return MOCK_INSIGHTS_MAP["עתליה"]!;
    });

    const handle = createNameInsightsCard({
      candidates: [{ name: "עתליה", playerNames: ["יעל"], isWinner: true }],
      loader,
      isOffline: () => offline,
    });
    root.appendChild(handle.element);

    await Promise.resolve();
    await Promise.resolve();

    const retryBtn = handle.element.querySelector<HTMLButtonElement>(
      '[data-insights-retry-btn="true"]',
    );
    expect(retryBtn).not.toBeNull();
    retryBtn!.focus();
    expect(document.activeElement).toBe(retryBtn);

    offline = false;
    window.dispatchEvent(new Event("online"));

    expect(document.activeElement).toBe(
      handle.element.querySelector('[data-insights-skeleton="true"][role="status"]'),
    );

    await Promise.resolve();
    await Promise.resolve();

    expect(handle.element.querySelector('[data-insights-loaded="true"]')).not.toBeNull();
    expect(document.activeElement).toBe(handle.element.querySelector("h2"));

    handle.dispose();
  });

  it("keeps tied-winner pills interactive on error, guards against stale rejections, and shows neutral no-data note for null", async () => {
    let rejectFirst!: (err: Error) => void;
    let firstAttemptCount = 0;

    const loader = vi.fn((name: string) => {
      if (name === "עתליה") {
        firstAttemptCount += 1;
        if (firstAttemptCount === 1) {
          return new Promise<NameInsights | null>((_resolve, reject) => {
            rejectFirst = reject;
          });
        }
        return Promise.resolve(MOCK_INSIGHTS_MAP["עתליה"]!);
      }
      if (name === "שםחסר") {
        return Promise.resolve(null);
      }
      return Promise.reject(new Error("Network error"));
    });

    const handle = createNameInsightsCard({
      candidates: [
        { name: "עתליה", playerNames: ["יעל"], isWinner: true },
        { name: "שםחסר", playerNames: ["דנה"], isWinner: true },
        { name: "שגיאה", playerNames: ["תומר"], isWinner: true },
      ],
      loader,
    });
    root.appendChild(handle.element);

    const pills = handle.element.querySelectorAll<HTMLButtonElement>("[data-winner-switch-index]");
    expect(pills.length).toBe(3);

    // Switch to null-data tied winner while first request is still pending
    pills[1]!.click();
    await Promise.resolve();
    await Promise.resolve();

    // Now reject the stale first request; renderToken must ignore it
    rejectFirst(new Error("Stale chunk error"));
    await Promise.resolve();
    await Promise.resolve();

    expect(handle.element.hidden).toBe(false);
    expect(handle.element.querySelector('[role="alert"]')).toBeNull();
    expect(handle.element.querySelector("[data-insights-retry-btn]")).toBeNull();
    expect(handle.element.querySelector('[data-insights-no-data="true"]')).not.toBeNull();
    expect(handle.element.textContent).toContain("אין נתוני למ״ס זמינים עבור שםחסר");

    // Switch to failing tied winner -> shows error box while keeping pills interactive
    pills[2]!.click();
    await Promise.resolve();
    await Promise.resolve();

    expect(handle.element.hidden).toBe(false);
    expect(handle.element.querySelector('[data-insights-error="true"]')).not.toBeNull();
    expect(handle.element.querySelector("[data-insights-retry-btn]")).not.toBeNull();

    // Switch back to first winner -> loads cleanly on second attempt
    pills[0]!.click();
    await Promise.resolve();
    await Promise.resolve();

    expect(handle.element.querySelector('[data-insights-error="true"]')).toBeNull();
    expect(handle.element.textContent).toContain("885 אנשים בישראל");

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

  it("prefetches all unique rank-1 tied winner names on Results mount and makes zero insight requests when all players are disqualified", async () => {
    const { loadNameInsights: mockedLoad, preloadNameInsights: mockedPreload } = await import(
      "../data/nameInsights"
    );

    vi.mocked(mockedLoad).mockClear();
    vi.mocked(mockedPreload).mockClear();

    // Case 1: Tied rank-1 winners -> prefetches every unique rank-1 winner name
    const tiedRoom = createRoomState("INSG2", { hostPlays: false });
    tiedRoom.players["p1"] = makePlayer({ id: "p1", nickname: "יעל", score: 100 });
    tiedRoom.players["p2"] = makePlayer({ id: "p2", nickname: "דני", score: 100 });
    tiedRoom.roundResults[1] = [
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
      {
        playerId: "p2",
        nickname: "דני",
        submittedName: "דוד",
        canonicalName: "דוד",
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

    const tiedView = createResultsScreen(tiedRoom, "host", null, new Map(), {
      onNextRound: vi.fn(),
      onPlayCue: vi.fn(),
    });
    root.replaceChildren(tiedView.element);
    await Promise.resolve();

    expect(mockedPreload).toHaveBeenCalledTimes(2);
    expect(mockedPreload).toHaveBeenCalledWith("עתליה");
    expect(mockedPreload).toHaveBeenCalledWith("דוד");
    expect(mockedLoad).toHaveBeenCalledTimes(1);
    expect(mockedLoad).toHaveBeenCalledWith("עתליה");
    tiedView.dispose();

    // Case 2: All players disqualified -> zero preload or load calls, no trivia card
    vi.mocked(mockedLoad).mockClear();
    vi.mocked(mockedPreload).mockClear();

    const disqRoom = createRoomState("INSG3", { hostPlays: false });
    disqRoom.players["p1"] = makePlayer({ id: "p1", nickname: "יעל", score: 0 });
    disqRoom.players["p2"] = makePlayer({ id: "p2", nickname: "דני", score: 0 });
    disqRoom.roundResults[1] = [
      {
        playerId: "p1",
        nickname: "יעל",
        submittedName: "דוד",
        canonicalName: "דוד",
        count: 0,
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
        playerId: "p2",
        nickname: "דני",
        submittedName: "דוד",
        canonicalName: "דוד",
        count: 0,
        status: "duplicate",
        rank: null,
        basePoints: 0,
        rarityBonus: 0,
        points: 0,
        rarityTier: null,
        rarityPct: 0,
        source: "local_db",
      },
    ];

    const disqView = createResultsScreen(disqRoom, "host", null, new Map(), {
      onNextRound: vi.fn(),
      onPlayCue: vi.fn(),
    });
    root.replaceChildren(disqView.element);
    await Promise.resolve();

    expect(root.querySelector("#winner-insights-card")).toBeNull();
    expect(mockedPreload).not.toHaveBeenCalled();
    expect(mockedLoad).not.toHaveBeenCalled();
    disqView.dispose();
  });

  it("renders a reserved-height structured pulsing skeleton while loading and recovers cleanly on Retry after shard errors", async () => {
    let attempt = 0;
    let resolveSecond!: (value: NameInsights | null) => void;
    let rejectFirst!: (reason?: unknown) => void;

    const loader = vi.fn((_rawName: string) => {
      attempt += 1;
      if (attempt === 1) {
        return new Promise<NameInsights | null>((_resolve, reject) => {
          rejectFirst = reject;
        });
      }
      return new Promise<NameInsights | null>((resolve) => {
        resolveSecond = resolve;
      });
    });

    const handle = createNameInsightsCard({
      candidates: [{ name: "עתליה", playerNames: ["יעל"], isWinner: true }],
      loader,
    });
    root.appendChild(handle.element);

    // Pending state: structured skeleton with reserved >=420px body height, role="status", aria-busy, and reduced-motion safeguard
    const skeleton = root.querySelector<HTMLElement>("[data-insights-skeleton]");
    expect(skeleton).not.toBeNull();
    expect(skeleton?.className).toContain("min-h-[420px]");
    expect(skeleton?.getAttribute("role")).toBe("status");
    expect(skeleton?.getAttribute("aria-busy")).toBe("true");
    expect(skeleton?.hasAttribute("aria-label")).toBe(false);
    const srOnlySpans = skeleton?.querySelectorAll(".sr-only");
    expect(srOnlySpans?.length).toBe(1);
    expect(srOnlySpans?.[0]?.textContent).toBe("טוען נתוני למ״ס על השם המנצח...");
    const pulseEl = skeleton?.querySelector<HTMLElement>(".insights-skeleton");
    expect(pulseEl).not.toBeNull();
    expect(pulseEl?.className).toContain("animate-pulse");
    expect(pulseEl?.className).toContain("motion-reduce:animate-none");
    expect(skeleton?.querySelector(".h-\\[160px\\]")).not.toBeNull();

    // Reject first attempt -> card stays visible with inline Hebrew error & 44px Retry button
    rejectFirst(new Error("Network error"));
    await Promise.resolve();
    await Promise.resolve();

    expect(handle.element.hidden).toBe(false);
    const errorPanel = root.querySelector<HTMLElement>("[data-insights-error]");
    expect(errorPanel).not.toBeNull();
    expect(errorPanel?.className).toContain("min-h-[420px]");
    expect(errorPanel?.textContent).toContain("לא הצלחנו לטעון את נתוני הלמ״ס");

    const retryBtn = root.querySelector<HTMLButtonElement>("[data-insights-retry]");
    expect(retryBtn).not.toBeNull();
    expect(retryBtn?.className).toContain("min-h-[44px]");
    expect(retryBtn?.textContent).toContain("נסה שוב");

    // Click Retry -> re-invokes loader, shows skeleton, then renders insights on resolve
    retryBtn!.click();
    expect(loader).toHaveBeenCalledTimes(2);
    expect(root.querySelector("[data-insights-skeleton]")).not.toBeNull();

    resolveSecond(MOCK_INSIGHTS_MAP["עתליה"]!);
    await Promise.resolve();
    await Promise.resolve();

    expect(root.querySelector("[data-insights-error]")).toBeNull();
    expect(root.querySelector("[data-insights-loaded]")).not.toBeNull();
    expect(root.textContent).toContain("885 אנשים בישראל");

    handle.dispose();
  });

  it("renders an XSS-safe inline Hebrew empty-state notice for tied winners missing CBS data", async () => {
    const xssMissingName = "<img src=x onerror=alert(1)>";
    const handle = createNameInsightsCard({
      candidates: [
        { name: "עתליה", playerNames: ["יעל"], isWinner: true },
        { name: xssMissingName, playerNames: ["דני"], isWinner: true },
      ],
      loader: async (n) => MOCK_INSIGHTS_MAP[n] ?? null,
    });
    root.appendChild(handle.element);

    await Promise.resolve();
    await Promise.resolve();

    const pills = root.querySelectorAll<HTMLButtonElement>("[data-winner-switch-index]");
    expect(pills.length).toBe(2);
    pills[1]!.click();

    await Promise.resolve();
    await Promise.resolve();

    expect(handle.element.hidden).toBe(false);
    const emptyPanel = root.querySelector<HTMLElement>("[data-insights-empty]");
    expect(emptyPanel).not.toBeNull();
    expect(emptyPanel?.className).toContain("min-h-[420px]");
    expect(emptyPanel?.textContent).toContain(`אין נתוני למ״ס זמינים עבור ${xssMissingName}`);
    expect(root.querySelector("img")).toBeNull();

    handle.dispose();
  });

  it("omits min-h-[420px] on bodySlot after loading a rare name without decade data while preserving 420px on loading state", async () => {
    let resolveRare!: (value: NameInsights | null) => void;
    const rareWithoutDecades: NameInsights = {
      name: "עוודאללה",
      total: 13,
      gender: { male: 13, female: 0 },
      sectors: { jewish: 0, muslim: 13, christian: 0, druze: 0 },
      decades: [
        { label: "שנות ה-50", shortLabel: "50׳", startYear: 1949, endYear: 1959, count: 0 },
        { label: "שנות ה-60", shortLabel: "60׳", startYear: 1960, endYear: 1969, count: 0 },
        { label: "שנות ה-70", shortLabel: "70׳", startYear: 1970, endYear: 1979, count: 0 },
        { label: "שנות ה-80", shortLabel: "80׳", startYear: 1980, endYear: 1989, count: 0 },
        { label: "שנות ה-90", shortLabel: "90׳", startYear: 1990, endYear: 1999, count: 0 },
        { label: "שנות ה-2000", shortLabel: "2000׳", startYear: 2000, endYear: 2009, count: 0 },
        { label: "שנות ה-2010", shortLabel: "2010׳", startYear: 2010, endYear: 2019, count: 0 },
        { label: "2020–2024", shortLabel: "2020+", startYear: 2020, endYear: 2024, count: 0 },
      ],
      peakYear: null,
      peakYearCount: 0,
    };

    const handle = createNameInsightsCard({
      candidates: [{ name: "עוודאללה", playerNames: ["דנה"], isWinner: true }],
      loader: () =>
        new Promise<NameInsights | null>((resolve) => {
          resolveRare = resolve;
        }),
    });
    root.appendChild(handle.element);

    // Loading state still reserves 420px height via the skeleton wrapper, not bodySlot
    const skeleton = handle.element.querySelector<HTMLElement>("[data-insights-skeleton]");
    expect(skeleton?.className).toContain("min-h-[420px]");
    const bodySlot = skeleton?.parentElement;
    expect(bodySlot).not.toBeNull();
    expect(bodySlot?.className).not.toContain("min-h-[420px]");

    resolveRare(rareWithoutDecades);
    await Promise.resolve();
    await Promise.resolve();

    const loadedBody = handle.element.querySelector<HTMLElement>('[data-insights-loaded="true"]');
    expect(loadedBody).not.toBeNull();
    expect(loadedBody?.parentElement?.className).not.toContain("min-h-[420px]");
    expect(loadedBody?.className).not.toContain("min-h-[420px]");
    expect(handle.element.querySelector("[data-insights-trend-section]")).toBeNull();
    expect(handle.element.textContent).toContain("בנים 100% (13)");
    expect(handle.element.textContent).toContain("בנות 0% (0)");
    expect(handle.element.textContent).toContain("מוסלמים 100% (13)");

    handle.dispose();
  });

  it('isolates sub-1% shares in <bdi dir="ltr"> and renders <1% instead of 0% for non-zero gender counts', () => {
    const skewedSample: NameInsights = {
      name: "דוד",
      total: 97354,
      gender: { male: 97334, female: 20 },
      sectors: { jewish: 97000, muslim: 200, christian: 100, druze: 54 },
      decades: [
        { label: "שנות ה-50", shortLabel: "50׳", startYear: 1949, endYear: 1959, count: 12000 },
        { label: "שנות ה-60", shortLabel: "60׳", startYear: 1960, endYear: 1969, count: 14000 },
      ],
      peakYear: 1962,
      peakYearCount: 1800,
    };

    const body = buildNameInsightsBody(skewedSample);
    root.appendChild(body);

    // Non-zero sub-1% gender count renders <1% instead of 0%
    expect(body.textContent).toContain("בנים 100% (97,334)");
    expect(body.textContent).toContain("בנות <1% (20)");
    expect(body.textContent).not.toContain("בנות 0% (20)");

    // Gender bar aria-label uses formatted share strings directly without duplicate percent words
    const genderBar = body.querySelector('[data-gender-segment="male"]')?.parentElement;
    expect(genderBar?.getAttribute("role")).toBe("img");
    expect(genderBar?.getAttribute("aria-label")).toBe("פיצול מגדרי: בנים 100%, בנות <1%");

    // Both gender rows and sector chips wrap percentages in <bdi dir="ltr">
    const genderBdis = Array.from(
      genderBar?.nextElementSibling?.querySelectorAll<HTMLElement>("bdi") ?? [],
    );
    expect(genderBdis.map((el) => ({ dir: el.getAttribute("dir"), text: el.textContent }))).toEqual(
      [
        { dir: "ltr", text: "100%" },
        { dir: "ltr", text: "<1%" },
      ],
    );

    const muslimBdi = body.querySelector<HTMLElement>('[data-sector-chip="muslim"] bdi');
    const christianBdi = body.querySelector<HTMLElement>('[data-sector-chip="christian"] bdi');
    const druzeBdi = body.querySelector<HTMLElement>('[data-sector-chip="druze"] bdi');
    expect(muslimBdi?.getAttribute("dir")).toBe("ltr");
    expect(muslimBdi?.textContent).toBe("<1%");
    expect(christianBdi?.getAttribute("dir")).toBe("ltr");
    expect(christianBdi?.textContent).toBe("<1%");
    expect(druzeBdi?.getAttribute("dir")).toBe("ltr");
    expect(druzeBdi?.textContent).toBe("<1%");
  });

  it("clamps the בעשור peak decade label inside the 0..360 SVG viewBox across all 8 decade positions", () => {
    const baseDecades = MOCK_INSIGHTS_MAP["עתליה"]!.decades;

    for (let peakIdx = 0; peakIdx < baseDecades.length; peakIdx += 1) {
      const decades = baseDecades.map((d, idx) => ({
        ...d,
        count: idx === peakIdx ? 2458 : 100,
      }));

      const body = buildNameInsightsBody({
        ...MOCK_INSIGHTS_MAP["עתליה"]!,
        decades,
      });
      const peakLabel = body.querySelector<SVGTextElement>("[data-peak-decade-label]");
      expect(peakLabel).not.toBeNull();
      expect(peakLabel?.textContent).toBe("2,458 בעשור");

      const x = Number(peakLabel?.getAttribute("x"));
      expect(x).toBeGreaterThanOrEqual(54);
      expect(x).toBeLessThanOrEqual(306);
    }
  });

  it("renders USA SSA insights in Results and Podium with gender split, peak year, 1880–2025 chart, SSA attribution, and zero sector or CBS/למ״ס copy", async () => {
    const usDecades: NameInsights["decades"] = [
      { label: "1880s", shortLabel: "1880s", startYear: 1880, endYear: 1889, count: 91668 },
      { label: "1890s", shortLabel: "1890s", startYear: 1890, endYear: 1899, count: 131136 },
      { label: "1900s", shortLabel: "1900s", startYear: 1900, endYear: 1909, count: 161500 },
      { label: "1910s", shortLabel: "1910s", startYear: 1910, endYear: 1919, count: 478641 },
      { label: "1920s", shortLabel: "1920s", startYear: 1920, endYear: 1929, count: 701742 },
      { label: "1930s", shortLabel: "1930s", startYear: 1930, endYear: 1939, count: 572959 },
      { label: "1940s", shortLabel: "1940s", startYear: 1940, endYear: 1949, count: 640044 },
      { label: "1950s", shortLabel: "1950s", startYear: 1950, endYear: 1959, count: 625525 },
      { label: "1960s", shortLabel: "1960s", startYear: 1960, endYear: 1969, count: 356013 },
      { label: "1970s", shortLabel: "1970s", startYear: 1970, endYear: 1979, count: 127700 },
      { label: "1980s", shortLabel: "1980s", startYear: 1980, endYear: 1989, count: 94156 },
      { label: "1990s", shortLabel: "1990s", startYear: 1990, endYear: 1999, count: 72169 },
      { label: "2000s", shortLabel: "2000s", startYear: 2000, endYear: 2009, count: 48673 },
      { label: "2010s", shortLabel: "2010s", startYear: 2010, endYear: 2019, count: 25667 },
      { label: "2020s", shortLabel: "2020s", startYear: 2020, endYear: 2025, count: 12961 },
    ];
    const maryInsights: NameInsights = {
      name: "Mary",
      country: "US",
      total: 4140554,
      gender: { male: 15165, female: 4125389 },
      decades: usDecades,
      peakYear: 1921,
      peakYearCount: 73985,
    };

    const { loadNameInsights: mockedLoad, preloadNameInsights: mockedPreload } = await import(
      "@/data/nameInsights"
    );
    vi.mocked(mockedLoad).mockClear();
    vi.mocked(mockedPreload).mockClear();
    vi.mocked(mockedLoad).mockImplementation(async (name, country) => {
      if (name === "Mary" && country === "US") return maryInsights;
      return MOCK_INSIGHTS_MAP[name] ?? null;
    });

    // Results screen for a US room
    const usRoom = createRoomState("USINS", { hostPlays: false, country: "US" });
    usRoom.players["p1"] = makePlayer({ id: "p1", nickname: "Alice", score: 100 });
    usRoom.roundResults[1] = [
      {
        playerId: "p1",
        nickname: "Alice",
        submittedName: "Mary",
        canonicalName: "Mary",
        count: 4140554,
        status: "valid",
        rank: 1,
        basePoints: 100,
        rarityBonus: 0,
        points: 100,
        rarityTier: null,
        rarityPct: 99,
        source: "local_db",
      },
    ];

    const resultsView = createResultsScreen(usRoom, "host", null, new Map(), {
      onNextRound: vi.fn(),
      onPlayCue: vi.fn(),
    });
    root.replaceChildren(resultsView.element);
    await Promise.resolve();
    await Promise.resolve();

    expect(mockedPreload).toHaveBeenCalledWith("Mary", "US");
    expect(mockedLoad).toHaveBeenCalledWith("Mary", "US");

    const resultsCard = root.querySelector<HTMLElement>("#winner-insights-card");
    expect(resultsCard).not.toBeNull();
    expect(resultsCard?.querySelector("[data-insights-sector-section]")).toBeNull();
    expect(resultsCard?.querySelector("[data-sector-chip]")).toBeNull();
    expect(resultsCard?.querySelector("[data-insights-trend-section]")).not.toBeNull();
    expect(resultsCard?.textContent).toContain("4,140,554");
    expect(resultsCard?.textContent).toContain("1921");
    expect(resultsCard?.textContent).toContain("1880");
    expect(resultsCard?.textContent).toContain("2025");
    expect(resultsCard?.textContent).toContain("נתוני הביטוח הלאומי האמריקאי (SSA)");
    expect(resultsCard?.textContent).toContain("מקור: SSA (1880–2025)");
    expect(resultsCard?.textContent).not.toContain("למ״ס");
    expect(resultsCard?.textContent).not.toContain("CBS");
    resultsView.dispose();

    // Podium screen for a US room
    vi.mocked(mockedLoad).mockClear();
    vi.mocked(mockedPreload).mockClear();
    usRoom.phase = "podium";
    usRoom.rarestOverall = {
      playerId: "p1",
      name: "Mary",
      count: 4140554,
      nickname: "Alice",
      round: 1,
    };
    const podiumView = createPodiumScreen(usRoom, "host", null, "https://namesis.app/?room=USINS", {
      onPlayAgain: vi.fn(),
      onReturnHome: vi.fn(),
      onNotify: vi.fn(),
      onPlayCue: vi.fn(),
    });
    root.replaceChildren(podiumView.element);
    await Promise.resolve();
    await Promise.resolve();

    const inspectBtn = root.querySelector<HTMLButtonElement>('[data-podium-inspect-name="Mary"]');
    expect(inspectBtn).not.toBeNull();
    expect(inspectBtn?.textContent).toContain("נתוני SSA");
    expect(inspectBtn?.textContent).not.toContain("למ״ס");
    inspectBtn?.click();
    await Promise.resolve();
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));

    expect(mockedLoad).toHaveBeenCalledWith("Mary", "US");
    const podiumCard = root.querySelector<HTMLElement>("#podium-insights-card");
    expect(podiumCard).not.toBeNull();
    expect(podiumCard?.querySelector("[data-insights-sector-section]")).toBeNull();
    expect(podiumCard?.querySelector("[data-sector-chip]")).toBeNull();
    expect(podiumCard?.textContent).toContain("נתוני הביטוח הלאומי האמריקאי (SSA)");
    expect(podiumCard?.textContent).not.toContain("למ״ס");
    expect(podiumCard?.textContent).not.toContain("CBS");
    podiumView.dispose?.();
  });

  it("renders ET (US Eastern) timezone label in openDailySummaryModal for USA country", () => {
    const modal = openDailySummaryModal(root, {
      country: "US",
      result: {
        dateKey: "2026-04-01",
        puzzleNumber: 42,
        score: 240,
        rank: 1,
        rounds: ["legendary", "very_rare", "rare", "miss", "legendary"],
        completedAt: Date.UTC(2026, 3, 1, 15, 0, 0),
      },
      currentStreak: 3,
      bestStreak: 5,
      shareUrl: "https://namesis.app/",
      onNotify: vi.fn(),
    });

    expect(root.textContent).toContain("ET (US Eastern)");
    expect(root.textContent).not.toContain("שעון ישראל");
    modal.close();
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

  it("skips DOM list rebuilds (replaceChildren) on equal-version SYNC_ROOM packets in lobby and input phases", () => {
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

    const cleanup = mountNamesisApp(root);

    const codeInput = root.querySelector<HTMLInputElement>("#inp-room")!;
    const nickInput = root.querySelector<HTMLInputElement>("#inp-nick")!;
    const joinForm = codeInput.closest("form")!;
    codeInput.value = "NODOM";
    nickInput.value = "יעל";
    joinForm.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));

    expect(capturedCallbacks).not.toBeNull();

    const baseUpdatedAt = 1_700_000_000_000;
    const makeSyncedRoom = (overrides: Partial<RoomState>): RoomState => {
      const r = createRoomState("NODOM", { hostPlays: false });
      r.players["p_yael"] = makePlayer({ id: "p_yael", nickname: "יעל" });
      r.players["p_other"] = makePlayer({ id: "p_other", nickname: "תומר" });
      r.updatedAt = baseUpdatedAt;
      return { ...r, ...overrides };
    };

    // 1. Mount lobby at version 1
    const lobbyV1 = makeSyncedRoom({ phase: "lobby", version: 1 });
    capturedCallbacks!.onJoinAck({
      type: "JOIN_ACK",
      accepted: true,
      playerId: "p_yael",
      assignedNickname: "יעל",
      room: lobbyV1,
    });

    const playerList = root.querySelector("#player-list")!;
    expect(playerList).not.toBeNull();
    const lobbyReplaceSpy = vi.spyOn(playerList, "replaceChildren");

    // Equal-version SYNC_ROOM packets must NOT rebuild lobby player list
    for (let i = 0; i < 5; i += 1) {
      capturedCallbacks!.onRoomSync({ ...lobbyV1 }, baseUpdatedAt + i * 750);
    }
    expect(lobbyReplaceSpy).toHaveBeenCalledTimes(0);

    // Version bump MUST still update lobby player list
    const lobbyV2 = makeSyncedRoom({ phase: "lobby", version: 2, updatedAt: baseUpdatedAt + 1000 });
    lobbyV2.players["p_third"] = makePlayer({ id: "p_third", nickname: "נועה" });
    capturedCallbacks!.onRoomSync(lobbyV2, baseUpdatedAt + 1000);
    expect(lobbyReplaceSpy).toHaveBeenCalledTimes(1);

    // 2. Transition to input phase at version 3
    const inputV3 = makeSyncedRoom({
      phase: "input",
      round: 1,
      roundToken: 1,
      version: 3,
      updatedAt: baseUpdatedAt + 2000,
      roundRemainingMs: 30_000,
      roundEndsAt: baseUpdatedAt + 32_000,
    });
    capturedCallbacks!.onRoomSync(inputV3, baseUpdatedAt + 2000);

    const chipsGrid = root.querySelector("#submission-status-chips")!;
    expect(chipsGrid).not.toBeNull();
    const chipsReplaceSpy = vi.spyOn(chipsGrid, "replaceChildren");
    const yaelChipBefore = chipsGrid.children[0];
    const otherChipBefore = chipsGrid.children[1];
    expect(yaelChipBefore).toBeDefined();
    expect(otherChipBefore).toBeDefined();

    // Equal-version SYNC_ROOM packets must NOT rebuild input player chips
    for (let i = 0; i < 5; i += 1) {
      capturedCallbacks!.onRoomSync({ ...inputV3 }, baseUpdatedAt + 2000 + i * 750);
    }
    expect(chipsReplaceSpy).toHaveBeenCalledTimes(0);
    expect(chipsGrid.children[0]).toBe(yaelChipBefore);
    expect(chipsGrid.children[1]).toBe(otherChipBefore);

    // Version bump with single-player submission patches only the changed chip node in place
    const inputV4 = makeSyncedRoom({
      phase: "input",
      round: 1,
      roundToken: 1,
      version: 4,
      updatedAt: baseUpdatedAt + 3000,
      submittedPlayerIds: ["p_other"],
      roundRemainingMs: 29_000,
      roundEndsAt: baseUpdatedAt + 32_000,
    });
    capturedCallbacks!.onRoomSync(inputV4, baseUpdatedAt + 3000);
    expect(chipsReplaceSpy).toHaveBeenCalledTimes(0);
    expect(chipsGrid.children[0]).toBe(yaelChipBefore);
    expect(chipsGrid.children[1]).not.toBe(otherChipBefore);
    expect(chipsGrid.children[1]?.textContent).toContain("תומר");
    expect(chipsGrid.children[1]?.textContent).toContain("הוגש");

    cleanup();
  });

  it("uses composited scaleX and dirty-checks timer text, urgency classes, and host disabled state on 10Hz ticks", () => {
    const room = createRoomState("TMR01", { hostPlays: true, roundDurationSec: 30 });
    room.phase = "input";
    room.round = 1;
    room.roundRemainingMs = 30_000;
    room.roundTotalDurationMs = 30_000;
    room.players["p1"] = makePlayer({ id: "p1", nickname: "מארח", isHost: true });
    room.players["p2"] = makePlayer({ id: "p2", nickname: "יעל" });

    const inputView = createInputScreen(room, "host", "p1", {
      onSubmitGuess: vi.fn(),
      onFinishRoundEarly: vi.fn(),
      onKickPlayer: vi.fn(),
    });
    root.appendChild(inputView.element);

    const timerSeconds = root.querySelector<HTMLElement>("#timer-seconds")!;
    const timerPill = root.querySelector<HTMLElement>("#timer-pill")!;
    const timerBarFill = root.querySelector<HTMLElement>("#timer-bar-fill")!;
    const earlyFinishBtn = root.querySelector<HTMLButtonElement>("#btn-finish-round-early")!;

    // Verify composited classes and initial scaleX(1)
    expect(timerBarFill.className).toContain("w-full");
    expect(timerBarFill.className).toContain("origin-left");
    expect(timerBarFill.className).toContain("rtl:origin-right");
    expect(timerBarFill.className).toContain("transition-transform");
    expect(timerBarFill.className).toContain("will-change-transform");
    expect(timerBarFill.style.transform).toBe("scaleX(1)");
    expect(timerBarFill.style.width).toBe("");

    const counts = {
      textContent: 0,
      pillClass: 0,
      barClass: 0,
      styleWidth: 0,
      styleTransform: 0,
      earlyDisabled: 0,
    };

    const spySetter = <T extends object, K extends keyof T>(obj: T, key: K, onSet: () => void) => {
      let proto: object | null = obj;
      let desc: PropertyDescriptor | undefined;
      while (proto && !desc) {
        desc = Object.getOwnPropertyDescriptor(proto, key);
        proto = Object.getPrototypeOf(proto);
      }
      if (!desc?.set || !desc?.get) throw new Error(`Missing accessor for ${String(key)}`);
      Object.defineProperty(obj, key, {
        configurable: true,
        get() {
          return desc!.get!.call(this);
        },
        set(val) {
          onSet();
          desc!.set!.call(this, val);
        },
      });
    };

    spySetter(timerSeconds, "textContent", () => {
      counts.textContent += 1;
    });
    spySetter(timerPill, "className", () => {
      counts.pillClass += 1;
    });
    spySetter(timerBarFill, "className", () => {
      counts.barClass += 1;
    });
    spySetter(timerBarFill.style, "width", () => {
      counts.styleWidth += 1;
    });
    spySetter(timerBarFill.style, "transform", () => {
      counts.styleTransform += 1;
    });
    spySetter(earlyFinishBtn, "disabled", () => {
      counts.earlyDisabled += 1;
    });

    // Sub-second ticks within second 30 (initial sec = 30, scale = 1)
    inputView.updateTimer(30_000, 30_000);
    expect(counts.textContent).toBe(0);
    expect(counts.pillClass).toBe(0);
    expect(counts.barClass).toBe(0);
    expect(counts.styleWidth).toBe(0);
    expect(counts.styleTransform).toBe(0);
    expect(counts.earlyDisabled).toBe(0);

    // 29.9s -> still 30s text, but scale changes to 0.997
    inputView.updateTimer(29_900, 30_000);
    expect(counts.textContent).toBe(0);
    expect(counts.pillClass).toBe(0);
    expect(counts.barClass).toBe(0);
    expect(counts.styleWidth).toBe(0);
    expect(counts.styleTransform).toBe(1);
    expect(timerBarFill.style.transform).toBe("scaleX(0.997)");
    expect(counts.earlyDisabled).toBe(0);

    // Repeated tick with identical rounded scale skips style.transform write
    inputView.updateTimer(29_900, 30_000);
    expect(counts.styleTransform).toBe(1);

    // Crossing 5s elapsed unlocks earlyFinishBtn exactly once
    inputView.updateTimer(25_000, 30_000);
    expect(earlyFinishBtn.disabled).toBe(false);
    expect(counts.earlyDisabled).toBe(1);
    inputView.updateTimer(24_900, 30_000);
    expect(counts.earlyDisabled).toBe(1);

    // Entering urgent <= 5s writes classes once and keeps them across sub-second urgent ticks
    inputView.updateTimer(5_000, 30_000);
    expect(timerPill.className).toContain("timer-urgent");
    expect(counts.pillClass).toBe(1);
    expect(counts.barClass).toBe(1);
    inputView.updateTimer(4_500, 30_000);
    inputView.updateTimer(3_200, 30_000);
    expect(counts.pillClass).toBe(1);
    expect(counts.barClass).toBe(1);

    // totalMs <= 0 renders scaleX(0) without NaN and disables early finish once
    inputView.updateTimer(0, 0);
    expect(timerBarFill.style.transform).toBe("scaleX(0)");
    expect(timerBarFill.style.transform).not.toContain("NaN");
    expect(counts.styleWidth).toBe(0);
    expect(earlyFinishBtn.disabled).toBe(true);
    expect(counts.earlyDisabled).toBe(2);

    // Finalizing patch keeps earlyFinishBtn disabled without redundant write
    room.phase = "finalizing";
    room.isFinalizingRound = true;
    inputView.patchRoom(room);
    expect(earlyFinishBtn.disabled).toBe(true);
    expect(counts.earlyDisabled).toBe(2);

    inputView.dispose();
  });

  it("reconciles keyed player chips across submissions, disconnects, reconnects, kicks, and finalizing while dirty-checking counters", () => {
    const onKickPlayer = vi.fn();
    const room = createRoomState("CHP01", { hostPlays: true, roundDurationSec: 30 });
    room.phase = "input";
    room.round = 1;
    room.roundRemainingMs = 30_000;
    room.roundTotalDurationMs = 30_000;
    room.players["p1"] = makePlayer({ id: "p1", nickname: "מארח", isHost: true });
    room.players["p2"] = makePlayer({ id: "p2", nickname: "יעל" });
    room.players["p3"] = makePlayer({ id: "p3", nickname: "תומר" });

    const inputView = createInputScreen(room, "host", "p1", {
      onSubmitGuess: vi.fn(),
      onFinishRoundEarly: vi.fn(),
      onKickPlayer,
    });
    root.appendChild(inputView.element);

    const chipsGrid = root.querySelector<HTMLElement>("#submission-status-chips")!;
    const submittedCounter = root.querySelector<HTMLElement>("#submitted-counter")!;
    const replaceChildrenSpy = vi.spyOn(chipsGrid, "replaceChildren");

    let counterWrites = 0;
    const textDesc = Object.getOwnPropertyDescriptor(Node.prototype, "textContent")!;
    Object.defineProperty(submittedCounter, "textContent", {
      configurable: true,
      get() {
        return textDesc.get!.call(this);
      },
      set(val) {
        counterWrites += 1;
        textDesc.set!.call(this, val);
      },
    });

    const chip1Initial = chipsGrid.children[0];
    const chip2Initial = chipsGrid.children[1];
    const chip3Initial = chipsGrid.children[2];

    // Identical patchRoom skips chip and counter writes completely
    inputView.patchRoom({ ...room });
    expect(counterWrites).toBe(0);
    expect(replaceChildrenSpy).toHaveBeenCalledTimes(0);
    expect(chipsGrid.children[0]).toBe(chip1Initial);
    expect(chipsGrid.children[1]).toBe(chip2Initial);
    expect(chipsGrid.children[2]).toBe(chip3Initial);

    // Single player submits -> only p2 chip is replaced, p1 and p3 keep exact DOM identity
    room.submittedPlayerIds = ["p2"];
    inputView.patchRoom(room);
    expect(counterWrites).toBe(1);
    expect(submittedCounter.textContent).toBe("הוגשו 1 מתוך 3");
    expect(replaceChildrenSpy).toHaveBeenCalledTimes(0);
    expect(chipsGrid.children[0]).toBe(chip1Initial);
    expect(chipsGrid.children[1]).not.toBe(chip2Initial);
    expect(chipsGrid.children[1]?.textContent).toContain("הוגש");
    expect(chipsGrid.children[2]).toBe(chip3Initial);

    const chip2Submitted = chipsGrid.children[1];

    // p3 disconnects -> only p3 chip is replaced (showing מנותק + host kick button)
    room.players["p3"] = { ...room.players["p3"]!, connected: false };
    inputView.patchRoom(room);
    expect(counterWrites).toBe(1); // count unchanged -> skipped
    expect(chipsGrid.children[0]).toBe(chip1Initial);
    expect(chipsGrid.children[1]).toBe(chip2Submitted);
    expect(chipsGrid.children[2]).not.toBe(chip3Initial);
    expect(chipsGrid.children[2]?.textContent).toContain("מנותק");

    const chip3Disconnected = chipsGrid.children[2];

    // p3 reconnects -> only p3 chip is replaced back to pending
    room.players["p3"] = { ...room.players["p3"]!, connected: true };
    inputView.patchRoom(room);
    expect(counterWrites).toBe(1);
    expect(chipsGrid.children[0]).toBe(chip1Initial);
    expect(chipsGrid.children[1]).toBe(chip2Submitted);
    expect(chipsGrid.children[2]).not.toBe(chip3Disconnected);
    expect(chipsGrid.children[2]?.textContent).not.toContain("מנותק");

    // p3 kicked mid-round -> p3 node removed, p1 and p2 keep exact DOM identity
    delete room.players["p3"];
    inputView.patchRoom(room);
    expect(counterWrites).toBe(2);
    expect(submittedCounter.textContent).toBe("הוגשו 1 מתוך 2");
    expect(chipsGrid.children.length).toBe(2);
    expect(chipsGrid.children[0]).toBe(chip1Initial);
    expect(chipsGrid.children[1]).toBe(chip2Submitted);

    // Finalizing transition with unchanged players skips chip rebuild and counter write
    room.phase = "finalizing";
    room.isFinalizingRound = true;
    inputView.patchRoom(room);
    expect(counterWrites).toBe(2);
    expect(replaceChildrenSpy).toHaveBeenCalledTimes(0);
    expect(chipsGrid.children[0]).toBe(chip1Initial);
    expect(chipsGrid.children[1]).toBe(chip2Submitted);

    inputView.dispose();
  });

  it("opens accessible mid-game invite modal from #btn-room-invite with QR, copy, share, and Escape focus restore", async () => {
    vi.useFakeTimers();
    const writeTextMock = vi.fn(async () => undefined);
    const shareMock = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: writeTextMock },
      configurable: true,
    });
    Object.defineProperty(navigator, "share", {
      value: shareMock,
      configurable: true,
    });

    const dispose = mountNamesisApp(root);

    // Hidden on Home screen
    const roomInviteBtn = root.querySelector<HTMLButtonElement>("#btn-room-invite");
    expect(roomInviteBtn).not.toBeNull();
    expect(roomInviteBtn?.tagName).toBe("BUTTON");
    expect(roomInviteBtn?.type).toBe("button");
    expect(roomInviteBtn?.className).toContain("min-h-[44px]");
    expect(roomInviteBtn?.hidden).toBe(true);

    // Enter a multiplayer host room: header invite pill stays hidden during lobby (inline card handles invite)
    root.querySelector<HTMLButtonElement>("#btn-create-room")!.click();
    expect(roomInviteBtn?.hidden).toBe(true);

    const roomCode = root.querySelector<HTMLElement>("#lobby-room-code")?.textContent?.trim() ?? "";
    expect(roomCode.length).toBeGreaterThanOrEqual(4);

    // Enable host plays, add bots, and start match -> header invite pill reappears on non-lobby phases
    root.querySelector<HTMLButtonElement>("#btn-toggle-host-plays")!.click();
    root.querySelector<HTMLButtonElement>("#btn-add-3-bots")!.click();
    root.querySelector<HTMLButtonElement>("#btn-start-game")!.click();
    expect(roomInviteBtn?.hidden).toBe(false);
    expect(roomInviteBtn?.querySelector("svg")).not.toBeNull();
    expect(roomInviteBtn?.textContent?.trim()).toBe(roomCode);
    expect(roomInviteBtn?.getAttribute("aria-label")).toContain(roomCode);
    await vi.advanceTimersByTimeAsync(3200);

    const guessInput = root.querySelector<HTMLInputElement>("#inp-guess");
    expect(guessInput).not.toBeNull();

    // Focus and click header room pill during active round
    roomInviteBtn!.focus();
    roomInviteBtn!.click();
    await vi.advanceTimersByTimeAsync(0);

    const dialog = root.querySelector<HTMLElement>('#modal-room-invite[role="dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.getAttribute("aria-modal")).toBe("true");
    expect(dialog?.getAttribute("aria-labelledby")).toBe("modal-room-invite-title");
    expect(dialog?.querySelector("#modal-invite-room-code")?.textContent).toBe(roomCode);

    const qrImg = dialog?.querySelector<HTMLImageElement>("#modal-invite-qr-img");
    expect(qrImg).not.toBeNull();
    expect(qrImg?.hidden).toBe(false);
    expect(qrImg?.src).toContain("data:image/png;base64,MOCK_QR");

    // Copy room code action & label-in-name alignment
    const modalCopyCodeBtn = dialog?.querySelector<HTMLButtonElement>("#btn-modal-copy-code");
    expect(modalCopyCodeBtn?.textContent?.trim()).toBe("העתק");
    expect(modalCopyCodeBtn?.getAttribute("aria-label")).toBe("העתק קוד חדר");
    expect(
      modalCopyCodeBtn
        ?.getAttribute("aria-label")
        ?.startsWith(modalCopyCodeBtn.textContent?.trim() ?? ""),
    ).toBe(true);
    modalCopyCodeBtn?.click();
    await Promise.resolve();
    expect(writeTextMock).toHaveBeenCalledWith(roomCode);

    // Copy invite link action
    dialog?.querySelector<HTMLButtonElement>("#btn-modal-copy-invite")?.click();
    await Promise.resolve();
    expect(writeTextMock).toHaveBeenCalledWith(expect.stringContaining(`?room=${roomCode}`));

    // Share action
    dialog?.querySelector<HTMLButtonElement>("#btn-modal-share-invite")?.click();
    await Promise.resolve();
    expect(shareMock).toHaveBeenCalledWith(
      expect.objectContaining({
        title: expect.stringContaining(roomCode),
        url: expect.stringContaining(`?room=${roomCode}`),
      }),
    );

    // Escape closes dialog, restores focus to #btn-room-invite, and keeps #inp-guess intact
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(root.querySelector("#modal-room-invite")).toBeNull();
    expect(document.activeElement).toBe(roomInviteBtn);
    expect(root.querySelector("#inp-guess")).toBe(guessInput);

    dispose();
    vi.useRealTimers();
  });

  it("closes invite modal on room exit and ignores stale pending QRCode.toDataURL resolution", async () => {
    let resolvePendingQr!: (url: string) => void;
    const qrMock = vi.mocked(QRCode.toDataURL);
    qrMock.mockImplementationOnce(
      () =>
        new Promise<string>((resolve) => {
          resolvePendingQr = resolve;
        }) as unknown as Promise<void>,
    );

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

    const cleanup = mountNamesisApp(root);

    // Join as non-host player into an active input round
    const codeInput = root.querySelector<HTMLInputElement>("#inp-room")!;
    const nickInput = root.querySelector<HTMLInputElement>("#inp-nick")!;
    codeInput.value = "LATE9";
    nickInput.value = "דני";
    codeInput
      .closest("form")!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));

    const activeRoom = createRoomState("LATE9", { hostPlays: false });
    activeRoom.phase = "input";
    activeRoom.players["p_dani"] = makePlayer({ id: "p_dani", nickname: "דני" });
    capturedCallbacks!.onJoinAck({
      type: "JOIN_ACK",
      accepted: true,
      playerId: "p_dani",
      assignedNickname: "דני",
      room: activeRoom,
    });

    // Open invite modal while QRCode.toDataURL is still pending
    root.querySelector<HTMLButtonElement>("#btn-room-invite")!.click();
    await vi.waitFor(() => {
      expect(typeof resolvePendingQr).toBe("function");
    });
    const qrImg = root.querySelector<HTMLImageElement>("#modal-invite-qr-img")!;
    expect(root.querySelector("#modal-room-invite")).not.toBeNull();
    expect(qrImg.hidden).toBe(true);

    // Kicked from room -> leaveToHome must close the invite modal
    capturedCallbacks!.onKicked("החדר נסגר");
    expect(root.querySelector("#modal-room-invite")).toBeNull();

    // Resolving the stale QR promise after modal close must be safely ignored
    resolvePendingQr("data:image/png;base64,STALE_QR");
    await Promise.resolve();
    await Promise.resolve();
    expect(qrImg.src).toBe("");
    expect(qrImg.hidden).toBe(true);

    cleanup();
  });

  it("shows fallback QR placeholder for empty baseUrl and localhost warning for localhost baseUrl in openRoomInviteModal", async () => {
    const onNotify = vi.fn();

    // Empty baseUrl -> fallback placeholder visible, QR image hidden
    const emptyModal = openRoomInviteModal(root, {
      roomCode: "EMPT1",
      baseUrl: "",
      onNotify,
    });
    expect(root.querySelector<HTMLImageElement>("#modal-invite-qr-img")?.hidden).toBe(true);
    expect(root.querySelector<HTMLElement>("#modal-invite-qr-placeholder")?.hidden).toBe(false);
    expect(root.querySelector<HTMLElement>("#modal-invite-local-warning")?.hidden).toBe(false);
    emptyModal.close();

    // Localhost baseUrl -> localhost warning visible, QR still generated
    const localModal = openRoomInviteModal(root, {
      roomCode: "LOCL1",
      baseUrl: "http://localhost:5173/",
      onNotify,
    });
    await vi.waitFor(() => {
      expect(root.querySelector<HTMLImageElement>("#modal-invite-qr-img")?.hidden).toBe(false);
    });
    expect(root.querySelector<HTMLElement>("#modal-invite-local-warning")?.hidden).toBe(false);
    localModal.close();

    // Public HTTPS baseUrl -> localhost warning hidden, QR visible
    const prodModal = openRoomInviteModal(root, {
      roomCode: "PROD1",
      baseUrl: "https://namesis.app/",
      onNotify,
    });
    await vi.waitFor(() => {
      expect(root.querySelector<HTMLImageElement>("#modal-invite-qr-img")?.hidden).toBe(false);
    });
    expect(root.querySelector<HTMLElement>("#modal-invite-local-warning")?.hidden).toBe(true);
    prodModal.close();
  });
});

describe("Results Screen Post-Reveal Gating & Polish", () => {
  let root: HTMLElement;

  beforeEach(() => {
    root = document.createElement("div");
    document.body.appendChild(root);
    window.history.replaceState({}, "", "/");
  });

  afterEach(() => {
    root.remove();
    vi.useRealTimers();
    vi.restoreAllMocks();
    localStorage.clear();
    sessionStorage.clear();
  });

  function makeStandardResultsRoom(): RoomState {
    const room = createRoomState("GATE1", { hostPlays: false, roundsCount: 5 });
    room.phase = "results";
    room.round = 1;
    room.players["p1"] = makePlayer({
      id: "p1",
      nickname: "יעל",
      score: 120,
      firstPlaceCount: 1,
      validRounds: 1,
      bestRarityCount: 9,
    });
    room.players["p2"] = makePlayer({
      id: "p2",
      nickname: "תומר",
      score: 75,
      validRounds: 1,
      bestRarityCount: 42180,
    });
    room.players["p3"] = makePlayer({ id: "p3", nickname: "דנה", score: 0 });
    room.roundResults[1] = [
      {
        playerId: "p1",
        nickname: "יעל",
        submittedName: "עתליה",
        canonicalName: "עתליה",
        count: 9,
        status: "valid",
        rank: 1,
        basePoints: 100,
        rarityBonus: 20,
        points: 120,
        rarityTier: "legendary",
        rarityPct: 92,
        source: "local_db",
      },
      {
        playerId: "p2",
        nickname: "תומר",
        submittedName: "דניאל",
        canonicalName: "דניאל",
        count: 42180,
        status: "valid",
        rank: 2,
        basePoints: 75,
        rarityBonus: 0,
        points: 75,
        rarityTier: "mainstream",
        rarityPct: 20,
        source: "local_db",
      },
      {
        playerId: "p3",
        nickname: "דנה",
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
        source: "local_db",
      },
    ];
    return room;
  }

  it("gates gemBanner, #winner-insights-card, leaderboardCard, and #btn-next-round until Beat 3 finishes", async () => {
    vi.useFakeTimers();
    const { preloadNameInsights } = await import("../data/nameInsights");
    vi.mocked(preloadNameInsights).mockClear();

    const onNextRound = vi.fn();
    const room = makeStandardResultsRoom();
    const resultsView = createResultsScreen(room, "host", "p1", new Map(), {
      onNextRound,
      onPlayCue: vi.fn(),
    });
    root.replaceChildren(resultsView.element);

    // Preload still runs immediately on mount
    expect(preloadNameInsights).toHaveBeenCalledTimes(1);

    const postReveal = root.querySelector<HTMLElement>("#post-reveal-sections")!;
    const gemBanner = root.querySelector<HTMLElement>("#gem-bonus-banner")!;
    const insightsCard = root.querySelector<HTMLElement>("#winner-insights-card")!;
    const leaderboardCard = root.querySelector<HTMLElement>("#leaderboard-card")!;
    const nextRoundBtn = root.querySelector<HTMLButtonElement>("#btn-next-round")!;
    const pendingHint = root.querySelector<HTMLElement>("#reveal-pending-hint")!;
    const skipBtn = root.querySelector<HTMLButtonElement>("#btn-skip-reveal")!;

    // At t=0, post-reveal sections (including #btn-next-round) are hidden and aria-hidden
    expect(skipBtn.textContent).toContain("דלג על האנימציה");
    expect(skipBtn.hidden).toBe(false);
    expect(pendingHint.hidden).toBe(false);
    expect(postReveal.hidden).toBe(true);
    expect(postReveal.getAttribute("aria-hidden")).toBe("true");
    expect(postReveal.contains(nextRoundBtn)).toBe(true);
    expect(postReveal.lastElementChild?.contains(nextRoundBtn)).toBe(true);
    expect(gemBanner.getAttribute("aria-hidden")).toBe("true");
    expect(insightsCard.getAttribute("aria-hidden")).toBe("true");
    expect(leaderboardCard.getAttribute("aria-hidden")).toBe("true");
    expect(leaderboardCard.getAttribute("tabindex")).toBe("-1");
    expect(leaderboardCard.classList.contains("reveal-card-visible")).toBe(false);
    expect(nextRoundBtn.classList.contains("reveal-card")).toBe(true);
    expect(nextRoundBtn.classList.contains("reveal-card-visible")).toBe(false);
    expect(nextRoundBtn.getAttribute("aria-hidden")).toBe("true");

    // Early programmatic click while reveal is in progress is ignored
    nextRoundBtn.click();
    expect(onNextRound).not.toHaveBeenCalled();

    // After Beat 1 (120ms) and Beat 2 non-winner (600ms), post-reveal is STILL hidden
    vi.advanceTimersByTime(650);
    expect(postReveal.hidden).toBe(true);
    expect(pendingHint.hidden).toBe(false);
    nextRoundBtn.click();
    expect(onNextRound).not.toHaveBeenCalled();

    // After Beat 3 winner reveals (600ms + 340ms = 940ms), post-reveal sections & #btn-next-round unlock
    vi.advanceTimersByTime(350);
    expect(postReveal.hidden).toBe(false);
    expect(postReveal.hasAttribute("aria-hidden")).toBe(false);
    expect(pendingHint.hidden).toBe(true);
    expect(skipBtn.hidden).toBe(true);
    expect(gemBanner.classList.contains("reveal-card-visible")).toBe(true);
    expect(insightsCard.classList.contains("reveal-card-visible")).toBe(true);
    expect(leaderboardCard.classList.contains("reveal-card-visible")).toBe(true);
    expect(leaderboardCard.hasAttribute("aria-hidden")).toBe(false);
    expect(nextRoundBtn.classList.contains("reveal-card-visible")).toBe(true);
    expect(nextRoundBtn.hasAttribute("aria-hidden")).toBe(false);

    nextRoundBtn.click();
    expect(onNextRound).toHaveBeenCalledTimes(1);

    resultsView.dispose();
  });

  it("reveals all cards and post-reveal sections immediately on skip click, cardsList dblclick, reduced-motion, or empty results", () => {
    // 1. Skip button click unlocks #btn-next-round and transfers focus from #btn-skip-reveal
    const onNextRound1 = vi.fn();
    const room1 = makeStandardResultsRoom();
    const view1 = createResultsScreen(room1, "host", "p1", new Map(), {
      onNextRound: onNextRound1,
      onPlayCue: vi.fn(),
    });
    root.replaceChildren(view1.element);
    expect(root.querySelector<HTMLElement>("#post-reveal-sections")?.hidden).toBe(true);
    const skipBtn1 = root.querySelector<HTMLButtonElement>("#btn-skip-reveal")!;
    const nextBtn1 = root.querySelector<HTMLButtonElement>("#btn-next-round")!;
    skipBtn1.focus();
    skipBtn1.click();
    expect(root.querySelector<HTMLElement>("#post-reveal-sections")?.hidden).toBe(false);
    expect(root.querySelector<HTMLElement>("#reveal-pending-hint")?.hidden).toBe(true);
    expect(nextBtn1.classList.contains("reveal-card-visible")).toBe(true);
    expect(nextBtn1.hasAttribute("aria-hidden")).toBe(false);
    expect(document.activeElement).toBe(nextBtn1);
    nextBtn1.click();
    expect(onNextRound1).toHaveBeenCalledTimes(1);
    view1.dispose();

    // 2. Double-clicking cardsList
    const onNextRound2 = vi.fn();
    const room2 = makeStandardResultsRoom();
    const view2 = createResultsScreen(room2, "host", "p1", new Map(), {
      onNextRound: onNextRound2,
      onPlayCue: vi.fn(),
    });
    root.replaceChildren(view2.element);
    expect(root.querySelector<HTMLElement>("#post-reveal-sections")?.hidden).toBe(true);
    const firstCard = root.querySelector<HTMLElement>('[data-result-player-id="p1"]')!;
    firstCard.parentElement!.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    expect(root.querySelector<HTMLElement>("#post-reveal-sections")?.hidden).toBe(false);
    expect(root.querySelector<HTMLButtonElement>("#btn-skip-reveal")?.hidden).toBe(true);
    root.querySelector<HTMLButtonElement>("#btn-next-round")!.click();
    expect(onNextRound2).toHaveBeenCalledTimes(1);
    view2.dispose();

    // 3. prefers-reduced-motion: reduce
    const originalMatchMedia = window.matchMedia;
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      value: vi.fn((query: string) => ({
        matches: query === "(prefers-reduced-motion: reduce)",
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });

    try {
      const onNextRound3 = vi.fn();
      const room3 = makeStandardResultsRoom();
      const view3 = createResultsScreen(room3, "host", "p1", new Map(), {
        onNextRound: onNextRound3,
        onPlayCue: vi.fn(),
      });
      root.replaceChildren(view3.element);
      expect(root.querySelector("#btn-skip-reveal")).toBeNull();
      expect(root.querySelector<HTMLElement>("#post-reveal-sections")?.hidden).toBe(false);
      expect(root.querySelector<HTMLElement>("#reveal-pending-hint")?.hidden).toBe(true);
      const nextBtn3 = root.querySelector<HTMLButtonElement>("#btn-next-round")!;
      expect(nextBtn3.classList.contains("reveal-card-visible")).toBe(true);
      expect(nextBtn3.hasAttribute("aria-hidden")).toBe(false);
      nextBtn3.click();
      expect(onNextRound3).toHaveBeenCalledTimes(1);
      expect(
        root
          .querySelector<HTMLElement>('[data-result-player-id="p1"]')
          ?.classList.contains("reveal-card-visible"),
      ).toBe(true);
      view3.dispose();
    } finally {
      Object.defineProperty(window, "matchMedia", {
        configurable: true,
        value: originalMatchMedia,
      });
    }

    // 4. Empty results (results.length === 0) opens immediately without delay
    const onNextRound4 = vi.fn();
    const room4 = makeStandardResultsRoom();
    room4.roundResults[1] = [];
    const view4 = createResultsScreen(room4, "host", "p1", new Map(), {
      onNextRound: onNextRound4,
      onPlayCue: vi.fn(),
    });
    root.replaceChildren(view4.element);
    expect(root.querySelector("#btn-skip-reveal")).toBeNull();
    expect(root.querySelector<HTMLElement>("#post-reveal-sections")?.hidden).toBe(false);
    expect(root.querySelector<HTMLElement>("#reveal-pending-hint")?.hidden).toBe(true);
    const nextBtn4 = root.querySelector<HTMLButtonElement>("#btn-next-round")!;
    expect(nextBtn4.classList.contains("reveal-card-visible")).toBe(true);
    nextBtn4.click();
    expect(onNextRound4).toHaveBeenCalledTimes(1);
    view4.dispose();
  });

  it("transfers keyboard focus from #btn-skip-reveal to #btn-next-round (host) or #leaderboard-card (guest) on timer completion and fallback", () => {
    vi.useFakeTimers();

    // 1. Host natural timer completion while skipBtn is focused
    const hostRoom = makeStandardResultsRoom();
    const hostView = createResultsScreen(hostRoom, "host", "p1", new Map(), {
      onNextRound: vi.fn(),
      onPlayCue: vi.fn(),
    });
    root.replaceChildren(hostView.element);
    const hostSkip = root.querySelector<HTMLButtonElement>("#btn-skip-reveal")!;
    const hostNext = root.querySelector<HTMLButtonElement>("#btn-next-round")!;
    hostSkip.focus();
    expect(document.activeElement).toBe(hostSkip);
    vi.advanceTimersByTime(1000);
    expect(hostSkip.hidden).toBe(true);
    expect(document.activeElement).toBe(hostNext);
    hostView.dispose();

    // 2. Guest skip click transfers focus to #leaderboard-card and gates waiting banner
    const guestRoom = makeStandardResultsRoom();
    const guestView = createResultsScreen(guestRoom, "player", "p2", new Map(), {
      onNextRound: vi.fn(),
      onPlayCue: vi.fn(),
    });
    root.replaceChildren(guestView.element);
    const guestPostReveal = root.querySelector<HTMLElement>("#post-reveal-sections")!;
    const guestSkip = root.querySelector<HTMLButtonElement>("#btn-skip-reveal")!;
    const guestLeaderboard = root.querySelector<HTMLElement>("#leaderboard-card")!;
    expect(guestPostReveal.hidden).toBe(true);
    expect(guestPostReveal.lastElementChild?.textContent).toContain("ממתינים למארח");
    expect(guestPostReveal.lastElementChild?.getAttribute("aria-hidden")).toBe("true");
    guestSkip.focus();
    guestSkip.click();
    expect(guestPostReveal.hidden).toBe(false);
    expect(guestPostReveal.lastElementChild?.hasAttribute("aria-hidden")).toBe(false);
    expect(guestPostReveal.lastElementChild?.classList.contains("reveal-card-visible")).toBe(true);
    expect(document.activeElement).toBe(guestLeaderboard);
    guestView.dispose();

    // 3. All players failed to submit (validResults.length === 0) fallback timer unlocks & transfers focus
    const onNextRoundFallback = vi.fn();
    const fallbackRoom = makeStandardResultsRoom();
    fallbackRoom.roundResults[1] = [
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
        source: "local_db",
      },
    ];
    const fallbackView = createResultsScreen(fallbackRoom, "host", "p1", new Map(), {
      onNextRound: onNextRoundFallback,
      onPlayCue: vi.fn(),
    });
    root.replaceChildren(fallbackView.element);
    const fallbackSkip = root.querySelector<HTMLButtonElement>("#btn-skip-reveal")!;
    const fallbackNext = root.querySelector<HTMLButtonElement>("#btn-next-round")!;
    fallbackNext.click();
    expect(onNextRoundFallback).not.toHaveBeenCalled();
    fallbackSkip.focus();
    vi.advanceTimersByTime(700);
    expect(root.querySelector<HTMLElement>("#post-reveal-sections")?.hidden).toBe(false);
    expect(fallbackNext.classList.contains("reveal-card-visible")).toBe(true);
    expect(document.activeElement).toBe(fallbackNext);
    fallbackNext.click();
    expect(onNextRoundFallback).toHaveBeenCalledTimes(1);
    fallbackView.dispose();
  });

  it("shows zero red rank-drop arrows after Round 1 for both host and guest clients", async () => {
    // 1. Host flow (Solo Quick Play -> Round 1 results)
    vi.useFakeTimers();
    const disposeHost = mountNamesisApp(root);
    root.querySelector<HTMLButtonElement>("#btn-solo-quick-play")!.click();
    root.querySelector<HTMLButtonElement>("#btn-start-game")!.click();
    vi.advanceTimersByTime(3200);
    const guessInput = root.querySelector<HTMLInputElement>("#inp-guess")!;
    guessInput.value = "עתליה";
    guessInput.dispatchEvent(new Event("input", { bubbles: true }));
    root
      .querySelector<HTMLButtonElement>("#btn-submit-guess")!
      .closest("form")!
      .dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));
    await vi.advanceTimersByTimeAsync(31_000);

    const hostLeaderboard = root.querySelector<HTMLElement>("#leaderboard-card");
    expect(hostLeaderboard).not.toBeNull();
    expect(hostLeaderboard?.querySelectorAll(".text-rose-300").length).toBe(0);
    disposeHost();

    // 2. Guest flow via applyIncomingRoomSync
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

    const disposeGuest = mountNamesisApp(root);
    const codeInput = root.querySelector<HTMLInputElement>("#inp-room")!;
    const nickInput = root.querySelector<HTMLInputElement>("#inp-nick")!;
    codeInput.value = "RND1X";
    nickInput.value = "יעל";
    codeInput
      .closest("form")!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));

    const baseRoom = createRoomState("RND1X", { hostPlays: false });
    baseRoom.players["p1"] = makePlayer({ id: "p1", nickname: "יעל", score: 0 });
    baseRoom.players["p2"] = makePlayer({ id: "p2", nickname: "תומר", score: 0 });

    capturedCallbacks!.onJoinAck({
      type: "JOIN_ACK",
      accepted: true,
      playerId: "p1",
      assignedNickname: "יעל",
      room: { ...baseRoom, phase: "input", round: 1, version: 1 },
    });

    const round1ResultsRoom: RoomState = {
      ...baseRoom,
      phase: "results",
      round: 1,
      version: 2,
      players: {
        p1: makePlayer({
          id: "p1",
          nickname: "יעל",
          score: 100,
          firstPlaceCount: 1,
          validRounds: 1,
        }),
        p2: makePlayer({ id: "p2", nickname: "תומר", score: 75, validRounds: 1 }),
      },
      roundResults: { 1: makeStandardResultsRoom().roundResults[1]!.slice(0, 2) },
    };
    capturedCallbacks!.onRoomSync(round1ResultsRoom, Date.now());

    const guestLeaderboard = root.querySelector<HTMLElement>("#leaderboard-card");
    expect(guestLeaderboard).not.toBeNull();
    expect(guestLeaderboard?.querySelectorAll(".text-rose-300").length).toBe(0);
    disposeGuest();
  });

  it("shows podium copy on final round with zero valid submissions and next-round copy on earlier rounds", () => {
    const baseRoom = createRoomState("ZERO1", { hostPlays: false, roundsCount: 3 });
    baseRoom.players["p1"] = makePlayer({ id: "p1", nickname: "יעל", score: 0 });
    const noValidResult: RoundResult[] = [
      {
        playerId: "p1",
        nickname: "יעל",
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
        source: "local_db",
      },
    ];

    // Non-final round
    baseRoom.round = 1;
    baseRoom.roundResults[1] = noValidResult;
    const round1View = createResultsScreen(baseRoom, "host", "p1", new Map(), {
      onNextRound: vi.fn(),
      onPlayCue: vi.fn(),
    });
    expect(round1View.element.textContent).toContain("ממשיכים לסיבוב הבא");
    round1View.dispose();

    // Final round
    baseRoom.round = 3;
    baseRoom.roundResults[3] = noValidResult;
    const finalView = createResultsScreen(baseRoom, "host", "p1", new Map(), {
      onNextRound: vi.fn(),
      onPlayCue: vi.fn(),
    });
    expect(finalView.element.textContent).toContain("עוברים לפודיום המנצחים");
    expect(finalView.element.textContent).not.toContain("ממשיכים לסיבוב הבא");
    finalView.dispose();
  });

  it("formats 3 or more duplicate players with commas and a single 'ו-' before the final player", () => {
    const room = createRoomState("DUPS3", { hostPlays: false });
    const mkDup = (id: string, nickname: string): RoundResult => ({
      playerId: id,
      nickname,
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
      source: "local_db",
    });
    room.players["p1"] = makePlayer({ id: "p1", nickname: "יעל" });
    room.players["p2"] = makePlayer({ id: "p2", nickname: "תומר" });
    room.players["p3"] = makePlayer({ id: "p3", nickname: "דנה" });
    room.roundResults[1] = [mkDup("p1", "יעל"), mkDup("p2", "תומר"), mkDup("p3", "דנה")];

    const view = createResultsScreen(room, "host", "p1", new Map(), {
      onNextRound: vi.fn(),
      onPlayCue: vi.fn(),
    });
    const bannerText = view.element.querySelector("#duplicate-callout-banner")?.textContent ?? "";
    expect(bannerText).toContain("יעל, תומר ו-דנה בחרו ב״דוד״ ונפסלו!");
    view.dispose();
  });

  it("plays rare_hit and gem confetti at most once when multiple players tie for rank 1", async () => {
    vi.useFakeTimers();
    const confettiMod = await import("canvas-confetti");
    const confettiMock = vi.mocked(confettiMod.default);
    confettiMock.mockClear();

    const onPlayCue = vi.fn();
    const room = createRoomState("TIE11", { hostPlays: false });
    room.players["p1"] = makePlayer({ id: "p1", nickname: "יעל", score: 120 });
    room.players["p2"] = makePlayer({ id: "p2", nickname: "תומר", score: 120 });
    room.roundResults[1] = [
      {
        playerId: "p1",
        nickname: "יעל",
        submittedName: "אחיתופל",
        canonicalName: "אחיתופל",
        count: 9,
        status: "valid",
        rank: 1,
        basePoints: 100,
        rarityBonus: 20,
        points: 120,
        rarityTier: "legendary",
        rarityPct: 92,
        source: "local_db",
      },
      {
        playerId: "p2",
        nickname: "תומר",
        submittedName: "זבולון",
        canonicalName: "זבולון",
        count: 9,
        status: "valid",
        rank: 1,
        basePoints: 100,
        rarityBonus: 20,
        points: 120,
        rarityTier: "legendary",
        rarityPct: 92,
        source: "local_db",
      },
    ];

    const view = createResultsScreen(room, "host", "p1", new Map(), {
      onNextRound: vi.fn(),
      onPlayCue,
    });
    root.replaceChildren(view.element);

    await vi.advanceTimersByTimeAsync(1000);

    const rareHitCalls = onPlayCue.mock.calls.filter(([cue]) => cue === "rare_hit");
    expect(rareHitCalls.length).toBe(1);
    expect(confettiMock).toHaveBeenCalledTimes(1);
    expect(
      root.querySelector('[data-result-player-id="p1"]')?.classList.contains("winner-card-glow"),
    ).toBe(true);
    expect(
      root.querySelector('[data-result-player-id="p2"]')?.classList.contains("winner-card-glow"),
    ).toBe(true);

    view.dispose();
  });

  it("applies RTL bidi isolation, dynamic #inp-room dir, Hebrew streak badge, and directional icon mirroring", () => {
    // 1. Home screen: empty #inp-room starts dir="rtl", switches to dir="ltr" on input, restores dir="rtl" when cleared
    const disposeHome = mountNamesisApp(root);
    const roomInput = root.querySelector<HTMLInputElement>("#inp-room")!;
    expect(roomInput.getAttribute("dir")).toBe("rtl");

    roomInput.value = "k7p2m";
    roomInput.dispatchEvent(new Event("input", { bubbles: true }));
    expect(roomInput.value).toBe("K7P2M");
    expect(roomInput.getAttribute("dir")).toBe("ltr");

    roomInput.value = "";
    roomInput.dispatchEvent(new Event("input", { bubbles: true }));
    expect(roomInput.getAttribute("dir")).toBe("rtl");

    // LogIn icon on #btn-join-room mirrors in RTL
    const joinIcon = root.querySelector("#btn-join-room svg");
    expect(joinIcon?.getAttribute("class")).toContain("rtl:scale-x-[-1]");
    disposeHome();

    // 2. Deep-link heading wraps room code in <bdi>, #inp-room starts dir="ltr", clearing restores dir="rtl"
    window.history.replaceState({}, "", "/?room=K7P2M");
    const disposeDeep = mountNamesisApp(root);
    const deepHeadingBdi = root.querySelector("h2 bdi");
    expect(deepHeadingBdi?.textContent).toBe("K7P2M");
    expect(root.querySelector<HTMLInputElement>("#inp-room")?.getAttribute("dir")).toBe("ltr");
    const clearRoomBtn = Array.from(root.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "החלף חדר",
    );
    clearRoomBtn?.click();
    expect(root.querySelector<HTMLInputElement>("#inp-room")?.getAttribute("dir")).toBe("rtl");
    disposeDeep();

    // 3. Resume banner wraps room code and nickname in <bdi>
    window.history.replaceState({}, "", "/");
    savePlayerSession({
      roomCode: "RTL99",
      playerId: "p_rtl",
      nickname: "Alex",
      savedAt: Date.now(),
    });
    const disposeResume = mountNamesisApp(root);
    const resumeBdis = Array.from(root.querySelectorAll("#resume-session-banner p bdi")).map(
      (n) => n.textContent,
    );
    expect(resumeBdis).toEqual(["RTL99", "Alex"]);
    clearPlayerSession();
    disposeResume();

    // 4. Input screen: Send and SkipForward icons mirror in RTL
    const inputRoom = createRoomState("INP11", { hostPlays: true });
    inputRoom.phase = "input";
    inputRoom.players["p1"] = makePlayer({ id: "p1", nickname: "אני", isHost: true });
    const inputView = createInputScreen(inputRoom, "host", "p1", {
      onSubmitGuess: vi.fn(),
      onFinishRoundEarly: vi.fn(),
      onKickPlayer: vi.fn(),
    });
    root.replaceChildren(inputView.element);
    expect(root.querySelector("#btn-submit-guess svg")?.getAttribute("class")).toContain(
      "rtl:scale-x-[-1]",
    );
    expect(root.querySelector("#btn-finish-round-early svg")?.getAttribute("class")).toContain(
      "rtl:scale-x-[-1]",
    );

    // 5. Results screen: FastForward mirrored, streak uses × in <bdi dir="ltr"> (no Latin x), leaderboard #rank has dir="ltr"
    const resRoom = createRoomState("RES11", { hostPlays: false });
    resRoom.players["p1"] = makePlayer({ id: "p1", nickname: "יעל", score: 200, streak: 3 });
    resRoom.players["p2"] = makePlayer({ id: "p2", nickname: "תומר", score: 100, streak: 1 });
    resRoom.roundResults[1] = [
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
    const resultsView = createResultsScreen(resRoom, "host", "p1", new Map(), {
      onNextRound: vi.fn(),
      onPlayCue: vi.fn(),
    });
    root.replaceChildren(resultsView.element);
    expect(root.querySelector("#btn-skip-reveal svg")?.getAttribute("class")).toContain(
      "rtl:scale-x-[-1]",
    );
    const p1Card = root.querySelector('[data-result-player-id="p1"]')!;
    expect(p1Card.textContent).toContain("רצף ×3");
    expect(p1Card.textContent).not.toContain("רצף x3");
    const streakBdi = p1Card.querySelector("bdi");
    expect(streakBdi?.textContent).toBe("×3");
    expect(streakBdi?.getAttribute("dir")).toBe("ltr");

    const rankBadges = Array.from(root.querySelectorAll("#leaderboard-card ol li span")).filter(
      (s) => s.textContent?.startsWith("#"),
    );
    expect(rankBadges.length).toBe(2);
    for (const badge of rankBadges) {
      expect(badge.getAttribute("dir")).toBe("ltr");
    }
    resultsView.dispose();

    // 6. Podium full standings: #rank in <bdi dir="ltr"> and nickname in <bdi>
    const podRoom = createRoomState("POD44", { hostPlays: false });
    podRoom.players["p1"] = makePlayer({ id: "p1", nickname: "יעל", score: 300 });
    podRoom.players["p2"] = makePlayer({ id: "p2", nickname: "תומר", score: 200 });
    podRoom.players["p3"] = makePlayer({ id: "p3", nickname: "דנה", score: 150 });
    podRoom.players["p4"] = makePlayer({ id: "p4", nickname: "Alex", score: 50 });
    const podiumView = createPodiumScreen(podRoom, "host", "p1", "https://namesis.app/", {
      onPlayAgain: vi.fn(),
      onReturnHome: vi.fn(),
      onNotify: vi.fn(),
      onPlayCue: vi.fn(),
    });
    root.replaceChildren(podiumView.element);
    const extraRowBdis = root.querySelectorAll("ol li bdi");
    expect(extraRowBdis.length).toBe(2);
    expect(extraRowBdis[0]?.textContent).toBe("#4");
    expect(extraRowBdis[0]?.getAttribute("dir")).toBe("ltr");
    expect(extraRowBdis[1]?.textContent).toBe("Alex");

    // 7. Exit confirm modal: LogOut icon mirrors in RTL
    const exitModal = openExitConfirmModal(root, { isHost: true, onConfirm: vi.fn() });
    expect(root.querySelector("#btn-confirm-exit svg")?.getAttribute("class")).toContain(
      "rtl:scale-x-[-1]",
    );
    exitModal.close();
  });
});

describe("Lobby Mode Selector (Classic, Spicy & Open)", () => {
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

  it("renders segmented 3-mode host selector with classic default, updates preview and aria-pressed, and preserves #player-list and #inp-host-nick focus", () => {
    const room = createRoomState("MODE1", { hostPlays: true });
    room.players["p_host"] = makePlayer({ id: "p_host", nickname: "מארח", isHost: true });
    room.players["p_bot"] = makePlayer({ id: "p_bot", nickname: "יעל (בוט)", isBot: true });

    const onUpdateSettings = vi.fn((patch: Partial<RoomState["settings"]>) => {
      room.settings = { ...room.settings, ...patch };
      lobby.patch(room, "ready");
    });

    const lobby = createLobbyScreen(
      room,
      "host",
      "p_host",
      "ready",
      "https://namesis.app/",
      "מארח",
      {
        onUpdateSettings,
        onToggleHostPlays: vi.fn(),
        onHostNicknameChange: vi.fn(),
        onAddBot: vi.fn(),
        onKickPlayer: vi.fn(),
        onStartGame: vi.fn(),
        onNotify: vi.fn(),
      },
    );
    root.replaceChildren(lobby.element);

    const modeButtons = Array.from(
      root.querySelectorAll<HTMLButtonElement>("#mode-selector-group button[data-constraint-mode]"),
    );
    expect(modeButtons.map((b) => b.dataset["constraintMode"])).toEqual([
      "classic",
      "spicy",
      "none",
      "custom",
    ]);
    expect(root.querySelector<HTMLElement>("#custom-rule-pool-drawer")?.hidden).toBe(true);

    for (const btn of modeButtons) {
      expect(btn.className).toContain("min-h-[44px]");
    }

    const classicBtn = root.querySelector<HTMLButtonElement>("#btn-mode-classic")!;
    const spicyBtn = root.querySelector<HTMLButtonElement>("#btn-mode-spicy")!;
    const noneBtn = root.querySelector<HTMLButtonElement>("#btn-mode-none")!;
    const previewBox = root.querySelector<HTMLElement>("#mode-preview-box")!;
    const previewTier = root.querySelector<HTMLElement>("#mode-preview-tier")!;
    const previewText = root.querySelector<HTMLElement>("#mode-preview-text")!;

    // Default state: classic active
    expect(classicBtn.getAttribute("aria-pressed")).toBe("true");
    expect(classicBtn.className).toContain("bg-amber-400");
    expect(spicyBtn.getAttribute("aria-pressed")).toBe("false");
    expect(noneBtn.getAttribute("aria-pressed")).toBe("false");
    expect(previewBox.getAttribute("dir")).toBe("rtl");
    expect(previewTier.textContent).toContain("קלאסי");
    expect(previewText.textContent).toContain("סיבוב 1 פתוח");

    // Capture #player-list <li> identity and focus #inp-host-nick before patching mode
    const initialListItems = Array.from(root.querySelectorAll("#player-list > li"));
    expect(initialListItems.length).toBe(2);
    const hostNickInput = root.querySelector<HTMLInputElement>("#inp-host-nick")!;
    hostNickInput.focus();
    expect(document.activeElement).toBe(hostNickInput);

    // Click Spicy preset
    spicyBtn.click();
    expect(onUpdateSettings).toHaveBeenCalledWith({ constraintMode: "spicy" });
    expect(spicyBtn.getAttribute("aria-pressed")).toBe("true");
    expect(spicyBtn.className).toContain("bg-amber-400");
    expect(classicBtn.getAttribute("aria-pressed")).toBe("false");
    expect(noneBtn.getAttribute("aria-pressed")).toBe("false");
    expect(previewTier.textContent).toContain("חריף");
    expect(previewText.textContent).toContain("מהסיבוב הראשון");

    // #player-list nodes must NOT be re-rendered and #inp-host-nick must remain focused
    const afterSpicyItems = Array.from(root.querySelectorAll("#player-list > li"));
    expect(afterSpicyItems[0]).toBe(initialListItems[0]);
    expect(afterSpicyItems[1]).toBe(initialListItems[1]);
    expect(document.activeElement).toBe(hostNickInput);

    // Click Open (none) preset
    noneBtn.click();
    expect(onUpdateSettings).toHaveBeenCalledWith({ constraintMode: "none" });
    expect(noneBtn.getAttribute("aria-pressed")).toBe("true");
    expect(noneBtn.className).toContain("bg-amber-400");
    expect(spicyBtn.getAttribute("aria-pressed")).toBe("false");
    expect(classicBtn.getAttribute("aria-pressed")).toBe("false");
    expect(previewTier.textContent).toContain("ללא אילוצים");
    expect(previewText.textContent).toContain("משחק חופשי");

    const afterNoneItems = Array.from(root.querySelectorAll("#player-list > li"));
    expect(afterNoneItems[0]).toBe(initialListItems[0]);
    expect(afterNoneItems[1]).toBe(initialListItems[1]);
    expect(document.activeElement).toBe(hostNickInput);

    lobby.dispose();
  });

  it("renders guest mode badge in playerSettingsSummary and updates live on patch", () => {
    const room = createRoomState("MODEG", { hostPlays: false });
    room.players["p_guest"] = makePlayer({ id: "p_guest", nickname: "נועה" });

    const lobby = createLobbyScreen(
      room,
      "player",
      "p_guest",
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
    root.replaceChildren(lobby.element);

    // Guest does not see host mode buttons
    expect(root.querySelector("#mode-selector-group")).toBeNull();

    // Default classic badge next to rounds & timer pills
    const getBadge = () => root.querySelector<HTMLElement>('[data-guest-mode-badge="true"]');
    expect(getBadge()?.dataset["constraintMode"]).toBe("classic");
    expect(getBadge()?.textContent).toBe("מצב קלאסי");
    expect(root.textContent).toContain("5 סיבובים");
    expect(root.textContent).toContain("30 שניות לסיבוב");

    // Host switches to spicy -> SYNC_ROOM patch updates guest pill live
    room.settings = { ...room.settings, constraintMode: "spicy" };
    lobby.patch(room, "ready");
    expect(getBadge()?.dataset["constraintMode"]).toBe("spicy");
    expect(getBadge()?.textContent).toBe("מצב חריף 🌶️");

    // Host switches to open (none) -> SYNC_ROOM patch updates guest pill live
    room.settings = { ...room.settings, constraintMode: "none" };
    lobby.patch(room, "ready");
    expect(getBadge()?.dataset["constraintMode"]).toBe("none");
    expect(getBadge()?.textContent).toBe("מצב פתוח");

    lobby.dispose();
  });

  it("applies spicy and none presets from lobby through round 1 constraint selection", async () => {
    vi.useFakeTimers();
    const { createHostTransport } = await import("@/network");
    const hostTransportMock = vi.mocked(createHostTransport);
    hostTransportMock.mockClear();

    // Case 1: Host selects Spicy in lobby and launches round 1 -> non-"none" constraint immediately
    const disposeSpicy = mountNamesisApp(root);
    root.querySelector<HTMLButtonElement>("#btn-create-room")!.click();
    root.querySelector<HTMLButtonElement>("#btn-add-3-bots")!.click();

    const spicyBtn = root.querySelector<HTMLButtonElement>("#btn-mode-spicy")!;
    spicyBtn.click();
    expect(spicyBtn.getAttribute("aria-pressed")).toBe("true");

    const transportSpicy = hostTransportMock.mock.results[0]?.value as {
      broadcast: ReturnType<typeof vi.fn>;
    };
    const roomBroadcastOnToggle = transportSpicy.broadcast.mock.calls.at(-1)?.[0] as RoomState;
    expect(roomBroadcastOnToggle.settings.constraintMode).toBe("spicy");

    root.querySelector<HTMLButtonElement>("#btn-start-game")!.click();
    const spicyStartRoom = transportSpicy.broadcast.mock.calls.at(-1)?.[0] as RoomState;
    expect(spicyStartRoom.round).toBe(1);
    expect(spicyStartRoom.constraint).not.toBe("none");
    disposeSpicy();

    // Case 2: Host selects Open (none) in lobby and launches round 1 -> "none" constraint
    hostTransportMock.mockClear();
    const disposeNone = mountNamesisApp(root);
    root.querySelector<HTMLButtonElement>("#btn-create-room")!.click();
    root.querySelector<HTMLButtonElement>("#btn-add-3-bots")!.click();

    const noneBtn = root.querySelector<HTMLButtonElement>("#btn-mode-none")!;
    noneBtn.click();
    expect(noneBtn.getAttribute("aria-pressed")).toBe("true");

    root.querySelector<HTMLButtonElement>("#btn-start-game")!.click();
    const transportNone = hostTransportMock.mock.results[0]?.value as {
      broadcast: ReturnType<typeof vi.fn>;
    };
    const noneStartRoom = transportNone.broadcast.mock.calls.at(-1)?.[0] as RoomState;
    expect(noneStartRoom.round).toBe(1);
    expect(noneStartRoom.settings.constraintMode).toBe("none");
    expect(noneStartRoom.constraint).toBe("none");
    disposeNone();
  });

  it("preserves custom mode in resolveLobbyMode and normalizes customConstraintPool", () => {
    expect(resolveLobbyMode("classic")).toBe("classic");
    expect(resolveLobbyMode("spicy")).toBe("spicy");
    expect(resolveLobbyMode("none")).toBe("none");
    expect(resolveLobbyMode("custom")).toBe("custom");

    expect(
      normalizeCustomConstraintPool([
        "none",
        "starts_alef",
        "starts_alef",
        "unknown_rule",
        "no_yod_vav",
      ]),
    ).toEqual(["starts_alef", "no_yod_vav"]);
    expect(normalizeCustomConstraintPool(undefined)).toEqual([]);
  });

  it("opens grouped 17-rule checklist drawer in custom mode, supports presets, toggles, and empty-pool guardrails", () => {
    const room = createRoomState("CUSTL", { hostPlays: true });
    room.players["p_host"] = makePlayer({ id: "p_host", nickname: "מארח", isHost: true });
    room.players["p_bot"] = makePlayer({ id: "p_bot", nickname: "יעל (בוט)", isBot: true });

    const onUpdateSettings = vi.fn((patch: Partial<RoomState["settings"]>) => {
      room.settings = { ...room.settings, ...patch };
      lobby.patch(room, "ready");
    });

    const lobby = createLobbyScreen(
      room,
      "host",
      "p_host",
      "ready",
      "https://namesis.app/",
      "מארח",
      {
        onUpdateSettings,
        onToggleHostPlays: vi.fn(),
        onHostNicknameChange: vi.fn(),
        onAddBot: vi.fn(),
        onKickPlayer: vi.fn(),
        onStartGame: vi.fn(),
        onNotify: vi.fn(),
      },
    );
    root.replaceChildren(lobby.element);

    const drawer = root.querySelector<HTMLElement>("#custom-rule-pool-drawer")!;
    const previewBox = root.querySelector<HTMLElement>("#mode-preview-box")!;
    const customBtn = root.querySelector<HTMLButtonElement>("#btn-mode-custom")!;
    const classicBtn = root.querySelector<HTMLButtonElement>("#btn-mode-classic")!;
    const countBadge = root.querySelector<HTMLElement>("#custom-pool-count-badge")!;
    const guardrail = root.querySelector<HTMLElement>("#custom-pool-guardrail")!;
    const startBtn = root.querySelector<HTMLButtonElement>("#btn-start-game")!;

    expect(drawer.hidden).toBe(true);
    expect(drawer.getAttribute("role")).toBe("group");
    expect(drawer.getAttribute("aria-labelledby")).toBe("custom-rule-pool-title");
    expect(drawer.querySelector("#custom-rule-pool-title")?.textContent).toBe("בחירת חוקים פעילים");
    expect(previewBox.hidden).toBe(false);
    expect(customBtn.getAttribute("aria-controls")).toBe("custom-rule-pool-drawer");
    expect(customBtn.getAttribute("aria-expanded")).toBe("false");
    expect(guardrail.getAttribute("role")).toBeNull();
    expect(guardrail.getAttribute("aria-live")).toBeNull();
    expect(guardrail.getAttribute("aria-atomic")).toBeNull();

    // All three Custom Mode preset buttons meet the 44px minimum touch-target height
    for (const presetId of [
      "#btn-custom-preset-all",
      "#btn-custom-preset-classic",
      "#btn-custom-preset-spicy",
    ]) {
      const presetBtn = root.querySelector<HTMLButtonElement>(presetId);
      expect(presetBtn).not.toBeNull();
      expect(presetBtn?.className).toContain("min-h-[44px]");
      expect(presetBtn?.className).not.toContain("min-h-[36px]");
    }

    // Click Custom mode -> drawer expands with all 17 active rules (10 classic + 7 spicy)
    customBtn.click();
    expect(customBtn.getAttribute("aria-pressed")).toBe("true");
    expect(customBtn.getAttribute("aria-expanded")).toBe("true");
    expect(drawer.hidden).toBe(false);
    expect(previewBox.hidden).toBe(true);
    expect(countBadge.textContent).toBe("17 מתוך 17 נבחרו");

    const ruleFieldsets = Array.from(drawer.querySelectorAll<HTMLFieldSetElement>("fieldset"));
    expect(ruleFieldsets).toHaveLength(2);
    expect(ruleFieldsets.map((fs) => fs.querySelector("legend")?.textContent)).toEqual([
      "קלאסי",
      "חריף 🌶️",
    ]);
    expect(ruleFieldsets[0]?.querySelectorAll('input[type="checkbox"]')).toHaveLength(10);
    expect(ruleFieldsets[1]?.querySelectorAll('input[type="checkbox"]')).toHaveLength(7);
    expect(
      ruleFieldsets.flatMap((fs) =>
        Array.from(fs.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')),
      ),
    ).toHaveLength(17);

    const classicCheckboxes = drawer.querySelectorAll<HTMLInputElement>(
      'input[type="checkbox"][data-custom-rule-tier="classic"]',
    );
    const spicyCheckboxes = drawer.querySelectorAll<HTMLInputElement>(
      'input[type="checkbox"][data-custom-rule-tier="spicy"]',
    );
    expect(classicCheckboxes).toHaveLength(10);
    expect(spicyCheckboxes).toHaveLength(7);

    // Every active rule's Hebrew label and description is rendered
    for (const rule of ROUND_CONSTRAINTS.filter((c) => c.id !== "none")) {
      expect(drawer.textContent).toContain(rule.label);
      expect(drawer.textContent).toContain(rule.description);
    }

    // Quick-preset chips: Classic (10), Spicy (7), All (17)
    const ilClassicIds = getClassicActiveConstraintIds("IL");
    const ilSpicyIds = getSpicyActiveConstraintIds("IL");
    const ilAllIds = getAllActiveConstraintIds("IL");

    root.querySelector<HTMLButtonElement>("#btn-custom-preset-classic")!.click();
    expect(room.settings.customConstraintPool).toEqual([...ilClassicIds]);
    expect(room.settings.customConstraintId).toBe(ilClassicIds[0]);
    expect(countBadge.textContent).toBe("10 מתוך 17 נבחרו");

    root.querySelector<HTMLButtonElement>("#btn-custom-preset-spicy")!.click();
    expect(room.settings.customConstraintPool).toEqual([...ilSpicyIds]);
    expect(room.settings.customConstraintId).toBe(ilSpicyIds[0]);
    expect(countBadge.textContent).toBe("7 מתוך 17 נבחרו");

    root.querySelector<HTMLButtonElement>("#btn-custom-preset-all")!.click();
    expect(room.settings.customConstraintPool).toEqual([...ilAllIds]);
    expect(countBadge.textContent).toBe("17 מתוך 17 נבחרו");

    // Individual toggle preserves focus and updates pool
    const startsAlefCheckbox = root.querySelector<HTMLInputElement>("#custom-rule-starts_alef")!;
    startsAlefCheckbox.focus();
    startsAlefCheckbox.checked = false;
    startsAlefCheckbox.dispatchEvent(new Event("change", { bubbles: true }));
    expect(room.settings.customConstraintPool).toHaveLength(16);
    expect(room.settings.customConstraintPool).not.toContain("starts_alef");
    expect(document.activeElement).toBe(startsAlefCheckbox);

    // Guardrail: unchecking the last remaining rule is blocked and shows inline notice
    room.settings = {
      ...room.settings,
      constraintMode: "custom",
      customConstraintPool: ["unisex"],
      customConstraintId: "unisex",
    };
    lobby.patch(room, "ready");
    expect(countBadge.textContent).toBe("1 מתוך 17 נבחרו");
    expect(guardrail.hidden).toBe(true);

    const unmountAnnouncer = mountAnnouncerScope(root, "root");
    const unisexCheckbox = root.querySelector<HTMLInputElement>("#custom-rule-unisex")!;
    onUpdateSettings.mockClear();
    unisexCheckbox.checked = false;
    unisexCheckbox.dispatchEvent(new Event("change", { bubbles: true }));
    expect(unisexCheckbox.checked).toBe(true);
    expect(onUpdateSettings).not.toHaveBeenCalled();
    expect(guardrail.hidden).toBe(false);
    expect(room.settings.customConstraintPool).toEqual(["unisex"]);
    const guardrailPoliteText = Array.from(
      root.querySelectorAll<HTMLElement>('[data-namesis-live-region="polite"]'),
    )
      .map((node) => node.textContent)
      .join("");
    expect(guardrailPoliteText).toContain("חובה להשאיר לפחות חוק אחד פעיל במצב מותאם אישית");
    unmountAnnouncer();

    // Externally empty custom pool disables Start button and shows guardrail
    room.settings = {
      ...room.settings,
      constraintMode: "custom",
      customConstraintPool: [],
      customConstraintId: "none",
    };
    lobby.patch(room, "ready");
    expect(startBtn.disabled).toBe(true);
    expect(guardrail.hidden).toBe(false);

    // Switching back to Classic collapses the drawer and updates aria-expanded
    classicBtn.click();
    expect(drawer.hidden).toBe(true);
    expect(customBtn.getAttribute("aria-expanded")).toBe("false");
    expect(previewBox.hidden).toBe(false);

    lobby.dispose();
  });

  it("initializes #btn-mode-custom with aria-expanded='true' and aria-controls when loading in Custom Mode", () => {
    const room = createRoomState("CUST0", {
      constraintMode: "custom",
      customConstraintId: "unisex",
      customConstraintPool: ["unisex", "starts_alef"],
    });
    const lobby = createLobbyScreen(
      room,
      "host",
      "p_host",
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
    root.replaceChildren(lobby.element);

    const customBtn = root.querySelector<HTMLButtonElement>("#btn-mode-custom")!;
    const drawer = root.querySelector<HTMLElement>("#custom-rule-pool-drawer")!;
    expect(customBtn.getAttribute("aria-controls")).toBe("custom-rule-pool-drawer");
    expect(customBtn.getAttribute("aria-expanded")).toBe("true");
    expect(customBtn.getAttribute("aria-pressed")).toBe("true");
    expect(drawer.hidden).toBe(false);

    lobby.dispose();
  });

  it("renders custom mode badge with rule count and active rules summary in guest lobby", () => {
    const room = createRoomState("CUSTG", {
      constraintMode: "custom",
      customConstraintId: "starts_alef",
      customConstraintPool: [
        "starts_alef",
        "starts_yod",
        "short_3",
        "unisex",
        "no_repeated_letters",
        "no_yod_vav",
      ],
    });
    room.players["p_guest"] = makePlayer({ id: "p_guest", nickname: "נועה" });

    const lobby = createLobbyScreen(
      room,
      "player",
      "p_guest",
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
    root.replaceChildren(lobby.element);

    const getBadge = () => root.querySelector<HTMLElement>('[data-guest-mode-badge="true"]');
    expect(getBadge()?.dataset["constraintMode"]).toBe("custom");
    expect(getBadge()?.dataset["customRuleCount"]).toBe("6");
    expect(getBadge()?.textContent).toBe("מותאם אישית (6 חוקים)");
    expect(root.querySelector("#guest-custom-rules-summary")?.textContent).toContain(
      "מתחיל באות א׳",
    );

    // Live patch with single rule uses singular Hebrew count
    room.settings = {
      ...room.settings,
      constraintMode: "custom",
      customConstraintPool: ["unisex"],
      customConstraintId: "unisex",
    };
    lobby.patch(room, "ready");
    expect(getBadge()?.textContent).toBe("מותאם אישית (חוק אחד)");

    lobby.dispose();
  });

  it("preserves custom mode and customConstraintPool across solo-to-multiplayer transition and starts round 1 from pool", async () => {
    vi.useFakeTimers();
    const { createHostTransport } = await import("@/network");
    const hostTransportMock = vi.mocked(createHostTransport);
    hostTransportMock.mockClear();

    const disposeApp = mountNamesisApp(root);
    root.querySelector<HTMLButtonElement>("#btn-solo-quick-play")!.click();

    // Select custom mode and choose Spicy preset (7 rules) in solo lobby
    root.querySelector<HTMLButtonElement>("#btn-mode-custom")!.click();
    root.querySelector<HTMLButtonElement>("#btn-custom-preset-spicy")!.click();
    expect(root.querySelector("#custom-pool-count-badge")?.textContent).toBe("7 מתוך 17 נבחרו");

    // Switch from solo lobby to multiplayer party lobby
    root.querySelector<HTMLButtonElement>("#btn-switch-to-party")!.click();
    expect(root.querySelector("#btn-mode-custom")?.getAttribute("aria-pressed")).toBe("true");
    expect(root.querySelector<HTMLElement>("#custom-rule-pool-drawer")?.hidden).toBe(false);
    expect(root.querySelector("#custom-pool-count-badge")?.textContent).toBe("7 מתוך 17 נבחרו");

    // Add bots and start match -> round 1 constraint comes strictly from the 7 Spicy rules
    root.querySelector<HTMLButtonElement>("#btn-add-3-bots")!.click();
    root.querySelector<HTMLButtonElement>("#btn-start-game")!.click();

    const transport = hostTransportMock.mock.results.at(-1)?.value as {
      broadcast: ReturnType<typeof vi.fn>;
    };
    const startedRoom = transport.broadcast.mock.calls.at(-1)?.[0] as RoomState;
    const ilSpicyIds = getSpicyActiveConstraintIds("IL");
    expect(startedRoom.settings.constraintMode).toBe("custom");
    expect(startedRoom.settings.customConstraintPool).toEqual([...ilSpicyIds]);
    expect(ilSpicyIds).toContain(startedRoom.constraint);

    disposeApp();
  });
});

describe("Host Session Persistence & Resume", () => {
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
    vi.useRealTimers();
    window.history.replaceState({}, "", "/");
    localStorage.clear();
    sessionStorage.clear();
  });

  it("displays Resume Hosted Room banner on reload across phases, hides it on ?room= deep link, and prunes corrupted records", () => {
    const now = Date.now();
    for (const phase of ["lobby", "countdown", "input", "results"] as const) {
      const savedRoom = createRoomState("HST12", { hostPlays: true });
      savedRoom.phase = phase;
      savedRoom.round = 2;
      savedRoom.players["host_HST12"] = makePlayer({
        id: "host_HST12",
        nickname: "דני",
        isHost: true,
        score: 100,
      });
      savedRoom.players["p_guest"] = makePlayer({
        id: "p_guest",
        nickname: "יעל",
        score: 70,
      });

      saveHostSession({
        roomCode: "HST12",
        relayHostToken: "tok_phase_test",
        hostNickname: "דני",
        localPlayerId: "host_HST12",
        room: savedRoom,
        savedAt: now,
      });

      const dispose = mountNamesisApp(root);
      const banner = root.querySelector("#resume-host-session-banner");
      expect(banner).not.toBeNull();
      expect(banner?.textContent).toContain("HST12");
      const dismissHostBtn = root.querySelector<HTMLButtonElement>("#btn-dismiss-resume-host");
      expect(dismissHostBtn).not.toBeNull();
      expect(dismissHostBtn?.textContent?.trim()).toBe("התעלם");
      expect(dismissHostBtn?.getAttribute("aria-label")).toBe("התעלם מהמשך אירוח החדר");
      expect(
        dismissHostBtn
          ?.getAttribute("aria-label")
          ?.startsWith(dismissHostBtn.textContent?.trim() ?? ""),
      ).toBe(true);
      dispose();
    }

    // Hidden when guest ?room= deep link is active
    window.history.replaceState({}, "", "/?room=ABCDE");
    const disposeDeep = mountNamesisApp(root);
    expect(root.querySelector("#resume-host-session-banner")).toBeNull();
    disposeDeep();
    window.history.replaceState({}, "", "/");

    // Corrupted record is automatically deleted without throwing
    clearHostSession();
    localStorage.setItem(HOST_SESSION_STORAGE_KEY, "{corrupted-json");
    const disposeCorrupt = mountNamesisApp(root);
    expect(root.querySelector("#resume-host-session-banner")).toBeNull();
    expect(localStorage.getItem(HOST_SESSION_STORAGE_KEY)).toBeNull();
    disposeCorrupt();
  });

  it("resumes host room in input phase, passes relayHostToken, marks remote humans disconnected until REJOIN, restarts timer & bots, and clears on exit", async () => {
    vi.useFakeTimers();
    const baseNow = 1_700_000_000_000;
    vi.setSystemTime(baseNow);

    type HostCbs = Parameters<typeof createHostTransport>[0];
    let capturedHostCbs: HostCbs | null = null;
    const startSpy = vi.fn();

    vi.mocked(createHostTransport).mockImplementationOnce((cbs) => {
      capturedHostCbs = cbs;
      return {
        get status() {
          return "ready" as const;
        },
        get roomCode() {
          return "RSM88";
        },
        get relayHostToken() {
          return "tok_saved_88";
        },
        get relayPlayerSenders() {
          return {};
        },
        get playerReconnectTokens() {
          return {};
        },
        start(code: string, persistedToken?: string) {
          startSpy(code, persistedToken);
          cbs.onPeerStatusChange("ready", code);
        },
        reconnect: vi.fn(),
        broadcast: vi.fn(),
        kickPeer: vi.fn(),
        dispose: vi.fn(),
      };
    });

    const savedRoom = createRoomState("RSM88", {
      hostPlays: true,
      roundDurationSec: 30,
    });
    savedRoom.phase = "input";
    savedRoom.round = 2;
    savedRoom.roundToken = 2;
    savedRoom.roundEndsAt = baseNow + 15_000;
    savedRoom.roundRemainingMs = 15_000;
    savedRoom.players["host_RSM88"] = makePlayer({
      id: "host_RSM88",
      nickname: "אביב",
      isHost: true,
      score: 120,
    });
    savedRoom.players["p_remote"] = makePlayer({
      id: "p_remote",
      nickname: "יעל",
      score: 95,
      connected: true,
    });
    savedRoom.players["bot_1"] = makePlayer({
      id: "bot_1",
      nickname: "בוט-אלון",
      isBot: true,
      score: 50,
      connected: true,
    });

    saveHostSession({
      roomCode: "RSM88",
      relayHostToken: "tok_saved_88",
      hostNickname: "אביב",
      localPlayerId: "host_RSM88",
      room: savedRoom,
      savedAt: baseNow,
    });

    const dispose = mountNamesisApp(root);
    const resumeBtn = root.querySelector<HTMLButtonElement>("#btn-resume-host-session");
    expect(resumeBtn).not.toBeNull();
    resumeBtn!.click();

    // HostTransport.start receives original room code + persisted relayHostToken
    expect(startSpy).toHaveBeenCalledWith("RSM88", "tok_saved_88");

    // Input screen mounted with restored timer (~15s) and original scores preserved
    expect(root.querySelector("#timer-seconds")?.textContent).toBe("15");
    const persistedAfterResume = loadHostSession();
    expect(persistedAfterResume?.room.players["p_remote"]?.connected).toBe(false);
    expect(persistedAfterResume?.room.players["p_remote"]?.score).toBe(95);
    expect(persistedAfterResume?.room.players["host_RSM88"]?.score).toBe(120);

    // Remote player reconnects via REJOIN and keeps their exact seat & score
    expect(capturedHostCbs).not.toBeNull();
    const joinDecision = capturedHostCbs!.onClientJoin("p_remote", "יעל", true);
    expect(joinDecision.accepted).toBe(true);
    expect(loadHostSession()?.room.players["p_remote"]?.connected).toBe(true);
    expect(loadHostSession()?.room.players["p_remote"]?.score).toBe(95);

    // Timer ticks down and bot submits during the resumed input phase
    await vi.advanceTimersByTimeAsync(3200);
    expect(Number(root.querySelector("#timer-seconds")?.textContent)).toBeLessThan(15);

    await vi.advanceTimersByTimeAsync(11_000);
    expect(loadHostSession()?.room.submittedPlayerIds).toContain("bot_1");

    // Confirming exit from header back button clears the saved host session
    const exitBtn = root.querySelector<HTMLButtonElement>("#btn-exit-room")!;
    expect(exitBtn.hidden).toBe(false);
    exitBtn.click();

    const confirmExitBtn = root.querySelector<HTMLButtonElement>("#btn-confirm-exit")!;
    expect(confirmExitBtn).not.toBeNull();
    confirmExitBtn.click();

    expect(loadHostSession()).toBeNull();
    expect(root.querySelector("#resume-host-session-banner")).toBeNull();

    dispose();
    vi.useRealTimers();
  });

  it("clears saved host session when returning home from podium", () => {
    const now = Date.now();
    const savedRoom = createRoomState("PDM01", { hostPlays: true });
    savedRoom.phase = "podium";
    savedRoom.round = savedRoom.settings.roundsCount;
    savedRoom.players["host_PDM01"] = makePlayer({
      id: "host_PDM01",
      nickname: "אביב",
      isHost: true,
      score: 300,
    });
    savedRoom.players["bot_1"] = makePlayer({
      id: "bot_1",
      nickname: "בוט-נועה",
      isBot: true,
      score: 150,
    });

    saveHostSession({
      roomCode: "PDM01",
      relayHostToken: "tok_podium_1",
      hostNickname: "אביב",
      localPlayerId: "host_PDM01",
      room: savedRoom,
      savedAt: now,
    });

    const dispose = mountNamesisApp(root);
    root.querySelector<HTMLButtonElement>("#btn-resume-host-session")!.click();

    const returnHomeBtn = root.querySelector<HTMLButtonElement>("#btn-podium-home");
    expect(returnHomeBtn).not.toBeNull();
    returnHomeBtn!.click();

    // Party host podium exit now requires confirmation before clearing the saved session
    expect(root.querySelector("#modal-exit-confirm")).not.toBeNull();
    expect(loadHostSession()).not.toBeNull();
    root.querySelector<HTMLButtonElement>("#btn-confirm-exit")!.click();

    expect(loadHostSession()).toBeNull();
    expect(root.querySelector("#resume-host-session-banner")).toBeNull();
    dispose();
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

    // Generic form error (timeout / host rejection) announces via banner with inline recovery actions without marking inputs invalid
    homeView.updateJoinStatus(false, "ההצטרפות לחדר נדחתה", "form");
    expect(banner.hidden).toBe(false);
    expect(banner.querySelector<HTMLElement>("#home-error-text")?.textContent).toBe(
      "ההצטרפות לחדר נדחתה",
    );
    expect(banner.querySelector<HTMLElement>("#home-error-recovery-actions")).not.toBeNull();
    expect(roomInput.getAttribute("aria-invalid")).toBeNull();
    expect(roomInput.getAttribute("aria-describedby")).toBeNull();
    expect(nickInput.getAttribute("aria-invalid")).toBeNull();
    expect(nickInput.getAttribute("aria-describedby")).toBeNull();
  });

  it("links #live-constraint-feedback and #submit-error-msg to #inp-guess, preserves unrelated tokens, returns focus, and clears error on edit or valid submit", () => {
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

    // #inp-guess starts wired to #live-constraint-feedback
    expect(guessInput.getAttribute("aria-describedby")).toBe("live-constraint-feedback");

    // Attach an unrelated describedby token alongside live-constraint-feedback to verify preservation
    guessInput.setAttribute("aria-describedby", "live-constraint-feedback custom-helper");

    // Submit invalid empty guess while focus is on submit button
    submitBtn.focus();
    guessInput.value = "   ";
    form.dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));

    expect(onSubmitGuess).not.toHaveBeenCalled();
    expect(errorMsg.hidden).toBe(false);
    expect(guessInput.getAttribute("aria-invalid")).toBe("true");
    expect(guessInput.getAttribute("aria-describedby")).toBe(
      "live-constraint-feedback custom-helper submit-error-msg",
    );
    expect(document.activeElement).toBe(guessInput);

    // Editing #inp-guess clears error and removes only submit-error-msg while preserving live-constraint-feedback and custom-helper
    guessInput.value = "עת";
    guessInput.dispatchEvent(new Event("input", { bubbles: true }));
    expect(errorMsg.hidden).toBe(true);
    expect(errorMsg.textContent).toBe("");
    expect(guessInput.getAttribute("aria-invalid")).toBeNull();
    expect(guessInput.getAttribute("aria-describedby")).toBe(
      "live-constraint-feedback custom-helper",
    );
    expect(root.querySelector("#live-validation-pill")).toBeNull();

    // Reset to default live-constraint-feedback token and verify merge + cleanup on valid submit
    guessInput.setAttribute("aria-describedby", "live-constraint-feedback");
    guessInput.value = "David123";
    form.dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));
    expect(guessInput.getAttribute("aria-invalid")).toBe("true");
    expect(guessInput.getAttribute("aria-describedby")).toBe(
      "live-constraint-feedback submit-error-msg",
    );

    // Valid submit without intermediate input event clears aria-invalid and submit-error-msg while keeping live-constraint-feedback
    guessInput.value = "עתליה";
    form.dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));
    expect(onSubmitGuess).toHaveBeenCalledWith("עתליה");
    expect(guessInput.getAttribute("aria-invalid")).toBeNull();
    expect(guessInput.getAttribute("aria-describedby")).toBe("live-constraint-feedback");
  });
});

describe("Host Pause, Resume, and +15s Timer Extension", () => {
  let root: HTMLElement;

  beforeEach(() => {
    window.history.replaceState({}, "", "/");
    localStorage.clear();
    sessionStorage.clear();
    root = document.createElement("div");
    root.id = "app";
    document.body.appendChild(root);
  });

  afterEach(() => {
    vi.useRealTimers();
    root.remove();
    window.history.replaceState({}, "", "/");
    localStorage.clear();
    sessionStorage.clear();
  });

  it("pauses and resumes host input round without losing draft text, blocks bots/auto-finalize/SUBMIT_GUESS while paused, and finishes bots after resume", () => {
    vi.useFakeTimers();

    type HostCbs = Parameters<typeof createHostTransport>[0];
    let capturedHostCbs: HostCbs | null = null;
    const broadcasts: RoomState[] = [];

    vi.mocked(createHostTransport).mockImplementationOnce((cbs) => {
      capturedHostCbs = cbs;
      return {
        get roomCode() {
          return "PAUSE";
        },
        get status() {
          return "ready" as const;
        },
        get relayHostToken() {
          return "host-token";
        },
        get relayPlayerSenders() {
          return {};
        },
        get playerReconnectTokens() {
          return {};
        },
        start: vi.fn(),
        reconnect: vi.fn(),
        broadcast: vi.fn((roomSnapshot: RoomState) => {
          broadcasts.push(structuredClone(roomSnapshot));
        }),
        kickPeer: vi.fn(),
        dispose: vi.fn(),
      };
    });

    const cleanup = mountNamesisApp(root);

    // Create host party room, enable hostPlays, add 1 bot and 1 remote player
    root.querySelector<HTMLButtonElement>("#btn-create-room")!.click();
    root.querySelector<HTMLButtonElement>("#btn-toggle-host-plays")!.click();
    root.querySelector<HTMLButtonElement>("#btn-add-bot")!.click();

    expect(capturedHostCbs).not.toBeNull();
    const joinRes = capturedHostCbs!.onClientJoin("p_remote", "נועה", false);
    expect(joinRes.accepted).toBe(true);

    // Start round -> 3s countdown -> input phase (30s)
    root.querySelector<HTMLButtonElement>("#btn-start-game")!.click();
    vi.advanceTimersByTime(3100);

    const guessInput = root.querySelector<HTMLInputElement>("#inp-guess")!;
    const submitBtn = root.querySelector<HTMLButtonElement>("#btn-submit-guess")!;
    const pauseBtn = root.querySelector<HTMLButtonElement>("#btn-toggle-pause")!;
    const pausedBanner = root.querySelector<HTMLElement>("#paused-banner")!;

    expect(guessInput).not.toBeNull();
    expect(pauseBtn).not.toBeNull();
    expect(pauseBtn.className).toContain("min-h-[44px]");
    expect(pausedBanner.hidden).toBe(true);

    // Type a draft and let 2s elapse
    guessInput.value = "עתל";
    guessInput.dispatchEvent(new Event("input", { bubbles: true }));
    vi.advanceTimersByTime(2000);
    const secsBeforePause = Number(root.querySelector("#timer-seconds")!.textContent);
    expect(secsBeforePause).toBeLessThanOrEqual(29);
    expect(secsBeforePause).toBeGreaterThanOrEqual(27);

    // Pause the round
    pauseBtn.click();

    const pausedBroadcast = broadcasts[broadcasts.length - 1]!;
    expect(pausedBroadcast.isPaused).toBe(true);
    expect(pausedBroadcast.roundEndsAt).toBeNull();
    expect(pausedBroadcast.roundRemainingMs).toBeGreaterThan(25_000);

    expect(pausedBanner.hidden).toBe(false);
    expect(pauseBtn.getAttribute("aria-pressed")).toBeNull();
    expect(pauseBtn.textContent).toContain("המשך סיבוב");
    expect(root.querySelector<HTMLInputElement>("#inp-guess")).toBe(guessInput);
    expect(guessInput.value).toBe("עתל");
    expect(guessInput.disabled).toBe(true);
    expect(submitBtn.disabled).toBe(true);

    // Reject incoming remote SUBMIT_GUESS while paused
    capturedHostCbs!.onClientSubmit("p_remote", 1, "אחיתופל");
    expect(root.querySelector("#submitted-counter")!.textContent).toContain("הוגשו 0");

    // Advance 60s while paused: timer must stay frozen, bots must not submit, round must not finalize
    const frozenText = root.querySelector("#timer-seconds")!.textContent;
    vi.advanceTimersByTime(60_000);
    expect(root.querySelector("#timer-seconds")!.textContent).toBe(frozenText);
    expect(root.querySelector("#submitted-counter")!.textContent).toContain("הוגשו 0");
    expect(root.querySelector("#inp-guess")).toBe(guessInput);

    // Resume the round
    pauseBtn.click();

    const resumedBroadcast = broadcasts[broadcasts.length - 1]!;
    expect(resumedBroadcast.isPaused).toBe(false);
    expect(typeof resumedBroadcast.roundEndsAt).toBe("number");
    expect(pausedBanner.hidden).toBe(true);
    expect(pauseBtn.getAttribute("aria-pressed")).toBeNull();
    expect(pauseBtn.textContent).toContain("השהה סיבוב");
    expect(root.querySelector<HTMLInputElement>("#inp-guess")).toBe(guessInput);
    expect(guessInput.value).toBe("עתל");
    expect(guessInput.disabled).toBe(false);
    expect(submitBtn.disabled).toBe(false);

    // After resuming, timer ticks down and bot eventually submits
    vi.advanceTimersByTime(25_000);
    expect(Number(root.querySelector("#timer-seconds")!.textContent)).toBeLessThan(
      Number(frozenText) - 10,
    );
    expect(root.querySelector("#submitted-counter")!.textContent).toContain("הוגשו 1");

    cleanup();
  });

  it("extends timer by +15s up to 3 times per round (+45s cap) without destroying #inp-guess and allows finishing a paused round early", async () => {
    vi.useFakeTimers();
    const cleanup = mountNamesisApp(root);

    // Multiplayer host room with host playing + 3 bots
    root.querySelector<HTMLButtonElement>("#btn-create-room")!.click();
    root.querySelector<HTMLButtonElement>("#btn-toggle-host-plays")!.click();
    root.querySelector<HTMLButtonElement>("#btn-add-3-bots")!.click();
    root.querySelector<HTMLButtonElement>("#btn-start-game")!.click();
    vi.advanceTimersByTime(3100);

    const guessInput = root.querySelector<HTMLInputElement>("#inp-guess")!;
    const extendBtn = root.querySelector<HTMLButtonElement>("#btn-extend-timer")!;
    const pauseBtn = root.querySelector<HTMLButtonElement>("#btn-toggle-pause")!;
    const earlyFinishBtn = root.querySelector<HTMLButtonElement>("#btn-finish-round-early")!;

    expect(extendBtn).not.toBeNull();
    expect(extendBtn.className).toContain("min-h-[44px]");
    expect(extendBtn.disabled).toBe(false);
    expect(extendBtn.textContent?.trim()).toBe("15 שנ׳");
    expect(extendBtn.getAttribute("aria-label")).toBe("15 שנ׳ נוספות לסיבוב");
    expect(
      extendBtn.getAttribute("aria-label")?.startsWith(extendBtn.textContent?.trim() ?? ""),
    ).toBe(true);

    guessInput.value = "תמרה";

    // Click +15s three times (30 -> 45 -> 60 -> 75)
    extendBtn.click();
    expect(Number(root.querySelector("#timer-seconds")!.textContent)).toBe(45);
    expect(extendBtn.disabled).toBe(false);

    // Pause, then apply 2nd and 3rd +15s extensions while paused
    pauseBtn.click();
    extendBtn.click();
    expect(Number(root.querySelector("#timer-seconds")!.textContent)).toBe(60);
    expect(extendBtn.disabled).toBe(false);

    extendBtn.click();
    expect(Number(root.querySelector("#timer-seconds")!.textContent)).toBe(75);
    expect(extendBtn.disabled).toBe(true); // Capped at 3 extensions (+45s)

    // 4th click (even if forced) must not add more time
    expect(root.querySelector<HTMLInputElement>("#inp-guess")).toBe(guessInput);
    expect(guessInput.value).toBe("תמרה");

    // End the paused round early via #btn-finish-round-early (two-tap confirm since human hasn't submitted)
    expect(earlyFinishBtn.disabled).toBe(false);
    earlyFinishBtn.click();
    const confirmEarlyBtn = root.querySelector<HTMLButtonElement>(
      "#btn-confirm-finish-round-early",
    )!;
    expect(confirmEarlyBtn).not.toBeNull();
    expect(root.querySelector<HTMLElement>("#early-finish-confirm-bar")!.hidden).toBe(false);
    confirmEarlyBtn.click();
    await vi.advanceTimersByTimeAsync(100);

    // Transitions cleanly to results screen (next-round button present)
    expect(root.querySelector("#btn-next-round")).not.toBeNull();

    cleanup();
  });

  it("synchronizes pause, resume, +15s extension without clamping, and paused reconnect on remote clients", () => {
    vi.useFakeTimers();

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
        get reconnectState() {
          return {
            state: "idle" as const,
            attempt: 0,
            maxAttempts: 3,
            reason: null,
          };
        },
        connect: vi.fn(),
        reconnect: vi.fn(() => true),
        submitGuess: vi.fn(() => Promise.resolve(true)),
        leave: vi.fn(),
        dispose: vi.fn(),
      };
    });

    const cleanup = mountNamesisApp(root);

    const codeInput = root.querySelector<HTMLInputElement>("#inp-room")!;
    const nickInput = root.querySelector<HTMLInputElement>("#inp-nick")!;
    codeInput.value = "SYNC1";
    nickInput.value = "יעל";
    codeInput
      .closest("form")!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));

    expect(capturedCallbacks).not.toBeNull();

    const makeRemoteRoom = (overrides: Partial<RoomState>): RoomState => {
      const r = createRoomState("SYNC1", { hostPlays: false, roundDurationSec: 30 });
      r.players["p_yael"] = makePlayer({ id: "p_yael", nickname: "יעל" });
      r.players["p_other"] = makePlayer({ id: "p_other", nickname: "תומר" });
      return { ...r, ...overrides };
    };

    // 1. Reconnect directly into a paused input round via JOIN_ACK
    capturedCallbacks!.onJoinAck({
      type: "JOIN_ACK",
      accepted: true,
      playerId: "p_yael",
      assignedNickname: "יעל",
      room: makeRemoteRoom({
        phase: "input",
        round: 1,
        roundToken: 1,
        version: 5,
        isPaused: true,
        roundRemainingMs: 18_000,
        roundTotalDurationMs: 30_000,
        roundEndsAt: null,
      }),
    });

    // Host-only controls must NOT appear on player screen
    expect(root.querySelector("#btn-toggle-pause")).toBeNull();
    expect(root.querySelector("#btn-extend-timer")).toBeNull();
    expect(root.querySelector("#btn-finish-round-early")).toBeNull();

    const guessInput = root.querySelector<HTMLInputElement>("#inp-guess")!;
    const submitBtn = root.querySelector<HTMLButtonElement>("#btn-submit-guess")!;
    const pausedBanner = root.querySelector<HTMLElement>("#paused-banner")!;

    expect(pausedBanner.hidden).toBe(false);
    expect(guessInput.disabled).toBe(true);
    expect(submitBtn.disabled).toBe(true);
    expect(root.querySelector("#timer-seconds")!.textContent).toBe("18");

    // Timer must stay frozen while paused
    vi.advanceTimersByTime(5000);
    expect(root.querySelector("#timer-seconds")!.textContent).toBe("18");

    // 2. Host resumes -> client unlocks input and starts ticking
    const resumeNow = Date.now();
    capturedCallbacks!.onRoomSync(
      makeRemoteRoom({
        phase: "input",
        round: 1,
        roundToken: 1,
        version: 6,
        isPaused: false,
        roundRemainingMs: 18_000,
        roundTotalDurationMs: 30_000,
        roundEndsAt: resumeNow + 18_000,
      }),
      resumeNow,
    );

    expect(pausedBanner.hidden).toBe(true);
    expect(guessInput.disabled).toBe(false);
    expect(submitBtn.disabled).toBe(false);

    // Focus input & type draft
    guessInput.focus();
    guessInput.value = "אחינועם";
    vi.advanceTimersByTime(2000);
    expect(root.querySelector("#timer-seconds")!.textContent).toBe("16");

    // 3. Host clicks +15s twice (total 60s, remaining 46s > roundDurationSec 30s) -> must NOT clamp!
    const extendNow = Date.now();
    capturedCallbacks!.onRoomSync(
      makeRemoteRoom({
        phase: "input",
        round: 1,
        roundToken: 1,
        version: 7,
        isPaused: false,
        roundRemainingMs: 46_000,
        roundTotalDurationMs: 60_000,
        roundEndsAt: extendNow + 46_000,
      }),
      extendNow,
    );

    expect(root.querySelector("#timer-seconds")!.textContent).toBe("46");
    expect(root.querySelector<HTMLInputElement>("#inp-guess")).toBe(guessInput);
    expect(guessInput.value).toBe("אחינועם");
    expect(document.activeElement).toBe(guessInput);

    // 4. Host pauses again -> draft text and element identity preserved
    capturedCallbacks!.onRoomSync(
      makeRemoteRoom({
        phase: "input",
        round: 1,
        roundToken: 1,
        version: 8,
        isPaused: true,
        roundRemainingMs: 44_000,
        roundTotalDurationMs: 60_000,
        roundEndsAt: null,
      }),
      Date.now(),
    );

    expect(pausedBanner.hidden).toBe(false);
    expect(guessInput.disabled).toBe(true);
    expect(root.querySelector<HTMLInputElement>("#inp-guess")).toBe(guessInput);
    expect(guessInput.value).toBe("אחינועם");
    expect(root.querySelector("#timer-seconds")!.textContent).toBe("44");

    cleanup();
  });
});

describe("Editable Submitted Guesses Until Round Locks", () => {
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
    vi.useRealTimers();
    window.history.replaceState({}, "", "/");
    localStorage.clear();
    sessionStorage.clear();
  });

  it("unlocks a submitted guess via #btn-edit-guess, pre-fills #inp-guess, and allows resubmission while time remains", () => {
    const onSubmitGuess = vi.fn();
    const room = createRoomState("EDIT1", { hostPlays: true, roundDurationSec: 30 });
    room.phase = "input";
    room.roundRemainingMs = 25000;
    room.players["p1"] = makePlayer({ id: "p1", nickname: "אני", isHost: true });
    room.players["p2"] = makePlayer({ id: "p2", nickname: "יעל" });

    const inputView = createInputScreen(room, "host", "p1", {
      onSubmitGuess,
      onFinishRoundEarly: vi.fn(),
      onKickPlayer: vi.fn(),
    });
    root.appendChild(inputView.element);

    // 1. Initial submit locks card with #btn-edit-guess enabled
    const initialInput = root.querySelector<HTMLInputElement>("#inp-guess")!;
    const initialForm = root
      .querySelector<HTMLButtonElement>("#btn-submit-guess")!
      .closest("form")!;
    initialInput.value = "דוד";
    initialForm.dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));

    expect(onSubmitGuess).toHaveBeenCalledTimes(1);
    expect(onSubmitGuess).toHaveBeenLastCalledWith("דוד");
    expect(root.querySelector("#inp-guess")).toBeNull();
    expect(root.textContent).toContain("דוד");

    const editBtn = root.querySelector<HTMLButtonElement>("#btn-edit-guess");
    expect(editBtn).not.toBeNull();
    expect(editBtn?.disabled).toBe(false);

    // 2. Clicking #btn-edit-guess reopens the form pre-filled and focused
    editBtn!.click();
    const editInput = root.querySelector<HTMLInputElement>("#inp-guess");
    expect(editInput).not.toBeNull();
    expect(editInput?.value).toBe("דוד");
    expect(document.activeElement).toBe(editInput);
    expect(root.querySelector("#btn-edit-guess")).toBeNull();

    // 3. Resubmitting a new guess re-locks the card with the revised name
    editInput!.value = "עתליה";
    const editForm = root.querySelector<HTMLButtonElement>("#btn-submit-guess")!.closest("form")!;
    editForm.dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));

    expect(onSubmitGuess).toHaveBeenCalledTimes(2);
    expect(onSubmitGuess).toHaveBeenLastCalledWith("עתליה");
    expect(root.querySelector("#inp-guess")).toBeNull();
    expect(root.textContent).toContain("עתליה");
    expect(root.querySelector<HTMLButtonElement>("#btn-edit-guess")?.disabled).toBe(false);
  });

  it("keeps #inp-guess mounted and focused across timer ticks and patchRoom SYNC_ROOM updates while editing a submitted guess", () => {
    const onSubmitGuess = vi.fn();
    const room = createRoomState("EDIT2", { hostPlays: false, roundDurationSec: 30 });
    room.phase = "input";
    room.roundRemainingMs = 25000;
    room.players["p1"] = makePlayer({ id: "p1", nickname: "אני" });
    room.players["p2"] = makePlayer({ id: "p2", nickname: "יעל" });
    room.players["p3"] = makePlayer({ id: "p3", nickname: "נועם" });

    const inputView = createInputScreen(room, "player", "p1", {
      onSubmitGuess,
      onFinishRoundEarly: vi.fn(),
      onKickPlayer: vi.fn(),
    });
    root.appendChild(inputView.element);

    // Submit initial guess, then simulate host syncing our submission back
    const firstInput = root.querySelector<HTMLInputElement>("#inp-guess")!;
    firstInput.value = "דוד";
    firstInput
      .closest("form")!
      .dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));

    room.submittedPlayerIds = ["p1"];
    room.submissions[1] = {
      p1: { playerId: "p1", rawName: "דוד", normalizedName: "דוד", submittedAt: Date.now() },
    };
    inputView.patchRoom(room);

    // Reopen edit mode and start typing a revised guess
    root.querySelector<HTMLButtonElement>("#btn-edit-guess")!.click();
    const editInput = root.querySelector<HTMLInputElement>("#inp-guess")!;
    editInput.focus();
    editInput.value = "עתל";
    editInput.dispatchEvent(new Event("input", { bubbles: true }));

    // Timer ticks + another player submits via SYNC_ROOM
    inputView.updateTimer(19200, 30000);
    room.submittedPlayerIds = ["p1", "p2"];
    inputView.patchRoom(room);
    inputView.updateTimer(14800, 30000);

    const inputAfter = root.querySelector<HTMLInputElement>("#inp-guess");
    expect(inputAfter).toBe(editInput);
    expect(document.activeElement).toBe(editInput);
    expect(inputAfter?.value).toBe("עתל");
    expect(root.querySelector("#submitted-counter")?.textContent).toContain("2 מתוך 3");
  });

  it("disables editing and resubmission when the round enters finalizing or reaches 0 ms", () => {
    const onSubmitGuess = vi.fn();
    const room = createRoomState("EDIT3", { hostPlays: true, roundDurationSec: 30 });
    room.phase = "input";
    room.roundRemainingMs = 20000;
    room.players["p1"] = makePlayer({ id: "p1", nickname: "אני", isHost: true });
    room.players["p2"] = makePlayer({ id: "p2", nickname: "יעל" });

    const inputView = createInputScreen(room, "host", "p1", {
      onSubmitGuess,
      onFinishRoundEarly: vi.fn(),
      onKickPlayer: vi.fn(),
    });
    root.appendChild(inputView.element);

    // Submit initial guess
    const firstInput = root.querySelector<HTMLInputElement>("#inp-guess")!;
    firstInput.value = "דוד";
    firstInput
      .closest("form")!
      .dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));
    expect(onSubmitGuess).toHaveBeenCalledTimes(1);

    // Case 1: Timer hits 0 ms while on locked card -> #btn-edit-guess is disabled and cannot reopen form
    inputView.updateTimer(0, 30000);
    const editBtnAtZero = root.querySelector<HTMLButtonElement>("#btn-edit-guess")!;
    expect(editBtnAtZero.disabled).toBe(true);
    editBtnAtZero.click();
    expect(root.querySelector("#inp-guess")).toBeNull();

    // Case 2: Re-mount fresh screen, open edit mode, then enter finalizing -> form stays mounted but disabled
    const onSubmitCase2 = vi.fn();
    const room2 = createRoomState("EDIT4", { hostPlays: true, roundDurationSec: 30 });
    room2.phase = "input";
    room2.roundRemainingMs = 20000;
    room2.players["p1"] = makePlayer({ id: "p1", nickname: "אני", isHost: true });
    room2.players["p2"] = makePlayer({ id: "p2", nickname: "יעל" });

    root.replaceChildren();
    const inputView2 = createInputScreen(room2, "host", "p1", {
      onSubmitGuess: onSubmitCase2,
      onFinishRoundEarly: vi.fn(),
      onKickPlayer: vi.fn(),
    });
    root.appendChild(inputView2.element);

    const input2 = root.querySelector<HTMLInputElement>("#inp-guess")!;
    input2.value = "דוד";
    input2.closest("form")!.dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));
    expect(onSubmitCase2).toHaveBeenCalledTimes(1);

    root.querySelector<HTMLButtonElement>("#btn-edit-guess")!.click();
    const editInput2 = root.querySelector<HTMLInputElement>("#inp-guess")!;
    const editSubmitBtn2 = root.querySelector<HTMLButtonElement>("#btn-submit-guess")!;
    editInput2.value = "עתליה";

    room2.phase = "finalizing";
    room2.roundRemainingMs = 0;
    inputView2.patchRoom(room2);

    expect(root.querySelector("#inp-guess")).toBe(editInput2);
    expect(editInput2.disabled).toBe(true);
    expect(editSubmitBtn2.disabled).toBe(true);
    expect(root.querySelector<HTMLElement>("#finalizing-banner")?.hidden).toBe(false);

    // Programmatic submit during finalizing must be ignored
    editInput2
      .closest("form")!
      .dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));
    expect(onSubmitCase2).toHaveBeenCalledTimes(1);
  });

  it("allows the host to overwrite submitted guesses while time remains and ignores late overwrites after 0 ms", () => {
    vi.useFakeTimers();
    const hostTransportMock = vi.mocked(createHostTransport);
    hostTransportMock.mockClear();

    const dispose = mountNamesisApp(root);

    // Create party room with host-also-plays enabled and one remote player
    root.querySelector<HTMLButtonElement>("#btn-create-room")!.click();
    root.querySelector<HTMLButtonElement>("#btn-toggle-host-plays")!.click();

    const hostCallbacks = hostTransportMock.mock.calls[0]?.[0];
    const hostTransport = hostTransportMock.mock.results[0]?.value as {
      broadcast: ReturnType<typeof vi.fn>;
    };
    expect(hostCallbacks).toBeDefined();

    hostCallbacks!.onClientJoin("p_remote", "יעל", false);
    root.querySelector<HTMLButtonElement>("#btn-start-game")!.click();

    // Advance past 3s countdown into active input phase
    vi.advanceTimersByTime(3200);
    const guessInput = root.querySelector<HTMLInputElement>("#inp-guess");
    expect(guessInput).not.toBeNull();

    // 1. Host submits initial guess via UI
    guessInput!.value = "דוד";
    guessInput!
      .closest("form")!
      .dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));

    const afterFirstHostSub = hostTransport.broadcast.mock.calls.at(-1)?.[0] as RoomState;
    const hostId = Object.values(afterFirstHostSub.players).find((p) => p.isHost)!.id;
    expect(afterFirstHostSub.submissions[1]?.[hostId]?.rawName).toBe("דוד");
    expect(afterFirstHostSub.submittedPlayerIds.filter((id) => id === hostId)).toHaveLength(1);

    // 2. Host unlocks via #btn-edit-guess and resubmits a revised guess
    const editBtn = root.querySelector<HTMLButtonElement>("#btn-edit-guess")!;
    expect(editBtn.disabled).toBe(false);
    editBtn.click();

    const revisedInput = root.querySelector<HTMLInputElement>("#inp-guess")!;
    expect(revisedInput.value).toBe("דוד");
    revisedInput.value = "עתליה";
    revisedInput
      .closest("form")!
      .dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));

    const afterRevisedHostSub = hostTransport.broadcast.mock.calls.at(-1)?.[0] as RoomState;
    expect(afterRevisedHostSub.submissions[1]?.[hostId]?.rawName).toBe("עתליה");
    expect(afterRevisedHostSub.submissions[1]?.[hostId]?.normalizedName).toBe("עתליה");
    expect(afterRevisedHostSub.submittedPlayerIds.filter((id) => id === hostId)).toHaveLength(1);

    // 3. After timer expires (0 ms), late host or remote submissions cannot overwrite stored guesses
    vi.advanceTimersByTime(30500);
    const broadcastsBeforeLate = hostTransport.broadcast.mock.calls.length;
    hostCallbacks!.onClientSubmit(hostId, 1, "אביב");
    hostCallbacks!.onClientSubmit("p_remote", 1, "איתמר");

    const latestRoom = hostTransport.broadcast.mock.calls.at(-1)?.[0] as RoomState;
    expect(latestRoom.submissions[1]?.[hostId]?.rawName).toBe("עתליה");
    expect(latestRoom.submissions[1]?.["p_remote"]).toBeUndefined();
    expect(hostTransport.broadcast.mock.calls.length).toBe(broadcastsBeforeLate);

    dispose();
  });

  it("rejects remote JOIN/REJOIN/SUBMIT_GUESS/LEAVE/disconnect on host and bot seats in mountNamesisApp and preserves host room-code rotation", () => {
    vi.useFakeTimers();
    const hostTransportMock = vi.mocked(createHostTransport);
    hostTransportMock.mockClear();

    const dispose = mountNamesisApp(root);
    root.querySelector<HTMLButtonElement>("#btn-create-room")!.click();

    const callbacks = hostTransportMock.mock.calls.at(-1)![0];
    const transportInstance = hostTransportMock.mock.results.at(-1)!.value as {
      roomCode: string;
      broadcast: ReturnType<typeof vi.fn>;
    };
    const roomCode = transportInstance.roomCode;
    const hostId = `host_${roomCode}`;

    // Enable hostPlays and add 2 bots
    root.querySelector<HTMLButtonElement>("#btn-toggle-host-plays")!.click();
    root.querySelector<HTMLButtonElement>("#btn-add-bot")!.click();
    root.querySelector<HTMLButtonElement>("#btn-add-bot")!.click();

    const latestRoom = (): RoomState =>
      transportInstance.broadcast.mock.calls.at(-1)![0] as RoomState;

    const botIds = Object.values(latestRoom().players)
      .filter((p) => p.isBot)
      .map((p) => p.id);
    expect(botIds.length).toBeGreaterThanOrEqual(2);
    const botId = botIds[0]!;
    const originalHostNick = latestRoom().players[hostId]!.nickname;

    // Verify host room-code rotation still moves host_<OLD> -> host_<NEW> locally
    const rotatedCode = roomCode === "ROT99" ? "ROT88" : "ROT99";
    callbacks.onRoomCodeChanged?.(rotatedCode);
    const rotatedHostId = `host_${rotatedCode}`;
    expect(latestRoom().players[hostId]).toBeUndefined();
    expect(latestRoom().players[rotatedHostId]).toMatchObject({
      id: rotatedHostId,
      isHost: true,
      nickname: originalHostNick,
    });

    // Start game -> advance past countdown into round 1 input -> host submits a secret guess
    root.querySelector<HTMLButtonElement>("#btn-start-game")!.click();
    vi.advanceTimersByTime(3500);

    const secretHostGuess = "עתליה";
    const guessInput = root.querySelector<HTMLInputElement>("#inp-guess")!;
    guessInput.value = secretHostGuess;
    guessInput
      .closest("form")!
      .dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));
    expect(latestRoom().submissions[1]?.[rotatedHostId]?.rawName).toBe(secretHostGuess);

    // 1. onClientJoin rejects plain JOIN and REJOIN for host and bot seats (including case variants) without leaking secret guess
    for (const targetId of [rotatedHostId, `HOST_${rotatedCode}`, botId, botId.toUpperCase()]) {
      for (const isRejoin of [false, true]) {
        const res = callbacks.onClientJoin(targetId, "Hijacker", isRejoin);
        expect(res.accepted).toBe(false);
        expect(res.room).toBeUndefined();
        expect(JSON.stringify(res)).not.toContain(secretHostGuess);
      }
    }

    // 2. onClientSubmit ignores host and bot seats (host's secret guess is unchanged)
    callbacks.onClientSubmit(rotatedHostId, 1, "דוד");
    callbacks.onClientSubmit(botId, 1, "דוד");
    expect(latestRoom().submissions[1]?.[rotatedHostId]?.rawName).toBe(secretHostGuess);

    // 3. onClientLeave and onPeerDisconnected ignore host and bot seats
    callbacks.onClientLeave(rotatedHostId);
    callbacks.onClientLeave(botId);
    callbacks.onPeerDisconnected(rotatedHostId);
    callbacks.onPeerDisconnected(botId);

    expect(latestRoom().players[rotatedHostId]).toMatchObject({
      id: rotatedHostId,
      nickname: originalHostNick,
      isHost: true,
      connected: true,
    });
    expect(latestRoom().players[botId]).toMatchObject({
      id: botId,
      isBot: true,
      connected: true,
    });

    dispose();
    vi.useRealTimers();
  });

  it("blocks relay JOIN/REJOIN/SUBMIT_GUESS/LEAVE against host_<CODE> and bot_* end-to-end with mountNamesisApp and netlify/functions/room.ts", async () => {
    vi.useFakeTimers();
    resetMemoryStoreForTests();

    const actualNetwork = await vi.importActual<typeof import("@/network")>("@/network");
    const relayFetch = async (input: string, init?: RequestInit): Promise<Response> => {
      const req = new Request(`https://namesis.netlify.app${input}`, {
        method: init?.method ?? "POST",
        headers: init?.headers,
        body: init?.body,
      });
      return relayHandler(req);
    };
    const postRelay = async (body: Record<string, unknown>) => {
      const res = await relayFetch("/api/room", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      return (await res.json()) as Record<string, unknown>;
    };
    const flushAsync = async (turns = 25): Promise<void> => {
      for (let i = 0; i < turns; i += 1) {
        await Promise.resolve();
      }
    };

    let lastBroadcastRoom: RoomState | null = null;
    const hostTransportMock = vi.mocked(createHostTransport);
    hostTransportMock.mockImplementationOnce((callbacks) => {
      const real = actualNetwork.createHostTransport(callbacks, {
        peerFactory: () => {
          throw new Error("no-peer-in-relay-e2e");
        },
        broadcastChannelFactory: () => null,
        relayFetch,
        relayPollIntervalMs: 100,
      });
      const origBroadcast = real.broadcast.bind(real);
      return {
        get status() {
          return real.status;
        },
        get roomCode() {
          return real.roomCode;
        },
        get relayHostToken() {
          return real.relayHostToken;
        },
        get relayPlayerSenders() {
          return real.relayPlayerSenders;
        },
        get playerReconnectTokens() {
          return real.playerReconnectTokens;
        },
        start: (code: string, persistedRelayHostToken?: string) =>
          real.start(code, persistedRelayHostToken),
        reconnect: () => real.reconnect(),
        broadcast: (r, sanitize) => {
          lastBroadcastRoom = structuredClone(r);
          origBroadcast(r, sanitize);
        },
        kickPeer: (id, reason) => real.kickPeer(id, reason),
        dispose: () => real.dispose(),
      };
    });

    const dispose = mountNamesisApp(root);
    root.querySelector<HTMLButtonElement>("#btn-create-room")!.click();
    await flushAsync();

    // Enable hostPlays and add 3 bots
    root.querySelector<HTMLButtonElement>("#btn-toggle-host-plays")!.click();
    root.querySelector<HTMLButtonElement>("#btn-add-bot")!.click();
    root.querySelector<HTMLButtonElement>("#btn-add-bot")!.click();
    root.querySelector<HTMLButtonElement>("#btn-add-bot")!.click();
    await flushAsync();

    expect(lastBroadcastRoom).not.toBeNull();
    const roomCode = lastBroadcastRoom!.code;
    const hostId = `host_${roomCode}`;
    const botId = Object.values(lastBroadcastRoom!.players).find((p) => p.isBot)!.id;

    // Start round 1 and submit secretHostGuess as host
    root.querySelector<HTMLButtonElement>("#btn-start-game")!.click();
    await vi.advanceTimersByTimeAsync(3500);
    await flushAsync();

    const secretHostGuess = "עתליה";
    const guessInput = root.querySelector<HTMLInputElement>("#inp-guess")!;
    guessInput.value = secretHostGuess;
    guessInput
      .closest("form")!
      .dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));
    await flushAsync();

    // 1. Attacker sends JOIN, REJOIN, SUBMIT_GUESS, and LEAVE for host_<CODE> and bot_* over HTTP relay
    for (const { senderId, targetId, nickname } of [
      { senderId: "attacker_sender_host_1", targetId: hostId, nickname: "HijackHost" },
      { senderId: "attacker_sender_bot_1", targetId: botId, nickname: "HijackBot" },
    ]) {
      const attackPayloads = [
        { type: "JOIN", playerId: targetId, nickname },
        { type: "REJOIN", playerId: targetId, nickname },
        { type: "SUBMIT_GUESS", playerId: targetId, round: 1, guess: "דוד" },
        { type: "LEAVE", playerId: targetId },
      ];
      for (const payload of attackPayloads) {
        const res = await postRelay({
          action: "client_send",
          code: roomCode,
          senderId,
          payload,
        });
        expect(res).toMatchObject({ ok: false, error: "INVALID_PAYLOAD" });
        expect(res["clientToken"]).toBeUndefined();
        expect(JSON.stringify(res)).not.toContain(secretHostGuess);
      }

      const poll = await postRelay({
        action: "client_poll",
        code: roomCode,
        senderId,
        clientToken: "unissued",
        afterSeq: 0,
      });
      expect(poll).toMatchObject({ ok: false, error: "FORBIDDEN" });
      expect(JSON.stringify(poll)).not.toContain(secretHostGuess);
    }
    await vi.advanceTimersByTimeAsync(150);
    await flushAsync();

    // Host and bot seats remain intact in room.players and host's nickname was not overwritten
    expect(lastBroadcastRoom!.players[hostId]).toBeDefined();
    expect(lastBroadcastRoom!.players[hostId]!.nickname).not.toBe("HijackHost");
    expect(lastBroadcastRoom!.players[botId]).toBeDefined();
    expect(lastBroadcastRoom!.players[botId]!.nickname).not.toBe("HijackBot");

    dispose();
    resetMemoryStoreForTests();
    vi.useRealTimers();
  });

  it("coalesces host session persistence, lobby view patching, and host_broadcast across simultaneous relay JOINs", async () => {
    vi.useFakeTimers();
    resetMemoryStoreForTests();

    const actualNetwork = await vi.importActual<typeof import("@/network")>("@/network");
    let hostBroadcastCalls = 0;
    let joinAckCalls = 0;
    const relayFetch = async (input: string, init?: RequestInit): Promise<Response> => {
      if (typeof init?.body === "string") {
        const parsed = JSON.parse(init.body) as Record<string, unknown>;
        if (parsed["action"] === "host_broadcast") {
          hostBroadcastCalls += 1;
        } else if (parsed["action"] === "host_send") {
          const payload = parsed["payload"] as { type?: string } | undefined;
          if (payload?.type === "JOIN_ACK") {
            joinAckCalls += 1;
          }
        }
      }
      const req = new Request(`https://namesis.netlify.app${input}`, {
        method: init?.method ?? "POST",
        headers: init?.headers,
        body: init?.body,
      });
      return relayHandler(req);
    };
    const flushAsync = async (turns = 30): Promise<void> => {
      for (let i = 0; i < turns; i += 1) {
        await Promise.resolve();
      }
    };

    let roomCode = "";
    const hostTransportMock = vi.mocked(createHostTransport);
    hostTransportMock.mockImplementationOnce((callbacks) => {
      const real = actualNetwork.createHostTransport(callbacks, {
        peerFactory: () => {
          throw new Error("no-peer-in-relay-e2e");
        },
        broadcastChannelFactory: () => null,
        relayFetch,
        relayPollIntervalMs: 100,
      });
      const origStart = real.start.bind(real);
      return {
        get status() {
          return real.status;
        },
        get roomCode() {
          return real.roomCode;
        },
        get relayHostToken() {
          return real.relayHostToken;
        },
        get relayPlayerSenders() {
          return real.relayPlayerSenders;
        },
        get playerReconnectTokens() {
          return real.playerReconnectTokens;
        },
        start: (code: string, persistedRelayHostToken?: string) => {
          origStart(code, persistedRelayHostToken);
          roomCode = real.roomCode;
        },
        reconnect: () => real.reconnect(),
        broadcast: (r, sanitize) => real.broadcast(r, sanitize),
        kickPeer: (id, reason) => real.kickPeer(id, reason),
        dispose: () => real.dispose(),
      };
    });

    const dispose = mountNamesisApp(root);
    root.querySelector<HTMLButtonElement>("#btn-create-room")!.click();
    await flushAsync();
    expect(roomCode).not.toBe("");

    // Reset counters before queueing 4 simultaneous relay JOINs
    hostBroadcastCalls = 0;
    joinAckCalls = 0;
    const setItemSpy = vi.spyOn(Storage.prototype, "setItem");
    const playersList = root.querySelector<HTMLElement>("#player-list");
    expect(playersList).not.toBeNull();
    const replaceChildrenSpy = vi.spyOn(playersList!, "replaceChildren");

    for (let i = 1; i <= 4; i += 1) {
      await relayFetch("/api/room", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "client_send",
          code: roomCode,
          senderId: `qr_sender_${i}`,
          payload: { type: "JOIN", playerId: `qr_player_${i}`, nickname: `שחקן${i}` },
        }),
      });
    }

    // Trigger one host_poll batch carrying all 4 JOINs
    await vi.advanceTimersByTimeAsync(150);
    await flushAsync();

    const hostSessionWrites = setItemSpy.mock.calls.filter(
      ([key]) => key === HOST_SESSION_STORAGE_KEY,
    );

    expect(joinAckCalls).toBe(4);
    expect(hostBroadcastCalls).toBe(1);
    expect(hostSessionWrites).toHaveLength(1);
    expect(replaceChildrenSpy).toHaveBeenCalledTimes(1);

    const saved = loadHostSession();
    expect(saved).not.toBeNull();
    expect(Object.keys(saved!.room.players)).toEqual(
      expect.arrayContaining(["qr_player_1", "qr_player_2", "qr_player_3", "qr_player_4"]),
    );

    setItemSpy.mockRestore();
    replaceChildrenSpy.mockRestore();
    dispose();
    resetMemoryStoreForTests();
    vi.useRealTimers();
  });
});

describe("WCAG 2.2 AA & Hebrew ARIA Remediation", () => {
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
    vi.useRealTimers();
    window.history.replaceState({}, "", "/");
    localStorage.clear();
    sessionStorage.clear();
  });

  it("sets copy-code accessible name starting with visible Hebrew label 'העתק' in Lobby and Room Invite modal (WCAG 2.5.3)", () => {
    const room = createRoomState("WCG25", { hostPlays: true });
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

    const lobbyCopyBtn = Array.from(root.querySelectorAll<HTMLButtonElement>("button")).find(
      (btn) => btn.textContent?.trim() === "העתק",
    );
    expect(lobbyCopyBtn).toBeDefined();
    expect(lobbyCopyBtn?.getAttribute("aria-label")).toBe("העתק קוד חדר");
    expect(lobbyCopyBtn?.getAttribute("aria-label")?.startsWith("העתק")).toBe(true);
    lobby.dispose();

    const modal = openRoomInviteModal(root, {
      roomCode: "WCG25",
      baseUrl: "https://namesis.app/",
      onNotify: vi.fn(),
    });
    const modalCopyBtn = root.querySelector<HTMLButtonElement>("#btn-modal-copy-code");
    expect(modalCopyBtn).not.toBeNull();
    expect(modalCopyBtn?.textContent?.trim()).toBe("העתק");
    expect(modalCopyBtn?.getAttribute("aria-label")).toBe("העתק קוד חדר");
    modal.close();
  });

  it("traps Tab and Shift+Tab focus, marks background nav/screenMount inert (not #toast-banner), and restores focus across all modals", () => {
    const dispose = mountNamesisApp(root);

    const topNav = root.querySelector<HTMLElement>("nav")!;
    const screenMount = root.querySelector<HTMLElement>("#main-content")!;
    const toastBanner = root.querySelector<HTMLElement>("#toast-banner")!;
    const helpBtn = root.querySelector<HTMLButtonElement>("#btn-how-to-play")!;

    // 1. How to Play modal
    helpBtn.focus();
    helpBtn.click();
    const howToDialog = root.querySelector<HTMLElement>("#modal-how-to-play")!;
    expect(howToDialog).not.toBeNull();
    expect(topNav.hasAttribute("inert")).toBe(true);
    expect(screenMount.hasAttribute("inert")).toBe(true);
    expect(toastBanner.hasAttribute("inert")).toBe(false);

    const howToButtons = Array.from(howToDialog.querySelectorAll<HTMLButtonElement>("button"));
    expect(howToButtons.length).toBeGreaterThanOrEqual(2);
    expect(document.activeElement).toBe(howToButtons[0]);

    // Shift+Tab from first wraps to last
    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true, cancelable: true }),
    );
    expect(document.activeElement).toBe(howToButtons[howToButtons.length - 1]);

    // Tab from last wraps to first
    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }),
    );
    expect(document.activeElement).toBe(howToButtons[0]);

    // Escape closes, clears inert, and restores focus to trigger
    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    );
    expect(root.querySelector("#modal-how-to-play")).toBeNull();
    expect(topNav.hasAttribute("inert")).toBe(false);
    expect(screenMount.hasAttribute("inert")).toBe(false);
    expect(document.activeElement).toBe(helpBtn);

    // Enter an active multiplayer round to test Room Invite and Exit Confirm modals
    root.querySelector<HTMLButtonElement>("#btn-create-room")!.click();
    root.querySelector<HTMLButtonElement>("#btn-add-3-bots")!.click();
    root.querySelector<HTMLButtonElement>("#btn-start-game")!.click();

    // 2. Room Invite modal
    const inviteTrigger = root.querySelector<HTMLButtonElement>("#btn-room-invite")!;
    inviteTrigger.focus();
    inviteTrigger.click();
    const inviteDialog = root.querySelector<HTMLElement>("#modal-room-invite")!;
    expect(inviteDialog).not.toBeNull();
    expect(topNav.hasAttribute("inert")).toBe(true);
    expect(screenMount.hasAttribute("inert")).toBe(true);
    expect(toastBanner.hasAttribute("inert")).toBe(false);

    const inviteButtons = Array.from(inviteDialog.querySelectorAll<HTMLButtonElement>("button"));
    expect(document.activeElement).toBe(inviteButtons[0]);
    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true, cancelable: true }),
    );
    expect(document.activeElement).toBe(inviteButtons[inviteButtons.length - 1]);
    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }),
    );
    expect(document.activeElement).toBe(inviteButtons[0]);

    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    );
    expect(topNav.hasAttribute("inert")).toBe(false);
    expect(screenMount.hasAttribute("inert")).toBe(false);
    expect(document.activeElement).toBe(inviteTrigger);

    // 3. Exit Confirm modal
    const exitTrigger = root.querySelector<HTMLButtonElement>("#btn-exit-room")!;
    exitTrigger.focus();
    exitTrigger.click();
    const exitDialog = root.querySelector<HTMLElement>("#modal-exit-confirm")!;
    expect(exitDialog).not.toBeNull();
    expect(topNav.hasAttribute("inert")).toBe(true);
    expect(screenMount.hasAttribute("inert")).toBe(true);
    expect(toastBanner.hasAttribute("inert")).toBe(false);

    const exitButtons = Array.from(exitDialog.querySelectorAll<HTMLButtonElement>("button"));
    expect(document.activeElement).toBe(exitButtons[0]);
    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true, cancelable: true }),
    );
    expect(document.activeElement).toBe(exitButtons[exitButtons.length - 1]);
    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }),
    );
    expect(document.activeElement).toBe(exitButtons[0]);

    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    );
    expect(topNav.hasAttribute("inert")).toBe(false);
    expect(screenMount.hasAttribute("inert")).toBe(false);
    expect(document.activeElement).toBe(exitTrigger);

    dispose();
  });

  it("contains focus, applies background inert, and restores focus on Host Reconnecting alertdialog", () => {
    const dispose = mountNamesisApp(root);

    const topNav = root.querySelector<HTMLElement>("nav")!;
    const screenMount = root.querySelector<HTMLElement>("#main-content")!;
    const toastBanner = root.querySelector<HTMLElement>("#toast-banner")!;
    const modalRoot = root.querySelector<HTMLElement>("#modal-root")!;
    const triggerBtn = root.querySelector<HTMLButtonElement>("#btn-create-room")!;

    triggerBtn.focus();
    const onReturnHome = vi.fn();
    const overlay = createHostReconnectingOverlay(modalRoot, onReturnHome);

    const alertDialog = root.querySelector<HTMLElement>("#overlay-host-reconnecting")!;
    expect(alertDialog).not.toBeNull();
    expect(alertDialog.getAttribute("role")).toBe("alertdialog");
    expect(alertDialog.getAttribute("aria-modal")).toBe("true");

    const returnHomeBtn = alertDialog.querySelector<HTMLButtonElement>("button")!;
    expect(document.activeElement).toBe(returnHomeBtn);
    expect(topNav.hasAttribute("inert")).toBe(true);
    expect(screenMount.hasAttribute("inert")).toBe(true);
    expect(toastBanner.hasAttribute("inert")).toBe(false);

    // Tab and Shift+Tab stay trapped on the return-home button
    const tabEv = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });
    document.dispatchEvent(tabEv);
    expect(tabEv.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(returnHomeBtn);

    const shiftTabEv = new KeyboardEvent("keydown", {
      key: "Tab",
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    document.dispatchEvent(shiftTabEv);
    expect(shiftTabEv.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(returnHomeBtn);

    // Closing overlay restores inert and focus
    overlay.close();
    expect(root.querySelector("#overlay-host-reconnecting")).toBeNull();
    expect(topNav.hasAttribute("inert")).toBe(false);
    expect(screenMount.hasAttribute("inert")).toBe(false);
    expect(document.activeElement).toBe(triggerBtn);

    dispose();
  });

  it("exposes ARIA progressbar values on round timer and only updates on whole-second changes (WCAG 4.1.2)", () => {
    const room = createRoomState("TMR41", { hostPlays: true, roundDurationSec: 30 });
    room.phase = "input";
    room.roundRemainingMs = 30_000;
    room.players["p1"] = makePlayer({ id: "p1", nickname: "אני", isHost: true });

    const inputView = createInputScreen(room, "host", "p1", {
      onSubmitGuess: vi.fn(),
      onFinishRoundEarly: vi.fn(),
      onKickPlayer: vi.fn(),
    });
    root.appendChild(inputView.element);

    const progressBar = root.querySelector<HTMLElement>('[role="progressbar"]')!;
    expect(progressBar).not.toBeNull();
    expect(progressBar.getAttribute("aria-label")).toBe("זמן שנותר לסיבוב");
    expect(progressBar.getAttribute("aria-live")).toBeNull();
    expect(progressBar.getAttribute("aria-valuemin")).toBe("0");
    expect(progressBar.getAttribute("aria-valuemax")).toBe("30");
    expect(progressBar.getAttribute("aria-valuenow")).toBe("30");
    expect(progressBar.getAttribute("aria-valuetext")).toBe("30 שניות");

    const setAttrSpy = vi.spyOn(progressBar, "setAttribute");

    // Sub-second tick within the same integer second (30 -> 30) must not write ARIA attributes
    inputView.updateTimer(29_500, 30_000);
    expect(setAttrSpy).not.toHaveBeenCalled();

    // Whole-second change (30 -> 29) updates aria-valuenow and aria-valuetext
    inputView.updateTimer(28_900, 30_000);
    expect(progressBar.getAttribute("aria-valuenow")).toBe("29");
    expect(progressBar.getAttribute("aria-valuetext")).toBe("29 שניות");
    expect(setAttrSpy).toHaveBeenCalledWith("aria-valuenow", "29");
    expect(setAttrSpy).toHaveBeenCalledWith("aria-valuetext", "29 שניות");
    expect(setAttrSpy).not.toHaveBeenCalledWith("aria-valuemax", expect.anything());

    setAttrSpy.mockClear();
    inputView.updateTimer(28_100, 30_000);
    expect(setAttrSpy).not.toHaveBeenCalled();

    // Total duration change updates aria-valuemax without disturbing aria-valuemin
    inputView.updateTimer(28_100, 45_000);
    expect(progressBar.getAttribute("aria-valuemax")).toBe("45");
    expect(setAttrSpy).toHaveBeenCalledWith("aria-valuemax", "45");

    // Zero seconds at end of round
    inputView.updateTimer(0, 45_000);
    expect(progressBar.getAttribute("aria-valuenow")).toBe("0");
    expect(progressBar.getAttribute("aria-valuetext")).toBe("0 שניות");
  });

  it("renders native <fieldset>/<legend> radio pill groups for all 9 lobby settings and syncs checked state in-place", () => {
    const onUpdateSettings = vi.fn();
    const room = createRoomState("LBY41", {
      hostPlays: true,
      roundsCount: 5,
      roundDurationSec: 30,
      botDifficulty: "medium",
    });

    const lobby = createLobbyScreen(room, "host", null, "ready", "https://namesis.app/", "מארח", {
      onUpdateSettings,
      onToggleHostPlays: vi.fn(),
      onHostNicknameChange: vi.fn(),
      onAddBot: vi.fn(),
      onKickPlayer: vi.fn(),
      onStartGame: vi.fn(),
      onNotify: vi.fn(),
    });
    root.replaceChildren(lobby.element);

    const fieldsets = Array.from(root.querySelectorAll<HTMLFieldSetElement>("fieldset")).filter(
      (fs) => fs.querySelector('input[type="radio"]') !== null,
    );
    expect(fieldsets.length).toBe(4);

    const expectedLegends = ["מספר סיבובים", "זמן לסיבוב", "מעבר אוטומטי בתוצאות", "רמת בוטים"];
    const expectedNames = [
      "lobby-rounds",
      "lobby-timer",
      "lobby-results-auto-advance",
      "lobby-bot-difficulty",
    ];
    const expectedCounts = [3, 3, 4, 3];
    fieldsets.forEach((fieldset, idx) => {
      const legend = fieldset.querySelector("legend");
      expect(legend?.textContent).toBe(expectedLegends[idx]);
      const radios = Array.from(fieldset.querySelectorAll<HTMLInputElement>('input[type="radio"]'));
      expect(radios.length).toBe(expectedCounts[idx]);
      for (const radio of radios) {
        expect(radio.name).toBe(expectedNames[idx]);
        expect(radio.className).toContain("sr-only");
        expect(radio.className).toContain("peer");
        const wrappingLabel = radio.closest("label");
        expect(wrappingLabel).not.toBeNull();
        expect(wrappingLabel?.textContent?.trim().length).toBeGreaterThan(0);
      }
    });

    const allRadios = fieldsets.flatMap((fs) =>
      Array.from(fs.querySelectorAll<HTMLInputElement>('input[type="radio"]')),
    );
    expect(allRadios.length).toBe(13);
    expect(allRadios.filter((r) => r.checked).length).toBe(4);
    expect(allRadios.filter((r) => !r.checked).length).toBe(9);

    const [roundsFieldset, timerFieldset, autoAdvanceFieldset, diffFieldset] = fieldsets;
    const roundsRadios = Array.from(
      roundsFieldset!.querySelectorAll<HTMLInputElement>('input[type="radio"]'),
    );
    const timerRadios = Array.from(
      timerFieldset!.querySelectorAll<HTMLInputElement>('input[type="radio"]'),
    );
    const autoAdvanceRadios = Array.from(
      autoAdvanceFieldset!.querySelectorAll<HTMLInputElement>('input[type="radio"]'),
    );
    const diffRadios = Array.from(
      diffFieldset!.querySelectorAll<HTMLInputElement>('input[type="radio"]'),
    );

    expect(roundsRadios.map((r) => r.checked)).toEqual([false, true, false]);
    expect(timerRadios.map((r) => r.checked)).toEqual([false, true, false]);
    expect(autoAdvanceRadios.map((r) => r.checked)).toEqual([true, false, false, false]);
    expect(diffRadios.map((r) => r.checked)).toEqual([false, true, false]);

    // Selecting a radio option triggers callbacks.onUpdateSettings
    roundsRadios[2]!.click();
    expect(onUpdateSettings).toHaveBeenCalledWith({ roundsCount: 7 });
    timerRadios[0]!.click();
    expect(onUpdateSettings).toHaveBeenCalledWith({ roundDurationSec: 20 });
    diffRadios[2]!.click();
    expect(onUpdateSettings).toHaveBeenCalledWith({ botDifficulty: "hard" });

    // Focus a radio input and verify patch() updates checked state in-place without replacing nodes or losing focus
    roundsRadios[2]!.focus();
    expect(document.activeElement).toBe(roundsRadios[2]);

    room.settings.roundsCount = 7;
    room.settings.roundDurationSec = 45;
    room.settings.botDifficulty = "hard";
    lobby.patch(room, "ready");

    expect(
      Array.from(roundsFieldset!.querySelectorAll<HTMLInputElement>('input[type="radio"]')),
    ).toEqual(roundsRadios);
    expect(document.activeElement).toBe(roundsRadios[2]);
    expect(roundsRadios.map((r) => r.checked)).toEqual([false, false, true]);
    expect(timerRadios.map((r) => r.checked)).toEqual([false, false, true]);
    expect(diffRadios.map((r) => r.checked)).toEqual([false, false, true]);

    lobby.dispose();
  });

  it("declares Hebrew lang/enterkeyhint on nickname inputs and Alt+M shortcut metadata on #btn-mute", () => {
    const dispose = mountNamesisApp(root);

    const nickInput = root.querySelector<HTMLInputElement>("#inp-nick");
    expect(nickInput?.getAttribute("lang")).toBe("he");
    expect(nickInput?.getAttribute("enterkeyhint")).toBe("go");

    const muteBtn = root.querySelector<HTMLButtonElement>("#btn-mute")!;
    expect(muteBtn.getAttribute("aria-keyshortcuts")).toBe("Alt+M");
    expect(muteBtn.getAttribute("title")).toBe("השתק צלילים (Alt+M)");
    muteBtn.click();
    expect(muteBtn.getAttribute("title")).toBe("הפעל צלילים (Alt+M)");

    // Navigate to host lobby to verify #inp-host-nick attributes
    root.querySelector<HTMLButtonElement>("#btn-create-room")!.click();
    const hostNickInput = root.querySelector<HTMLInputElement>("#inp-host-nick");
    expect(hostNickInput?.getAttribute("lang")).toBe("he");
    expect(hostNickInput?.getAttribute("enterkeyhint")).toBe("done");

    dispose();
  });

  it("promotes #toast-banner via popover='manual' above open modals without stealing focus and falls back cleanly without Popover API", async () => {
    vi.useFakeTimers();

    const writeTextMock = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: writeTextMock },
    });

    // 1. Popover API path
    const dispose = mountNamesisApp(root);
    const toastBanner = root.querySelector<HTMLElement>("#toast-banner")!;
    expect(toastBanner.getAttribute("popover")).toBe("manual");
    expect(toastBanner.getAttribute("role")).toBeNull();
    expect(toastBanner.getAttribute("aria-live")).toBeNull();
    expect(toastBanner.getAttribute("aria-atomic")).toBeNull();
    expect(toastBanner.classList.contains("namesis-toast-popover")).toBe(true);

    const rootAnnouncer = root.querySelector<HTMLElement>('[data-namesis-announcer-scope="root"]')!;
    expect(rootAnnouncer).not.toBeNull();
    const getPoliteText = (scope: ParentNode): string =>
      Array.from(scope.querySelectorAll<HTMLElement>('[data-namesis-live-region="polite"]'))
        .map((node) => node.textContent ?? "")
        .join("");

    const callOrder: string[] = [];
    const showPopoverSpy = vi.fn(() => {
      callOrder.push("show");
    });
    const hidePopoverSpy = vi.fn(() => {
      callOrder.push("hide");
    });
    Object.defineProperty(toastBanner, "showPopover", {
      configurable: true,
      value: showPopoverSpy,
    });
    Object.defineProperty(toastBanner, "hidePopover", {
      configurable: true,
      value: hidePopoverSpy,
    });

    // Trigger toast via #btn-mute
    const muteBtn = root.querySelector<HTMLButtonElement>("#btn-mute")!;
    muteBtn.focus();
    muteBtn.click();
    expect(showPopoverSpy).toHaveBeenCalledTimes(1);
    expect(hidePopoverSpy).not.toHaveBeenCalled();
    expect(toastBanner.classList.contains("opacity-100")).toBe(true);
    expect(toastBanner.textContent).toContain("הצלילים הושתקו");
    expect(getPoliteText(rootAnnouncer)).toContain("הצלילים הושתקו");
    expect(rootAnnouncer.closest("[inert], [hidden]")).toBeNull();
    expect(document.activeElement).toBe(muteBtn);

    // Create room, enter an active round, and open #modal-room-invite while toast is still open
    root.querySelector<HTMLButtonElement>("#btn-create-room")!.click();
    root.querySelector<HTMLButtonElement>("#btn-add-3-bots")!.click();
    root.querySelector<HTMLButtonElement>("#btn-start-game")!.click();
    const inviteTrigger = root.querySelector<HTMLButtonElement>("#btn-room-invite")!;
    inviteTrigger.click();
    const dialog = root.querySelector<HTMLDialogElement>("#modal-room-invite")!;
    expect(dialog).not.toBeNull();
    const dialogAnnouncer = dialog.querySelector<HTMLElement>(
      '[data-namesis-announcer-scope="dialog"]',
    )!;
    expect(dialogAnnouncer).not.toBeNull();

    const modalCopyCodeBtn = dialog.querySelector<HTMLButtonElement>("#btn-modal-copy-code")!;
    modalCopyCodeBtn.focus();
    modalCopyCodeBtn.click();
    await Promise.resolve();
    await Promise.resolve();

    // Must re-invoke hidePopover() then showPopover() so toast enters Top Layer above the dialog
    expect(callOrder).toEqual(["show", "hide", "show"]);
    expect(toastBanner.textContent).toContain("קוד החדר הועתק!");
    expect(getPoliteText(dialogAnnouncer)).toContain("קוד החדר הועתק!");
    expect(dialogAnnouncer.closest("[inert], [hidden]")).toBeNull();
    expect(document.activeElement).toBe(modalCopyCodeBtn);

    // Escape still closes the modal dialog cleanly while toast is open
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(root.querySelector("#modal-room-invite")).toBeNull();

    // Auto-dismiss fades out at 3200ms and closes popover after 200ms transition
    vi.advanceTimersByTime(3200);
    expect(toastBanner.classList.contains("opacity-0")).toBe(true);
    vi.advanceTimersByTime(200);
    expect(hidePopoverSpy).toHaveBeenCalledTimes(2);

    dispose();

    // 2. Fallback path when showPopover/hidePopover are unavailable (default jsdom)
    const disposeFallback = mountNamesisApp(root);
    const fallbackToast = root.querySelector<HTMLElement>("#toast-banner")!;
    expect(typeof fallbackToast.showPopover).not.toBe("function");

    root.querySelector<HTMLButtonElement>("#btn-mute")!.click();
    expect(fallbackToast.classList.contains("opacity-100")).toBe(true);
    expect(fallbackToast.classList.contains("opacity-0")).toBe(false);

    vi.advanceTimersByTime(3200);
    expect(fallbackToast.classList.contains("opacity-0")).toBe(true);
    expect(fallbackToast.classList.contains("opacity-100")).toBe(false);

    disposeFallback();
    vi.useRealTimers();
  });

  it("anchors #toast-banner at the bottom with upward motion, 12px #lobby-start-bar clearance, and modal offset reset", async () => {
    vi.useFakeTimers();

    const mainCss = readFileSync(resolve(process.cwd(), "src/styles/main.css"), "utf8");
    const popoverRuleMatch = mainCss.match(/\.namesis-toast-popover\s*\{[\s\S]*?\}/);
    expect(popoverRuleMatch).not.toBeNull();
    const popoverRule = popoverRuleMatch![0];
    expect(popoverRule).toContain("top: auto;");
    expect(popoverRule).toContain(
      "bottom: var(--namesis-toast-bottom-offset, calc(env(safe-area-inset-bottom, 0px) + 1rem));",
    );
    expect(popoverRule).toContain("pointer-events: none;");
    expect(popoverRule).not.toContain("env(safe-area-inset-top");

    const reducedMotionMatch = mainCss.match(
      /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[\s\S]*?\.namesis-toast-popover\s*\{[\s\S]*?\}/,
    );
    expect(reducedMotionMatch).not.toBeNull();
    expect(reducedMotionMatch![0]).toContain("transform: none !important;");
    expect(reducedMotionMatch![0]).toContain("transition: none !important;");

    const writeTextMock = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: writeTextMock },
    });

    const dispose = mountNamesisApp(root);
    const toastRegion = root.querySelector<HTMLElement>("#toast-region")!;
    const toastBanner = root.querySelector<HTMLElement>("#toast-banner")!;

    // Initial hidden state uses positive translate-y-2 so it slides up from below
    expect(toastBanner.classList.contains("opacity-0")).toBe(true);
    expect(toastBanner.classList.contains("translate-y-2")).toBe(true);
    expect(toastBanner.classList.contains("-translate-y-2")).toBe(false);

    // On Home screen (no #lobby-start-bar), bottom offset custom property is unset
    const muteBtn = root.querySelector<HTMLButtonElement>("#btn-mute")!;
    muteBtn.click();
    expect(toastBanner.classList.contains("opacity-100")).toBe(true);
    expect(toastBanner.classList.contains("translate-y-0")).toBe(true);
    expect(toastBanner.classList.contains("translate-y-2")).toBe(false);
    expect(toastBanner.style.getPropertyValue("--namesis-toast-bottom-offset")).toBe("");

    // Dismiss restores translate-y-2 (slides back down)
    vi.advanceTimersByTime(3200);
    expect(toastBanner.classList.contains("opacity-0")).toBe(true);
    expect(toastBanner.classList.contains("translate-y-2")).toBe(true);
    expect(toastBanner.classList.contains("-translate-y-2")).toBe(false);

    // Create a host party room -> #lobby-start-bar is visible
    root.querySelector<HTMLButtonElement>("#btn-create-room")!.click();
    const startBar = root.querySelector<HTMLElement>("#lobby-start-bar")!;
    expect(startBar).not.toBeNull();
    vi.spyOn(startBar, "getBoundingClientRect").mockReturnValue({
      x: 0,
      y: 755.6,
      width: 390,
      height: 88.4,
      top: 755.6,
      right: 390,
      bottom: 844,
      left: 0,
      toJSON: () => ({}),
    });

    // Triggering toast on host lobby clears #lobby-start-bar by at least 12px (ceil(88.4) + 12 = 101px)
    muteBtn.click();
    expect(toastBanner.parentElement).toBe(toastRegion);
    expect(toastBanner.style.getPropertyValue("--namesis-toast-bottom-offset")).toBe("101px");

    // Opening how-to-play modal on host lobby and triggering toast mounts inside <dialog> and resets sticky-bar offset
    root.querySelector<HTMLButtonElement>("#btn-how-to-play")!.click();
    const dialog = root.querySelector<HTMLDialogElement>("#modal-how-to-play")!;
    expect(dialog).not.toBeNull();

    muteBtn.click();
    expect(toastBanner.parentElement).toBe(dialog);
    expect(toastBanner.style.getPropertyValue("--namesis-toast-bottom-offset")).toBe("");

    // Closing modal while on host lobby restores clearance above #lobby-start-bar
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(root.querySelector("#modal-how-to-play")).toBeNull();
    expect(toastBanner.parentElement).toBe(toastRegion);
    expect(toastBanner.style.getPropertyValue("--namesis-toast-bottom-offset")).toBe("101px");

    // Exiting back to Home removes #lobby-start-bar and clears offset on next toast
    root.querySelector<HTMLButtonElement>("#btn-exit-room")!.click();
    root.querySelector<HTMLButtonElement>("#btn-confirm-exit")!.click();
    expect(root.querySelector("#lobby-start-bar")).toBeNull();
    muteBtn.click();
    expect(toastBanner.style.getPropertyValue("--namesis-toast-bottom-offset")).toBe("");

    dispose();
    vi.useRealTimers();
  });

  it("shows temporary 2s inline checkmark + 'הועתק!' confirmation on invite copy and share fallback buttons", async () => {
    vi.useFakeTimers();

    const writeTextMock = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: writeTextMock },
    });
    Object.defineProperty(navigator, "share", {
      configurable: true,
      value: undefined,
    });

    const onNotify = vi.fn();
    const modal = openRoomInviteModal(root, {
      roomCode: "TOP99",
      baseUrl: "https://namesis.app/",
      onNotify,
    });

    const copyCodeBtn = root.querySelector<HTMLButtonElement>("#btn-modal-copy-code")!;
    const copyLinkBtn = root.querySelector<HTMLButtonElement>("#btn-modal-copy-invite")!;
    const shareBtn = root.querySelector<HTMLButtonElement>("#btn-modal-share-invite")!;

    // 1. Copy room code button
    expect(copyCodeBtn.textContent?.trim()).toBe("העתק");
    copyCodeBtn.click();
    await Promise.resolve();
    await Promise.resolve();
    expect(copyCodeBtn.textContent?.trim()).toBe("הועתק!");
    expect(copyCodeBtn.dataset.copied).toBe("true");
    expect(copyCodeBtn.querySelector("svg")).not.toBeNull();
    expect(onNotify).toHaveBeenCalledWith("קוד החדר הועתק!");

    // 2. Copy invite link button
    expect(copyLinkBtn.textContent?.trim()).toBe("העתק קישור להזמנה");
    copyLinkBtn.click();
    await Promise.resolve();
    await Promise.resolve();
    expect(copyLinkBtn.textContent?.trim()).toBe("הועתק!");
    expect(copyLinkBtn.dataset.copied).toBe("true");

    // 3. Share button clipboard fallback (honest Copy Invite label on non-Web-Share browsers)
    expect(shareBtn.textContent?.trim()).toBe("העתק הזמנה");
    shareBtn.click();
    await Promise.resolve();
    await Promise.resolve();
    expect(shareBtn.textContent?.trim()).toBe("הועתק!");
    expect(shareBtn.dataset.copied).toBe("true");
    expect(writeTextMock).toHaveBeenLastCalledWith(expect.stringContaining("TOP99"));

    // After 2 seconds, all buttons restore their original labels and aria-label
    vi.advanceTimersByTime(2000);
    expect(copyCodeBtn.textContent?.trim()).toBe("העתק");
    expect(copyCodeBtn.getAttribute("aria-label")).toBe("העתק קוד חדר");
    expect(copyCodeBtn.dataset.copied).toBeUndefined();
    expect(copyLinkBtn.textContent?.trim()).toBe("העתק קישור להזמנה");
    expect(copyLinkBtn.dataset.copied).toBeUndefined();
    expect(shareBtn.textContent?.trim()).toBe("העתק הזמנה");
    expect(shareBtn.dataset.copied).toBeUndefined();

    // Failed clipboard copy should not flash 'הועתק!'
    writeTextMock.mockRejectedValueOnce(new Error("denied"));
    const execCommandSpy = vi.fn(() => false);
    Object.defineProperty(document, "execCommand", {
      configurable: true,
      value: execCommandSpy,
    });
    copyCodeBtn.click();
    await Promise.resolve();
    await Promise.resolve();
    expect(copyCodeBtn.textContent?.trim()).toBe("העתק");
    expect(copyCodeBtn.dataset.copied).toBeUndefined();

    modal.close();
    vi.useRealTimers();
  });
});

describe("Context-aware Solo exit, Party upgrade, and host copy", () => {
  let root: HTMLElement;

  beforeEach(() => {
    window.history.replaceState({}, "", "/");
    localStorage.clear();
    sessionStorage.clear();
    root = document.createElement("div");
    document.body.appendChild(root);
  });

  afterEach(() => {
    vi.useRealTimers();
    root.remove();
    window.history.replaceState({}, "", "/");
    localStorage.clear();
    sessionStorage.clear();
  });

  it("renders Solo-specific copy in openExitConfirmModal when soloMode is true and preserves Party copy otherwise", () => {
    const onConfirmSolo = vi.fn();
    openExitConfirmModal(root, { isHost: true, soloMode: true, onConfirm: onConfirmSolo });
    const soloDialog = root.querySelector<HTMLDialogElement>("#modal-exit-confirm");
    expect(soloDialog).not.toBeNull();
    expect(soloDialog?.querySelector("#modal-exit-confirm-title")?.textContent).toBe(
      "יציאה מהמשחק?",
    );
    expect(soloDialog?.textContent).not.toContain("חדר");
    expect(soloDialog?.textContent).not.toContain("לנתק");
    expect(soloDialog?.textContent).not.toContain("שחקנים");
    expect(soloDialog?.querySelector("#btn-confirm-exit")?.textContent).toContain(
      "יציאה למסך הבית",
    );
    soloDialog?.querySelector<HTMLButtonElement>("#btn-confirm-exit")?.click();
    expect(onConfirmSolo).toHaveBeenCalledTimes(1);

    // Party host copy remains unchanged
    const onConfirmPartyHost = vi.fn();
    openExitConfirmModal(root, { isHost: true, onConfirm: onConfirmPartyHost });
    const hostDialog = root.querySelector<HTMLDialogElement>("#modal-exit-confirm");
    expect(hostDialog?.querySelector("#modal-exit-confirm-title")?.textContent).toBe("סגירת החדר?");
    expect(hostDialog?.textContent).toContain("תסגור את החדר ותנתק את כל השחקנים המחוברים");
    expect(hostDialog?.querySelector("#btn-confirm-exit")?.textContent).toContain("סגירת החדר");
    hostDialog?.querySelector<HTMLButtonElement>("#btn-confirm-exit")?.click();
    expect(onConfirmPartyHost).toHaveBeenCalledTimes(1);

    // Party guest copy remains unchanged
    const onConfirmGuest = vi.fn();
    openExitConfirmModal(root, { isHost: false, onConfirm: onConfirmGuest });
    const guestDialog = root.querySelector<HTMLDialogElement>("#modal-exit-confirm");
    expect(guestDialog?.querySelector("#modal-exit-confirm-title")?.textContent).toBe(
      "עזיבת המשחק?",
    );
    expect(guestDialog?.textContent).toContain("לעזוב את החדר");
    expect(guestDialog?.querySelector("#btn-confirm-exit")?.textContent).toContain("עזיבת החדר");
    guestDialog?.querySelector<HTMLButtonElement>("#btn-confirm-exit")?.click();
    expect(onConfirmGuest).toHaveBeenCalledTimes(1);
  });

  it("renders single-player replay copy on Podium #btn-play-again when soloMode is true and keeps Party copy otherwise", () => {
    const room = createRoomState("SOLO1");
    room.phase = "podium";
    room.players = {
      p1: {
        id: "p1",
        nickname: "שירה",
        score: 250,
        isBot: false,
        isHost: true,
        connected: true,
        joinedMidRound: false,
        streak: 1,
        validRounds: 3,
        firstPlaceCount: 2,
        bestRarityCount: 150,
      },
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
      { soloMode: true },
    );
    const soloPlayAgain = soloPodium.element.querySelector<HTMLButtonElement>("#btn-play-again");
    expect(soloPlayAgain?.textContent?.trim()).toBe("משחק חדש");
    expect(soloPlayAgain?.textContent).not.toContain("חדר");

    const partyPodium = createPodiumScreen(room, "host", "p1", "https://namesis.app/", {
      onPlayAgain: vi.fn(),
      onReturnHome: vi.fn(),
      onNotify: vi.fn(),
      onPlayCue: vi.fn(),
    });
    const partyPlayAgain = partyPodium.element.querySelector<HTMLButtonElement>("#btn-play-again");
    expect(partyPlayAgain?.textContent?.trim()).toBe("משחק חדש באותו חדר");
  });

  it("exits Solo Lobby and Solo Podium in one click without modal, prompts with Solo copy mid-match, and preserves Party host confirm dialog", async () => {
    vi.useFakeTimers();
    const dispose = mountNamesisApp(root);

    // 1. Solo Lobby -> 1-click exit returns to Home with no modal
    root.querySelector<HTMLButtonElement>("#btn-solo-quick-play")!.click();
    const exitBtn = root.querySelector<HTMLButtonElement>("#btn-exit-room")!;
    expect(exitBtn.getAttribute("aria-label")).toBe("יציאה מהמשחק");
    exitBtn.click();
    expect(root.querySelector("#modal-exit-confirm")).toBeNull();
    expect(root.querySelector("#btn-solo-quick-play")).not.toBeNull();

    // 2. Party Lobby -> header aria-label restores room copy and exit opens room-closing modal
    root.querySelector<HTMLButtonElement>("#btn-create-room")!.click();
    expect(exitBtn.getAttribute("aria-label")).toBe("יציאה מהחדר");
    exitBtn.click();
    const partyModal = root.querySelector("#modal-exit-confirm");
    expect(partyModal).not.toBeNull();
    expect(partyModal?.textContent).toContain("סגירת החדר?");
    partyModal?.querySelector<HTMLButtonElement>("#btn-confirm-exit")?.click();
    expect(root.querySelector("#btn-solo-quick-play")).not.toBeNull();

    // 3. Active Solo match (countdown, input, results) -> opens Solo-specific confirm modal
    root.querySelector<HTMLButtonElement>("#btn-solo-quick-play")!.click();
    // Choose 3 rounds & 20s timer
    root.querySelector<HTMLInputElement>('input[name="lobby-rounds"][value="3"]')!.click();
    root.querySelector<HTMLInputElement>('input[name="lobby-timer"][value="20"]')!.click();

    // Start game -> countdown phase
    root.querySelector<HTMLButtonElement>("#btn-start-game")!.click();
    exitBtn.click();
    let soloModal = root.querySelector("#modal-exit-confirm");
    expect(soloModal).not.toBeNull();
    expect(soloModal?.querySelector("#modal-exit-confirm-title")?.textContent).toBe(
      "יציאה מהמשחק?",
    );
    expect(soloModal?.textContent).not.toContain("חדר");
    expect(soloModal?.textContent).not.toContain("לנתק");
    // Cancel to continue playing
    soloModal?.querySelector<HTMLButtonElement>("button:not(#btn-confirm-exit)")?.click();

    // Advance into input phase
    await vi.advanceTimersByTimeAsync(3_500);
    expect(root.querySelector("#inp-guess")).not.toBeNull();
    exitBtn.click();
    soloModal = root.querySelector("#modal-exit-confirm");
    expect(soloModal).not.toBeNull();
    expect(soloModal?.textContent).not.toContain("חדר");
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));

    // Play through 3 rounds to reach Solo Podium
    for (let round = 1; round <= 3; round += 1) {
      await vi.advanceTimersByTimeAsync(21_000);
      expect(root.textContent).toContain("חשיפת הנדירות");

      if (round === 1) {
        // Results phase -> opens Solo-specific confirm modal
        exitBtn.click();
        soloModal = root.querySelector("#modal-exit-confirm");
        expect(soloModal).not.toBeNull();
        expect(soloModal?.textContent).not.toContain("חדר");
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      }

      root.querySelector<HTMLButtonElement>("#btn-skip-reveal")?.click();
      root.querySelector<HTMLButtonElement>("#btn-next-round")!.click();
      if (round < 3) {
        await vi.advanceTimersByTimeAsync(3_500);
      }
    }

    // Now on Solo Podium
    const playAgainBtn = root.querySelector<HTMLButtonElement>("#btn-play-again");
    expect(playAgainBtn?.textContent?.trim()).toBe("משחק חדש");
    expect(playAgainBtn?.textContent).not.toContain("חדר");

    // Clicking play again in Solo shows single-player restart toast without room phrasing
    playAgainBtn!.click();
    expect(root.querySelector("#toast-banner")?.textContent).toBe("מוכנים למשחק חדש!");
    expect(root.querySelector("#toast-banner")?.textContent).not.toContain("חדר");

    // Advance back to podium via quick 1-click check on Solo Podium exit
    // (Play again returned us to Solo Lobby; start 3 rounds quickly again is unnecessary—let's verify exit on Podium separately below)
    dispose();
  });

  it("exits Solo Podium directly on #btn-exit-room click without opening confirmation modal", async () => {
    vi.useFakeTimers();
    const dispose = mountNamesisApp(root);

    root.querySelector<HTMLButtonElement>("#btn-solo-quick-play")!.click();
    root.querySelector<HTMLInputElement>('input[name="lobby-rounds"][value="3"]')!.click();
    root.querySelector<HTMLInputElement>('input[name="lobby-timer"][value="20"]')!.click();

    root.querySelector<HTMLButtonElement>("#btn-start-game")!.click();
    for (let round = 1; round <= 3; round += 1) {
      await vi.advanceTimersByTimeAsync(3_500);
      await vi.advanceTimersByTimeAsync(21_000);
      root.querySelector<HTMLButtonElement>("#btn-skip-reveal")?.click();
      root.querySelector<HTMLButtonElement>("#btn-next-round")!.click();
    }

    expect(root.querySelector("#podium-grid")).not.toBeNull();
    root.querySelector<HTMLButtonElement>("#btn-exit-room")!.click();
    expect(root.querySelector("#modal-exit-confirm")).toBeNull();
    expect(root.querySelector("#btn-solo-quick-play")).not.toBeNull();

    dispose();
  });

  it("exits Solo Podium directly on #btn-podium-home click without opening confirmation modal", async () => {
    vi.useFakeTimers();
    const dispose = mountNamesisApp(root);

    root.querySelector<HTMLButtonElement>("#btn-solo-quick-play")!.click();
    root.querySelector<HTMLInputElement>('input[name="lobby-rounds"][value="3"]')!.click();
    root.querySelector<HTMLInputElement>('input[name="lobby-timer"][value="20"]')!.click();

    root.querySelector<HTMLButtonElement>("#btn-start-game")!.click();
    for (let round = 1; round <= 3; round += 1) {
      await vi.advanceTimersByTimeAsync(3_500);
      await vi.advanceTimersByTimeAsync(21_000);
      root.querySelector<HTMLButtonElement>("#btn-skip-reveal")?.click();
      root.querySelector<HTMLButtonElement>("#btn-next-round")!.click();
    }

    expect(root.querySelector("#podium-grid")).not.toBeNull();
    root.querySelector<HTMLButtonElement>("#btn-podium-home")!.click();
    expect(root.querySelector("#modal-exit-confirm")).toBeNull();
    expect(root.querySelector("#btn-solo-quick-play")).not.toBeNull();

    dispose();
  });

  it("confirms Party host #btn-podium-home exit before closing the room", async () => {
    vi.useFakeTimers();
    const dispose = mountNamesisApp(root);

    root.querySelector<HTMLButtonElement>("#btn-create-room")!.click();
    root.querySelector<HTMLInputElement>('input[name="lobby-rounds"][value="3"]')!.click();
    root.querySelector<HTMLInputElement>('input[name="lobby-timer"][value="20"]')!.click();
    root.querySelector<HTMLButtonElement>("#btn-add-bot")!.click();
    root.querySelector<HTMLButtonElement>("#btn-add-bot")!.click();

    root.querySelector<HTMLButtonElement>("#btn-start-game")!.click();
    for (let round = 1; round <= 3; round += 1) {
      await vi.advanceTimersByTimeAsync(3_500);
      await vi.advanceTimersByTimeAsync(21_000);
      root.querySelector<HTMLButtonElement>("#btn-skip-reveal")?.click();
      root.querySelector<HTMLButtonElement>("#btn-next-round")!.click();
    }

    expect(root.querySelector("#podium-grid")).not.toBeNull();
    root.querySelector<HTMLButtonElement>("#btn-podium-home")!.click();

    const modal = root.querySelector("#modal-exit-confirm");
    expect(modal).not.toBeNull();
    expect(modal?.querySelector("#modal-exit-confirm-title")?.textContent).toBe("סגירת החדר?");
    expect(root.querySelector("#podium-grid")).not.toBeNull();

    // Cancel keeps host on the Party podium
    modal?.querySelector<HTMLButtonElement>("button:not(#btn-confirm-exit)")?.click();
    expect(root.querySelector("#modal-exit-confirm")).toBeNull();
    expect(root.querySelector("#podium-grid")).not.toBeNull();

    // Confirm closes the room and returns to Home
    root.querySelector<HTMLButtonElement>("#btn-podium-home")!.click();
    root.querySelector<HTMLButtonElement>("#btn-confirm-exit")!.click();
    expect(root.querySelector("#modal-exit-confirm")).toBeNull();
    expect(root.querySelector("#btn-create-room")).not.toBeNull();

    dispose();
  });

  it("confirms Party guest #btn-podium-home exit before leaving the room", () => {
    type ClientCbs = Parameters<typeof createClientTransport>[0];
    let capturedCallbacks: ClientCbs | null = null;
    const leaveMock = vi.fn();
    vi.mocked(createClientTransport).mockImplementationOnce((cbs) => {
      capturedCallbacks = cbs;
      return {
        get status() {
          return "ready" as const;
        },
        get isLocalTab() {
          return false;
        },
        get reconnectState() {
          return {
            state: "idle" as const,
            attempt: 0,
            maxAttempts: 3,
            reason: null,
          };
        },
        connect: vi.fn(),
        reconnect: vi.fn(() => true),
        submitGuess: vi.fn(() => Promise.resolve(true)),
        leave: leaveMock,
        dispose: vi.fn(),
      };
    });

    const dispose = mountNamesisApp(root);
    const codeInput = root.querySelector<HTMLInputElement>("#inp-room")!;
    const nickInput = root.querySelector<HTMLInputElement>("#inp-nick")!;
    codeInput.value = "PODM1";
    nickInput.value = "נועה";
    codeInput
      .closest("form")!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));

    const podiumRoom = createRoomState("PODM1", { hostPlays: false, roundsCount: 3 });
    podiumRoom.phase = "podium";
    podiumRoom.round = 3;
    podiumRoom.players["p_noa"] = makePlayer({ id: "p_noa", nickname: "נועה", score: 250 });
    podiumRoom.players["p_other"] = makePlayer({ id: "p_other", nickname: "איתי", score: 180 });

    capturedCallbacks!.onJoinAck({
      type: "JOIN_ACK",
      accepted: true,
      playerId: "p_noa",
      assignedNickname: "נועה",
      room: podiumRoom,
    });

    expect(root.querySelector("#podium-grid")).not.toBeNull();
    root.querySelector<HTMLButtonElement>("#btn-podium-home")!.click();

    const modal = root.querySelector("#modal-exit-confirm");
    expect(modal).not.toBeNull();
    expect(modal?.querySelector("#modal-exit-confirm-title")?.textContent).toBe("עזיבת המשחק?");
    expect(leaveMock).not.toHaveBeenCalled();

    // Cancel keeps guest on podium
    modal?.querySelector<HTMLButtonElement>("button:not(#btn-confirm-exit)")?.click();
    expect(root.querySelector("#modal-exit-confirm")).toBeNull();
    expect(root.querySelector("#podium-grid")).not.toBeNull();

    // Confirm leaves room and returns to Home
    root.querySelector<HTMLButtonElement>("#btn-podium-home")!.click();
    root.querySelector<HTMLButtonElement>("#btn-confirm-exit")!.click();
    expect(leaveMock).toHaveBeenCalledTimes(1);
    expect(root.querySelector("#btn-create-room")).not.toBeNull();

    dispose();
  });

  it("guards browser Back via popstate in Party rooms and active Solo matches while keeping Home and Solo lobby/podium unblocked", async () => {
    vi.useFakeTimers();
    const pushStateSpy = vi.spyOn(window.history, "pushState");
    const replaceStateSpy = vi.spyOn(window.history, "replaceState");

    const dispose = mountNamesisApp(root);

    // 1. On Home screen, popstate is unblocked and does not push state or open modal
    const initialPushCount = pushStateSpy.mock.calls.length;
    window.dispatchEvent(new PopStateEvent("popstate"));
    expect(pushStateSpy.mock.calls.length).toBe(initialPushCount);
    expect(root.querySelector("#modal-exit-confirm")).toBeNull();

    // 2. Entering Party lobby pushes one sentinel history entry; popstate opens confirm modal and does not stack duplicates
    root.querySelector<HTMLButtonElement>("#btn-create-room")!.click();
    expect(pushStateSpy.mock.calls.length).toBe(initialPushCount + 1);
    expect(pushStateSpy.mock.calls[initialPushCount]?.[0]).toMatchObject({
      __namesisRoomGuard: true,
    });

    window.dispatchEvent(new PopStateEvent("popstate"));
    expect(pushStateSpy.mock.calls.length).toBe(initialPushCount + 2);
    expect(root.querySelectorAll("#modal-exit-confirm").length).toBe(1);
    expect(root.querySelector("#modal-exit-confirm-title")?.textContent).toBe("סגירת החדר?");

    // Repeated popstate while modal is open re-pushes sentinel without stacking duplicate modals
    window.dispatchEvent(new PopStateEvent("popstate"));
    expect(pushStateSpy.mock.calls.length).toBe(initialPushCount + 3);
    expect(root.querySelectorAll("#modal-exit-confirm").length).toBe(1);

    // Confirming exit returns to Home and preserves history.state on replaceState
    root.querySelector<HTMLButtonElement>("#btn-confirm-exit")!.click();
    expect(root.querySelector("#btn-create-room")).not.toBeNull();
    expect(replaceStateSpy).toHaveBeenCalled();

    // Back on Home, popstate does not open modal or push sentinel
    const afterHomePushCount = pushStateSpy.mock.calls.length;
    window.dispatchEvent(new PopStateEvent("popstate"));
    expect(pushStateSpy.mock.calls.length).toBe(afterHomePushCount);
    expect(root.querySelector("#modal-exit-confirm")).toBeNull();

    // 3. Solo lobby -> popstate exits directly to Home without modal
    root.querySelector<HTMLButtonElement>("#btn-solo-quick-play")!.click();
    const afterSoloLobbyPushCount = pushStateSpy.mock.calls.length;
    expect(afterSoloLobbyPushCount).toBe(afterHomePushCount + 1);

    window.dispatchEvent(new PopStateEvent("popstate"));
    expect(pushStateSpy.mock.calls.length).toBe(afterSoloLobbyPushCount);
    expect(root.querySelector("#modal-exit-confirm")).toBeNull();
    expect(root.querySelector("#btn-solo-quick-play")).not.toBeNull();

    // 4. Active Solo match -> popstate opens Solo confirmation modal; Solo podium -> popstate exits directly
    root.querySelector<HTMLButtonElement>("#btn-solo-quick-play")!.click();
    root.querySelector<HTMLInputElement>('input[name="lobby-rounds"][value="3"]')!.click();
    root.querySelector<HTMLInputElement>('input[name="lobby-timer"][value="20"]')!.click();
    root.querySelector<HTMLButtonElement>("#btn-start-game")!.click();

    const activeSoloPushCount = pushStateSpy.mock.calls.length;
    window.dispatchEvent(new PopStateEvent("popstate"));
    expect(pushStateSpy.mock.calls.length).toBe(activeSoloPushCount + 1);
    expect(root.querySelector("#modal-exit-confirm-title")?.textContent).toBe("יציאה מהמשחק?");
    root
      .querySelector<HTMLButtonElement>("#modal-exit-confirm button:not(#btn-confirm-exit)")!
      .click();

    for (let round = 1; round <= 3; round += 1) {
      await vi.advanceTimersByTimeAsync(3_500);
      await vi.advanceTimersByTimeAsync(21_000);
      root.querySelector<HTMLButtonElement>("#btn-skip-reveal")?.click();
      root.querySelector<HTMLButtonElement>("#btn-next-round")!.click();
    }

    expect(root.querySelector("#podium-grid")).not.toBeNull();
    const soloPodiumPushCount = pushStateSpy.mock.calls.length;
    window.dispatchEvent(new PopStateEvent("popstate"));
    expect(pushStateSpy.mock.calls.length).toBe(soloPodiumPushCount);
    expect(root.querySelector("#modal-exit-confirm")).toBeNull();
    expect(root.querySelector("#btn-solo-quick-play")).not.toBeNull();

    // 5. Dispose cleans up popstate listener
    root.querySelector<HTMLButtonElement>("#btn-create-room")!.click();
    const beforeDisposePushCount = pushStateSpy.mock.calls.length;
    dispose();
    window.dispatchEvent(new PopStateEvent("popstate"));
    expect(pushStateSpy.mock.calls.length).toBe(beforeDisposePushCount);

    pushStateSpy.mockRestore();
    replaceStateSpy.mockRestore();
  });

  it("preserves nickname, Spicy mode, 3 rounds, 20s timer, and host-plays when upgrading Solo Lobby to Party mode", () => {
    const hostTransportMock = vi.mocked(createHostTransport);
    hostTransportMock.mockClear();

    const dispose = mountNamesisApp(root);
    root.querySelector<HTMLButtonElement>("#btn-solo-quick-play")!.click();

    // Configure nickname, Spicy mode, 3 rounds, 20s timer
    const soloNickInput = root.querySelector<HTMLInputElement>("#inp-host-nick")!;
    soloNickInput.value = "שירה";
    soloNickInput.dispatchEvent(new Event("input", { bubbles: true }));

    root.querySelector<HTMLButtonElement>("#btn-mode-spicy")!.click();

    root.querySelector<HTMLInputElement>('input[name="lobby-rounds"][value="3"]')!.click();
    root.querySelector<HTMLInputElement>('input[name="lobby-timer"][value="20"]')!.click();

    // Verify approved Solo Party upgrade bar copy
    const switchBtn = root.querySelector<HTMLButtonElement>("#btn-switch-to-party")!;
    expect(switchBtn.textContent).toContain("פתח חדר מסיבה עם ההגדרות שלך");
    expect(switchBtn.textContent).toContain("הכינוי, מצב המשחק וההגדרות יישמרו בחדר החדש");

    // Upgrade to Party mode
    switchBtn.click();

    // Fresh hostTransport initialized, live Party Lobby rendered with QR & room code
    expect(hostTransportMock).toHaveBeenCalledTimes(1);
    expect(root.querySelector("#lobby-room-code")).not.toBeNull();
    expect(root.querySelector("#peer-status-badge")?.textContent).toContain("חיבור חי");
    expect(
      root.querySelector<HTMLButtonElement>("#btn-exit-room")?.getAttribute("aria-label"),
    ).toBe("יציאה מהחדר");

    // Host-plays is enabled with the Solo nickname enrolled as a participant
    const hostPlaysToggle = root.querySelector<HTMLButtonElement>("#btn-toggle-host-plays")!;
    expect(hostPlaysToggle.getAttribute("aria-checked")).toBe("true");
    expect(root.querySelector<HTMLInputElement>("#inp-host-nick")?.value).toBe("שירה");
    expect(root.querySelector("#player-list")?.textContent).toContain("שירה");

    // Spicy mode, 3 rounds, and 20s timer are all preserved
    expect(root.querySelector("#btn-mode-spicy")?.getAttribute("aria-pressed")).toBe("true");
    expect(
      root.querySelector<HTMLInputElement>('input[name="lobby-rounds"][value="3"]')?.checked,
    ).toBe(true);
    expect(
      root.querySelector<HTMLInputElement>('input[name="lobby-timer"][value="20"]')?.checked,
    ).toBe(true);

    // Confirmation toast indicates settings carried over
    expect(root.querySelector("#toast-banner")?.textContent).toContain("ההגדרות");

    dispose();
  });

  it("uses single-player wording for Solo bot limit and bot removal toasts while keeping Party wording unchanged", () => {
    const dispose = mountNamesisApp(root);

    // Solo mode: add bots past max (starts with 3, add 3 more -> 6, then 1 more -> limit toast)
    root.querySelector<HTMLButtonElement>("#btn-solo-quick-play")!.click();
    const addBotBtn = root.querySelector<HTMLButtonElement>("#btn-add-bot")!;
    addBotBtn.click();
    addBotBtn.click();
    addBotBtn.click();
    // Force click even when disabled? No, check removal toast first, then check Party mode too.
    // Remove a bot in Solo mode -> single-player removal toast
    const kickBtn = root.querySelector<HTMLButtonElement>("#player-list button")!;
    kickBtn.click();
    const soloRemoveToast = root.querySelector("#toast-banner")?.textContent ?? "";
    expect(soloRemoveToast).toContain("הוסר/ה מהמשחק");
    expect(soloRemoveToast).not.toContain("חדר");

    // Fill back to 6 bots and click add-bot with disabled bypassed to trigger max-bot toast handler
    addBotBtn.click();
    addBotBtn.disabled = false;
    addBotBtn.click();
    const soloLimitToast = root.querySelector("#toast-banner")?.textContent ?? "";
    expect(soloLimitToast).toBe("הגעת למקסימום הבוטים במשחק (6)");
    expect(soloLimitToast).not.toContain("חדר");

    // Return to Home (1-click in Solo Lobby) and verify Party mode toasts remain unchanged
    root.querySelector<HTMLButtonElement>("#btn-exit-room")!.click();
    root.querySelector<HTMLButtonElement>("#btn-create-room")!.click();
    root.querySelector<HTMLButtonElement>("#btn-add-3-bots")!.click();
    root.querySelector<HTMLButtonElement>("#btn-add-3-bots")!.click();
    const partyAddBotsBtn = root.querySelector<HTMLButtonElement>("#btn-add-3-bots")!;
    partyAddBotsBtn.disabled = false;
    partyAddBotsBtn.click();
    expect(root.querySelector("#toast-banner")?.textContent).toBe("הגעתם למקסימום הבוטים בחדר (6)");

    const partyKickBtn = root.querySelector<HTMLButtonElement>("#player-list button")!;
    partyKickBtn.click();
    expect(root.querySelector("#toast-banner")?.textContent).toContain("הוסר/ה מהחדר");

    dispose();
  });
});

describe("Podium Second-Card Highlight States", () => {
  const makePodiumCallbacks = () => ({
    onPlayAgain: vi.fn(),
    onReturnHome: vi.fn(),
    onNotify: vi.fn(),
    onPlayCue: vi.fn(),
  });

  const makePodiumRoom = (): RoomState => {
    const room = createRoomState("POD99", { hostPlays: false });
    room.phase = "podium";
    room.players["p1"] = makePlayer({ id: "p1", nickname: "יעל", score: 100, validRounds: 1 });
    room.players["p2"] = makePlayer({ id: "p2", nickname: "תומר", score: 70, validRounds: 1 });
    return room;
  };

  const getSecondHighlightCard = (podiumEl: HTMLElement): HTMLElement => {
    const highlightsSection = podiumEl.querySelector('section[aria-label="שיאי המשחק"]');
    const cards = highlightsSection?.querySelectorAll("article");
    expect(cards?.length).toBe(3);
    return cards![1] as HTMLElement;
  };

  it("renders big blunder (count >= 5000) with most-common header even when duplicate collisions exist", () => {
    const room = makePodiumRoom();
    room.mostCommonOverall = {
      name: "דוד",
      count: 94200,
      playerId: "p2",
      nickname: "תומר",
      round: 2,
    };
    room.totalDuplicateCollisions = 3;

    const podium = createPodiumScreen(
      room,
      "host",
      null,
      "https://namesis.app/?room=POD99",
      makePodiumCallbacks(),
    );
    const secondCard = getSecondHighlightCard(podium.element);

    expect(secondCard.textContent).toContain("השם הכי נפוץ 😅");
    expect(secondCard.textContent).not.toContain("טלפתיה במשחק 💥");
    expect(secondCard.textContent).toContain("דוד");
    expect(secondCard.textContent).toContain("94,200 בישראל • תומר");
  });

  it("renders duplicate telepathy fallback when count < 5000 and collisions > 0", () => {
    const room = makePodiumRoom();
    room.mostCommonOverall = {
      name: "נועה",
      count: 4999,
      playerId: "p1",
      nickname: "יעל",
      round: 1,
    };
    room.totalDuplicateCollisions = 2;

    const podium = createPodiumScreen(
      room,
      "host",
      null,
      "https://namesis.app/?room=POD99",
      makePodiumCallbacks(),
    );
    const secondCard = getSecondHighlightCard(podium.element);

    expect(secondCard.textContent).toContain("טלפתיה במשחק 💥");
    expect(secondCard.textContent).not.toContain("השם הכי נפוץ 😅");
    expect(secondCard.textContent).toContain("2 התנגשויות");
    expect(secondCard.textContent).toContain("בחרתם בדיוק את אותם שמות!");
    expect(secondCard.textContent).not.toContain("נועה");
  });

  it("renders sub-5,000 most-common fallback when totalDuplicateCollisions is zero", () => {
    const room = makePodiumRoom();
    room.mostCommonOverall = {
      name: "עתליה",
      count: 885,
      playerId: "p1",
      nickname: "יעל",
      round: 1,
    };
    room.totalDuplicateCollisions = 0;

    const podium = createPodiumScreen(
      room,
      "host",
      null,
      "https://namesis.app/?room=POD99",
      makePodiumCallbacks(),
    );
    const secondCard = getSecondHighlightCard(podium.element);

    expect(secondCard.textContent).toContain("השם הכי נפוץ 😅");
    expect(secondCard.textContent).not.toContain("טלפתיה במשחק 💥");
    expect(secondCard.textContent).toContain("עתליה");
    expect(secondCard.textContent).toContain("885 בישראל • יעל");
  });

  it("renders empty clean-game state when mostCommonOverall is null and collisions is zero", () => {
    const room = makePodiumRoom();
    room.mostCommonOverall = null;
    room.totalDuplicateCollisions = 0;

    const podium = createPodiumScreen(
      room,
      "host",
      null,
      "https://namesis.app/?room=POD99",
      makePodiumCallbacks(),
    );
    const secondCard = getSecondHighlightCard(podium.element);

    expect(secondCard.textContent).toContain("השם הכי נפוץ 😅");
    expect(secondCard.textContent).not.toContain("טלפתיה במשחק 💥");
    expect(secondCard.textContent).toContain("משחק נקי מפדיחות!");
  });
});

describe("copyToClipboard", () => {
  let originalClipboard: PropertyDescriptor | undefined;

  beforeEach(() => {
    originalClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
  });

  afterEach(() => {
    if (originalClipboard) {
      Object.defineProperty(navigator, "clipboard", originalClipboard);
    } else {
      Reflect.deleteProperty(navigator, "clipboard");
    }
    vi.restoreAllMocks();
  });

  it("writes text via navigator.clipboard.writeText and returns true on success", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    const ok = await copyToClipboard("NAMESIS42");
    expect(ok).toBe(true);
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(writeText).toHaveBeenCalledWith("NAMESIS42");
  });

  it("returns false when navigator.clipboard is unavailable", async () => {
    Object.defineProperty(navigator, "clipboard", {
      value: undefined,
      configurable: true,
    });

    const ok = await copyToClipboard("NAMESIS42");
    expect(ok).toBe(false);
  });

  it("returns false when navigator.clipboard.writeText rejects", async () => {
    const writeText = vi.fn().mockRejectedValue(new Error("NotAllowedError"));
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    const ok = await copyToClipboard("NAMESIS42");
    expect(ok).toBe(false);
    expect(writeText).toHaveBeenCalledTimes(1);
  });

  it("returns false without calling writeText when text is empty", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    const ok = await copyToClipboard("");
    expect(ok).toBe(false);
    expect(writeText).not.toHaveBeenCalled();
  });
});

describe("Auto-Flush Bots & Inline Two-Tap Early Finish Confirmation", () => {
  let root: HTMLElement;

  beforeEach(() => {
    root = document.createElement("div");
    document.body.appendChild(root);
    window.history.replaceState({}, "", "/");
    localStorage.clear();
    sessionStorage.clear();
  });

  afterEach(() => {
    vi.useRealTimers();
    root.remove();
    window.history.replaceState({}, "", "/");
    localStorage.clear();
    sessionStorage.clear();
  });

  it("shows live pending-human count, requires two-tap inline confirmation, supports cancel & 5s auto-reset, and single-taps when only bots remain", () => {
    vi.useFakeTimers();
    const onFinishRoundEarly = vi.fn();

    const room = createRoomState("CONF1", { hostPlays: true, roundDurationSec: 30 });
    room.phase = "input";
    room.roundRemainingMs = 30000;
    room.players["host"] = makePlayer({ id: "host", nickname: "אתה", isHost: true });
    room.players["h1"] = makePlayer({ id: "h1", nickname: "נועה" });
    room.players["h2"] = makePlayer({ id: "h2", nickname: "דניאל" });
    room.players["bot1"] = makePlayer({ id: "bot1", nickname: "יעל (בוט)", isBot: true });
    room.submissions[1] = {
      host: {
        playerId: "host",
        rawName: "אליאב",
        normalizedName: "אליאב",
        submittedAt: Date.now(),
      },
    };
    room.submittedPlayerIds = ["host"];

    const inputView = createInputScreen(room, "host", "host", {
      onSubmitGuess: vi.fn(),
      onFinishRoundEarly,
      onKickPlayer: vi.fn(),
    });
    root.appendChild(inputView.element);

    // Enable early finish immediately because host submitted
    inputView.updateTimer(29000, 30000);

    const earlyBtn = root.querySelector<HTMLButtonElement>("#btn-finish-round-early")!;
    const confirmBar = root.querySelector<HTMLElement>("#early-finish-confirm-bar")!;
    const confirmBtn = root.querySelector<HTMLButtonElement>("#btn-confirm-finish-round-early")!;
    const cancelBtn = root.querySelector<HTMLButtonElement>("#btn-cancel-finish-round-early")!;

    expect(earlyBtn.disabled).toBe(false);
    expect(earlyBtn.hidden).toBe(false);
    expect(confirmBar.hidden).toBe(true);
    expect(earlyBtn.textContent).toContain("סיים סיבוב מוקדם (נותרו 2 שחקנים)");

    // First tap opens inline confirmation bar without ending the round
    earlyBtn.click();
    expect(onFinishRoundEarly).not.toHaveBeenCalled();
    expect(earlyBtn.hidden).toBe(true);
    expect(confirmBar.hidden).toBe(false);
    expect(confirmBar.textContent).toContain(
      "2 שחקנים טרם הגישו ויקבלו 0 נק׳ (הבוטים יושלמו אוטומטית)",
    );
    expect(confirmBtn.textContent).toBe("אישור סיום: 2 שחקנים יקבלו 0 נק׳");
    expect(cancelBtn.textContent).toBe("ביטול");

    // Cancel restores the default button without ending the round
    cancelBtn.click();
    expect(onFinishRoundEarly).not.toHaveBeenCalled();
    expect(earlyBtn.hidden).toBe(false);
    expect(confirmBar.hidden).toBe(true);

    // Re-open confirmation and verify it does NOT auto-dismiss after >5 seconds (WCAG 2.2 SC 2.2.1)
    earlyBtn.focus();
    earlyBtn.click();
    expect(confirmBar.hidden).toBe(false);
    expect(document.activeElement).toBe(cancelBtn);
    vi.advanceTimersByTime(10000);
    expect(confirmBar.hidden).toBe(false);
    expect(earlyBtn.hidden).toBe(true);
    expect(onFinishRoundEarly).not.toHaveBeenCalled();

    // Pressing Escape inside the confirmation bar dismisses it and returns focus to #btn-finish-round-early
    confirmBar.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(confirmBar.hidden).toBe(true);
    expect(earlyBtn.hidden).toBe(false);
    expect(document.activeElement).toBe(earlyBtn);
    expect(onFinishRoundEarly).not.toHaveBeenCalled();

    // Open confirmation, then one human submits -> live count updates to 1
    earlyBtn.click();
    room.submittedPlayerIds = ["host", "h1"];
    inputView.patchRoom(room);
    expect(confirmBar.hidden).toBe(false);
    expect(confirmBtn.textContent).toBe("אישור סיום: שחקן 1 יקבל 0 נק׳");

    // Second human submits -> only bot remains -> confirmation immediately resets & single-tap label appears
    room.submittedPlayerIds = ["host", "h1", "h2"];
    inputView.patchRoom(room);
    expect(confirmBar.hidden).toBe(true);
    expect(earlyBtn.hidden).toBe(false);
    expect(earlyBtn.textContent).toContain("זרז בוטים וסיים עכשיו");

    // Single tap when only bots remain fires onFinishRoundEarly immediately
    earlyBtn.click();
    expect(onFinishRoundEarly).toHaveBeenCalledTimes(1);

    inputView.dispose();
  });

  it("resets inline confirmation on phase=finalizing and preserves #inp-guess identity across live patches", () => {
    vi.useFakeTimers();
    const onFinishRoundEarly = vi.fn();

    const room = createRoomState("CONF2", { hostPlays: true, roundDurationSec: 30 });
    room.phase = "input";
    room.roundRemainingMs = 24000;
    room.players["host"] = makePlayer({ id: "host", nickname: "אתה", isHost: true });
    room.players["h1"] = makePlayer({ id: "h1", nickname: "נועה" });

    const inputView = createInputScreen(room, "host", "host", {
      onSubmitGuess: vi.fn(),
      onFinishRoundEarly,
      onKickPlayer: vi.fn(),
    });
    root.appendChild(inputView.element);

    const guessInput = root.querySelector<HTMLInputElement>("#inp-guess")!;
    guessInput.value = "עת";
    guessInput.focus();

    // After 5s elapsed, host can open early finish even before submitting
    inputView.updateTimer(24000, 30000);
    const earlyBtn = root.querySelector<HTMLButtonElement>("#btn-finish-round-early")!;
    const confirmBar = root.querySelector<HTMLElement>("#early-finish-confirm-bar")!;
    const confirmBtn = root.querySelector<HTMLButtonElement>("#btn-confirm-finish-round-early")!;

    earlyBtn.click();
    expect(confirmBar.hidden).toBe(false);
    expect(root.querySelector("#inp-guess")).toBe(guessInput);
    expect(guessInput.value).toBe("עת");

    // Second tap confirms early finish
    confirmBtn.click();
    expect(onFinishRoundEarly).toHaveBeenCalledTimes(1);
    expect(confirmBar.hidden).toBe(true);

    // Re-open and transition to finalizing -> resets immediately and disables controls
    earlyBtn.click();
    expect(confirmBar.hidden).toBe(false);
    room.phase = "finalizing";
    inputView.patchRoom(room);
    expect(confirmBar.hidden).toBe(true);
    expect(earlyBtn.disabled).toBe(true);
    expect(confirmBtn.disabled).toBe(true);

    // Timer tick during finalizing does not re-enable early finish
    inputView.updateTimer(0, 30000);
    expect(earlyBtn.disabled).toBe(true);

    inputView.dispose();
  });

  it("fast-forwards remaining bots in under 400ms after sole human submits in Solo Quick Play with no no_submission bots", async () => {
    vi.useFakeTimers();
    const dispose = mountNamesisApp(root);

    root.querySelector<HTMLButtonElement>("#btn-solo-quick-play")!.click();
    root.querySelector<HTMLButtonElement>("#btn-start-game")!.click();

    // Advance past 3s countdown into input phase
    await vi.advanceTimersByTimeAsync(3200);

    const guessInput = root.querySelector<HTMLInputElement>("#inp-guess")!;
    expect(guessInput).not.toBeNull();
    guessInput.value = "עתליה";
    guessInput
      .closest("form")!
      .dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));

    // All bots should fast-forward and finish well under 400ms (without waiting 20s)
    await vi.advanceTimersByTimeAsync(450);

    // Results screen should now be rendered with scored bot entries and zero "לא הוגש שם"
    expect(root.querySelector("#btn-next-round")).not.toBeNull();
    expect(root.textContent).not.toContain("לא הוגש שם");

    dispose();
  });

  it("flushes pending bot guesses when host clicks early finish immediately after submitting in multiplayer host room", async () => {
    vi.useFakeTimers();
    const dispose = mountNamesisApp(root);

    root.querySelector<HTMLButtonElement>("#btn-create-room")!.click();
    root.querySelector<HTMLButtonElement>("#btn-toggle-host-plays")!.click();
    root.querySelector<HTMLButtonElement>("#btn-add-3-bots")!.click();
    root.querySelector<HTMLButtonElement>("#btn-start-game")!.click();

    await vi.advanceTimersByTimeAsync(3200);

    const guessInput = root.querySelector<HTMLInputElement>("#inp-guess")!;
    guessInput.value = "עתליה";
    guessInput
      .closest("form")!
      .dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));

    // Let 100ms timer tick enable #btn-finish-round-early before all bots finish fast-forwarding
    await vi.advanceTimersByTimeAsync(100);

    const earlyBtn = root.querySelector<HTMLButtonElement>("#btn-finish-round-early");
    if (earlyBtn && !earlyBtn.disabled) {
      expect(earlyBtn.textContent).toContain("זרז בוטים וסיים עכשיו");
      earlyBtn.click();
    }

    await vi.advanceTimersByTimeAsync(50);

    // Results screen rendered, every bot flushed and scored (no "לא הוגש שם")
    expect(root.querySelector("#btn-next-round")).not.toBeNull();
    expect(root.textContent).not.toContain("לא הוגש שם");

    dispose();
  });

  it("flushes pending bots and requires two-tap confirmation when finishing early with pending human players", async () => {
    vi.useFakeTimers();
    type HostCallbacksArg = Parameters<typeof createHostTransport>[0];
    let capturedCallbacks: HostCallbacksArg | null = null;
    const mockedCreateHostTransport = vi.mocked(createHostTransport);
    mockedCreateHostTransport.mockImplementationOnce((callbacks) => {
      capturedCallbacks = callbacks;
      let currentCode = "";
      return {
        get status() {
          return "ready" as const;
        },
        get roomCode() {
          return currentCode;
        },
        get relayHostToken() {
          return "mock_relay_token";
        },
        get relayPlayerSenders() {
          return {};
        },
        get playerReconnectTokens() {
          return {};
        },
        start(code: string) {
          currentCode = code;
          callbacks.onPeerStatusChange("ready", code);
        },
        reconnect: vi.fn(),
        broadcast: vi.fn(),
        kickPeer: vi.fn(),
        dispose: vi.fn(),
      };
    });

    const dispose = mountNamesisApp(root);

    // Create multiplayer host room, enable host plays, add 1 bot, and join 2 human players
    root.querySelector<HTMLButtonElement>("#btn-create-room")!.click();
    root.querySelector<HTMLButtonElement>("#btn-toggle-host-plays")!.click();
    root.querySelector<HTMLButtonElement>("#btn-add-bot")!.click();

    expect(capturedCallbacks).not.toBeNull();
    capturedCallbacks!.onClientJoin("peer_noa", "נועה", false);
    capturedCallbacks!.onClientJoin("peer_dan", "דניאל", false);

    root.querySelector<HTMLButtonElement>("#btn-start-game")!.click();
    await vi.advanceTimersByTimeAsync(3200);

    // Host submits guess; 2 humans and 1 bot remain pending
    const guessInput = root.querySelector<HTMLInputElement>("#inp-guess")!;
    guessInput.value = "עתליה";
    guessInput
      .closest("form")!
      .dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));

    await vi.advanceTimersByTimeAsync(120);

    const earlyBtn = root.querySelector<HTMLButtonElement>("#btn-finish-round-early")!;
    const confirmBar = root.querySelector<HTMLElement>("#early-finish-confirm-bar")!;
    const confirmBtn = root.querySelector<HTMLButtonElement>("#btn-confirm-finish-round-early")!;

    expect(earlyBtn.disabled).toBe(false);
    expect(earlyBtn.textContent).toContain("סיים סיבוב מוקדם (נותרו 2 שחקנים)");

    // First tap shows inline confirmation and does NOT finalize
    earlyBtn.click();
    expect(confirmBar.hidden).toBe(false);
    expect(root.querySelector("#btn-next-round")).toBeNull();

    // Second tap flushes the pending bot and finalizes once
    confirmBtn.click();
    await vi.advanceTimersByTimeAsync(50);

    expect(root.querySelector("#btn-next-round")).not.toBeNull();
    // Exactly 2 human forfeits ("לא הוגש שם"), while host and bot both have scored entries
    const noSubMatches = root.textContent?.match(/לא הוגש שם/g) ?? [];
    expect(noSubMatches.length).toBe(2);

    dispose();
  });
});

describe("Accessibility: Skip Link, Semantic h1 Headings & Route-Change Focus", () => {
  let root: HTMLElement;
  let unmount: (() => void) | null = null;

  beforeEach(() => {
    window.history.replaceState({}, "", "/");
    localStorage.clear();
    sessionStorage.clear();
    root = document.createElement("div");
    document.body.appendChild(root);
  });

  afterEach(() => {
    vi.useRealTimers();
    unmount?.();
    unmount = null;
    root.remove();
    window.history.replaceState({}, "", "/");
    localStorage.clear();
    sessionStorage.clear();
  });

  it("renders skip-to-main link before top nav targeting unique <main id='main-content' tabindex='-1'>", () => {
    unmount = mountNamesisApp(root);

    const skipLink = root.querySelector<HTMLAnchorElement>("#skip-to-main");
    const topNav = root.querySelector<HTMLElement>('nav[aria-label="סרגל ניווט עליון"]');
    const mainEl = root.querySelector<HTMLElement>("#main-content");

    expect(skipLink).not.toBeNull();
    expect(skipLink?.textContent).toBe("דלג לתוכן הראשי");
    expect(skipLink?.getAttribute("href")).toBe("#main-content");
    expect(skipLink?.className).toContain("sr-only");
    expect(skipLink?.className).toContain("focus:not-sr-only");

    expect(topNav).not.toBeNull();
    expect(mainEl?.tagName).toBe("MAIN");
    expect(mainEl?.getAttribute("tabindex")).toBe("-1");
    expect(root.querySelectorAll("main")).toHaveLength(1);

    // Skip link appears before topNav in DOM order
    expect(skipLink!.compareDocumentPosition(topNav!) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(
      0,
    );

    // Initial mount on Home (non-deep-linked) does not steal focus past the skip link
    expect(document.activeElement).not.toBe(mainEl);

    // Activating the skip link moves focus directly to #main-content
    skipLink!.click();
    expect(document.activeElement).toBe(mainEl);
  });

  it("renders exactly one <h1> on Lobby (party & solo), Countdown, and Input screens with <h2> section headings", () => {
    const partyRoom = createRoomState("A11Y1", { hostPlays: false });
    partyRoom.players["p1"] = makePlayer({ id: "p1", nickname: "אלון" });

    const partyLobby = createLobbyScreen(
      partyRoom,
      "host",
      null,
      "ready",
      "https://namesis.app",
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
      { soloMode: false },
    );
    expect(partyLobby.element.tagName).toBe("DIV");
    expect(partyLobby.element.querySelectorAll("h1")).toHaveLength(1);
    expect(partyLobby.element.querySelectorAll("h2").length).toBeGreaterThanOrEqual(2);
    partyLobby.dispose();

    const soloLobby = createLobbyScreen(
      partyRoom,
      "host",
      "host-1",
      "ready",
      "https://namesis.app",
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
    expect(soloLobby.element.tagName).toBe("DIV");
    expect(soloLobby.element.querySelectorAll("h1")).toHaveLength(1);
    expect(soloLobby.element.querySelectorAll("h2")).toHaveLength(1);
    soloLobby.dispose();

    partyRoom.phase = "countdown";
    const countdown = createCountdownScreen(partyRoom, 3);
    expect(countdown.element.tagName).toBe("DIV");
    expect(countdown.element.querySelectorAll("h1")).toHaveLength(1);
    expect(countdown.element.querySelectorAll("h2")).toHaveLength(0);

    partyRoom.phase = "input";
    const input = createInputScreen(partyRoom, "host", null, {
      onSubmitGuess: vi.fn(),
      onFinishRoundEarly: vi.fn(),
      onKickPlayer: vi.fn(),
    });
    expect(input.element.tagName).toBe("DIV");
    expect(input.element.querySelectorAll("h1")).toHaveLength(1);
    expect(input.element.querySelectorAll("h2")).toHaveLength(1);
  });

  it("moves focus to the mounted view <h1> on route transitions and preserves focus on in-place patches and Alt+M shortcut", async () => {
    vi.useFakeTimers();
    unmount = mountNamesisApp(root);

    // 1. Home -> Party Lobby (host spectating: hostPlays = false)
    const createRoomBtn = root.querySelector<HTMLButtonElement>("#btn-create-room")!;
    createRoomBtn.click();

    expect(root.querySelectorAll("main")).toHaveLength(1);
    const lobbyH1 = root.querySelector<HTMLElement>("#main-content h1")!;
    expect(lobbyH1).not.toBeNull();
    expect(lobbyH1.getAttribute("tabindex")).toBe("-1");
    expect(document.activeElement).toBe(lobbyH1);

    // Alt+M mute shortcut works when h1 is focused (and bare M does not)
    const muteBtn = root.querySelector<HTMLButtonElement>("#btn-mute")!;
    const initialPressed = muteBtn.getAttribute("aria-pressed");
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "m", code: "KeyM", bubbles: true }));
    expect(muteBtn.getAttribute("aria-pressed")).toBe(initialPressed);
    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "m", code: "KeyM", altKey: true, bubbles: true }),
    );
    expect(muteBtn.getAttribute("aria-pressed")).not.toBe(initialPressed);

    // In-place Lobby patch preserves user's focus on a button
    const add3BotsBtn = root.querySelector<HTMLButtonElement>("#btn-add-3-bots")!;
    add3BotsBtn.focus();
    add3BotsBtn.click();
    expect(document.activeElement).toBe(add3BotsBtn);

    // 2. Lobby -> Countdown
    const startBtn = root.querySelector<HTMLButtonElement>("#btn-start-game")!;
    startBtn.click();

    const countdownH1 = root.querySelector<HTMLElement>("#main-content h1")!;
    expect(countdownH1).not.toBeNull();
    expect(countdownH1.getAttribute("tabindex")).toBe("-1");
    expect(document.activeElement).toBe(countdownH1);

    // 3. Countdown -> Input (spectating host: #inp-guess is absent, focus lands on h1, NOT document.body)
    await vi.advanceTimersByTimeAsync(3500);
    expect(root.querySelector("#inp-guess")).toBeNull();
    const inputH1 = root.querySelector<HTMLElement>("#main-content h1")!;
    expect(inputH1).not.toBeNull();
    expect(inputH1.getAttribute("tabindex")).toBe("-1");
    expect(document.activeElement).toBe(inputH1);
    expect(document.activeElement).not.toBe(document.body);

    // 4. Input -> Results (advance through round timer + finalizing delay without overshooting 15s TV auto-advance)
    for (
      let step = 0;
      step < 350 && root.querySelector("#main-content h1")?.textContent !== "חשיפת הנדירות";
      step += 1
    ) {
      await vi.advanceTimersByTimeAsync(100);
    }
    const resultsH1 = root.querySelector<HTMLElement>("#main-content h1")!;
    expect(resultsH1).not.toBeNull();
    expect(resultsH1.textContent).toBe("חשיפת הנדירות");
    expect(resultsH1.getAttribute("tabindex")).toBe("-1");
    expect(document.activeElement).toBe(resultsH1);

    // 5. Return to Home via Exit confirm modal -> Home h1 receives focus
    const backBtn = root.querySelector<HTMLButtonElement>("#btn-exit-room")!;
    backBtn.click();
    const confirmExitBtn = root.querySelector<HTMLButtonElement>("#btn-confirm-exit")!;
    confirmExitBtn.click();

    const homeH1 = root.querySelector<HTMLElement>("#main-content h1")!;
    expect(homeH1).not.toBeNull();
    expect(homeH1.textContent).toBe("Namesis");
    expect(homeH1.getAttribute("tabindex")).toBe("-1");
    expect(document.activeElement).toBe(homeH1);
  });
});

describe("State-driven Reconnect Overlay & Confirmed Guess Delivery", () => {
  let root: HTMLElement;

  beforeEach(() => {
    window.history.replaceState({}, "", "/");
    localStorage.clear();
    sessionStorage.clear();
    soundPlaySpy.mockClear();
    vi.mocked(createSoundController).mockClear();
    root = document.createElement("div");
    document.body.appendChild(root);
  });

  afterEach(() => {
    root.remove();
    window.history.replaceState({}, "", "/");
    localStorage.clear();
    sessionStorage.clear();
  });

  it("renders retrying progress, transitions to static offline recovery with Retry CTA, and handles room_closed copy", () => {
    const onReturnHome = vi.fn();
    const onRetry = vi.fn();

    const overlay = createHostReconnectingOverlay(root, {
      onReturnHome,
      onRetry,
      initialState: { status: "reconnecting", attempt: 2, maxAttempts: 3, reason: null },
    });

    const dialog = root.querySelector<HTMLDialogElement>("dialog#overlay-host-reconnecting")!;
    expect(dialog).not.toBeNull();
    expect(dialog.getAttribute("data-reconnect-state")).toBe("reconnecting");
    expect(dialog.querySelector(".animate-spin")).not.toBeNull();
    expect(dialog.querySelector("#overlay-reconnecting-progress")?.textContent).toBe(
      "ניסיון 2 מתוך 3",
    );
    expect(dialog.querySelector("#btn-reconnect-retry")).toBeNull();
    expect(dialog.querySelector("#btn-reconnect-return-home")).not.toBeNull();

    // Transition to terminal offline (connection_lost): spinner stops, static warning icon + Retry button appear
    overlay.update({ status: "offline", attempt: 3, maxAttempts: 3, reason: "connection_lost" });
    expect(dialog.getAttribute("data-reconnect-state")).toBe("offline");
    expect(dialog.querySelector(".animate-spin")).toBeNull();
    expect(dialog.querySelector("#overlay-reconnecting-title")?.textContent).toBe(
      "החיבור למארח אבד",
    );
    expect(dialog.querySelector<HTMLElement>("#overlay-reconnecting-progress")?.hidden).toBe(true);

    const retryBtn = dialog.querySelector<HTMLButtonElement>("#btn-reconnect-retry")!;
    const returnHomeBtn = dialog.querySelector<HTMLButtonElement>("#btn-reconnect-return-home")!;
    expect(retryBtn).not.toBeNull();
    expect(returnHomeBtn).not.toBeNull();
    expect(document.activeElement).toBe(retryBtn);

    retryBtn.click();
    expect(onRetry).toHaveBeenCalledTimes(1);

    // Room closed variant updates heading & copy cleanly
    overlay.update({ status: "offline", attempt: 0, maxAttempts: 3, reason: "room_closed" });
    expect(dialog.querySelector("#overlay-reconnecting-title")?.textContent).toBe("החדר נסגר");
    expect(dialog.querySelector(".animate-spin")).toBeNull();

    // Retrying again restores spinner & attempt progress
    overlay.update({ status: "reconnecting", attempt: 1, maxAttempts: 3, reason: null });
    expect(dialog.querySelector(".animate-spin")).not.toBeNull();
    expect(dialog.querySelector("#overlay-reconnecting-progress")?.textContent).toBe(
      "ניסיון 1 מתוך 3",
    );
    expect(dialog.querySelector("#btn-reconnect-retry")).toBeNull();

    overlay.close();
  });

  it("enters sending state on async submitGuess, unlocks with preserved text & alert on failure, and locks on confirmation or SYNC_ROOM", async () => {
    let resolveFirst!: (ok: boolean) => void;
    let resolveSecond!: (ok: boolean) => void;
    const onSubmitGuess = vi
      .fn<(guess: string) => Promise<boolean>>()
      .mockImplementationOnce(
        () =>
          new Promise<boolean>((resolve) => {
            resolveFirst = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<boolean>((resolve) => {
            resolveSecond = resolve;
          }),
      );

    const room = createRoomState("DELV1", { hostPlays: false, roundDurationSec: 30 });
    room.phase = "input";
    room.round = 1;
    room.roundRemainingMs = 30000;
    room.players["p_guest"] = makePlayer({ id: "p_guest", nickname: "יעל" });

    const inputView = createInputScreen(room, "player", "p_guest", {
      onSubmitGuess,
      onFinishRoundEarly: vi.fn(),
      onKickPlayer: vi.fn(),
    });
    root.appendChild(inputView.element);

    const inputEl = root.querySelector<HTMLInputElement>("#inp-guess")!;
    const submitBtn = root.querySelector<HTMLButtonElement>("#btn-submit-guess")!;
    const errorEl = root.querySelector<HTMLElement>("#submit-error-msg")!;
    const form = submitBtn.closest("form")!;

    // 1. Submit -> enters sending state without locking or destroying #inp-guess
    inputEl.value = "עתליה";
    form.dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));

    expect(onSubmitGuess).toHaveBeenCalledWith("עתליה");
    expect(root.querySelector("#inp-guess")).toBe(inputEl);
    expect(inputEl.disabled).toBe(true);
    expect(submitBtn.disabled).toBe(true);
    expect(submitBtn.getAttribute("aria-busy")).toBe("true");
    expect(submitBtn.textContent).toContain("שולח");

    // 2. Delivery fails -> unlocks input with typed text preserved, shows inline alert, re-enables submit
    resolveFirst(false);
    await Promise.resolve();
    await Promise.resolve();

    expect(root.querySelector("#inp-guess")).toBe(inputEl);
    expect(inputEl.value).toBe("עתליה");
    expect(inputEl.disabled).toBe(false);
    expect(submitBtn.disabled).toBe(false);
    expect(submitBtn.getAttribute("aria-busy")).toBeNull();
    expect(errorEl.hidden).toBe(false);
    expect(errorEl.getAttribute("role")).toBeNull();
    expect(errorEl.getAttribute("aria-live")).toBeNull();
    expect(inputEl.getAttribute("aria-invalid")).toBe("true");
    const activeAnnouncer = getActiveAnnouncerElement();
    const assertiveText = Array.from(
      activeAnnouncer?.querySelectorAll<HTMLElement>('[data-namesis-live-region="assertive"]') ??
        [],
    )
      .map((n) => n.textContent ?? "")
      .join("");
    expect(assertiveText).toBe(errorEl.textContent);

    // 3. Retry submit -> SYNC_ROOM confirms player ID in submittedPlayerIds -> locks cleanly
    form.dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));
    expect(submitBtn.disabled).toBe(true);

    const syncedRoom: RoomState = {
      ...room,
      version: room.version + 1,
      submittedPlayerIds: ["p_guest"],
    };
    inputView.patchRoom(syncedRoom);
    expect(root.querySelector("#inp-guess")).toBeNull();
    expect(root.textContent).toContain("עתליה");

    // Late resolution of second promise does not throw or overwrite locked card
    resolveSecond(false);
    await Promise.resolve();
    expect(root.querySelector("#inp-guess")).toBeNull();
    inputView.dispose();
  });

  it("app integration: does not play submit SFX or lock on failed submitGuess, plays SFX on success, and wires Retry to clientTransport.reconnect()", async () => {
    type ClientCbs = Parameters<typeof createClientTransport>[0];
    let capturedCallbacks: ClientCbs | null = null;
    let currentReconnectState: {
      state: "idle" | "reconnecting" | "offline";
      attempt: number;
      maxAttempts: number;
      reason: "connection_lost" | "room_closed" | null;
    } = { state: "idle", attempt: 0, maxAttempts: 3, reason: null };

    const submitGuessMock = vi
      .fn<(round: number, guess: string) => Promise<boolean>>()
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);
    const reconnectMock = vi.fn(() => {
      currentReconnectState = { state: "reconnecting", attempt: 1, maxAttempts: 3, reason: null };
      capturedCallbacks?.onReconnectStateChange?.(currentReconnectState);
      return true;
    });

    vi.mocked(createClientTransport).mockImplementationOnce((cbs) => {
      capturedCallbacks = cbs;
      return {
        get status() {
          return "ready" as const;
        },
        get isLocalTab() {
          return false;
        },
        get reconnectState() {
          return currentReconnectState;
        },
        connect: vi.fn(),
        reconnect: reconnectMock,
        submitGuess: submitGuessMock,
        leave: vi.fn(),
        dispose: vi.fn(),
      };
    });

    const cleanup = mountNamesisApp(root);

    // Join room as guest
    const codeInput = root.querySelector<HTMLInputElement>("#inp-room")!;
    const nickInput = root.querySelector<HTMLInputElement>("#inp-nick")!;
    codeInput.value = "CONF1";
    nickInput.value = "יעל";
    codeInput
      .closest("form")!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));

    const inputRoom = createRoomState("CONF1", { hostPlays: false, roundDurationSec: 30 });
    inputRoom.phase = "input";
    inputRoom.round = 1;
    inputRoom.roundRemainingMs = 30000;
    inputRoom.players["p_yael"] = makePlayer({ id: "p_yael", nickname: "יעל" });

    capturedCallbacks!.onJoinAck({
      type: "JOIN_ACK",
      playerId: "p_yael",
      accepted: true,
      assignedNickname: "יעל",
      room: inputRoom,
    });
    soundPlaySpy.mockClear();

    const guessInput = root.querySelector<HTMLInputElement>("#inp-guess")!;
    const submitBtn = root.querySelector<HTMLButtonElement>("#btn-submit-guess")!;
    const form = submitBtn.closest("form")!;

    // 1. Failed delivery: never locks card, never plays submit audio, preserves text with inline alert
    guessInput.value = "אחיתופל";
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(submitGuessMock).toHaveBeenCalledTimes(1);
    expect(root.querySelector("#inp-guess")).toBe(guessInput);
    expect(guessInput.value).toBe("אחיתופל");
    expect(root.querySelector<HTMLElement>("#submit-error-msg")?.hidden).toBe(false);
    expect(soundPlaySpy).not.toHaveBeenCalledWith("submit", undefined);

    // 2. Successful delivery: locks card and plays submit audio once
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(submitGuessMock).toHaveBeenCalledTimes(2);
    expect(root.querySelector("#inp-guess")).toBeNull();
    expect(soundPlaySpy.mock.calls.filter(([cue]) => cue === "submit")).toHaveLength(1);

    // 3. Reconnect overlay transitions: reconnecting (attempt 1/3) -> offline -> Retry calls reconnect()
    currentReconnectState = { state: "reconnecting", attempt: 1, maxAttempts: 3, reason: null };
    capturedCallbacks!.onReconnectStateChange?.(currentReconnectState);
    const dialog = root.querySelector<HTMLDialogElement>("dialog#overlay-host-reconnecting")!;
    expect(dialog).not.toBeNull();
    expect(dialog.querySelector("#overlay-reconnecting-progress")?.textContent).toBe(
      "ניסיון 1 מתוך 3",
    );

    currentReconnectState = {
      state: "offline",
      attempt: 3,
      maxAttempts: 3,
      reason: "connection_lost",
    };
    capturedCallbacks!.onReconnectStateChange?.(currentReconnectState);
    capturedCallbacks!.onHostDisconnected();
    expect(dialog.querySelector(".animate-spin")).toBeNull();
    const retryBtn = dialog.querySelector<HTMLButtonElement>("#btn-reconnect-retry")!;
    expect(retryBtn).not.toBeNull();

    retryBtn.click();
    expect(reconnectMock).toHaveBeenCalledTimes(1);
    expect(dialog.getAttribute("data-reconnect-state")).toBe("reconnecting");
    expect(dialog.querySelector(".animate-spin")).not.toBeNull();

    cleanup();
  });
});

describe("Rank-Driven Podium, Scroll Reset & Guarded Native Share", () => {
  let root: HTMLElement;
  let originalShare: PropertyDescriptor | undefined;
  let originalClipboard: PropertyDescriptor | undefined;

  beforeEach(() => {
    root = document.createElement("div");
    document.body.appendChild(root);
    window.history.replaceState({}, "", "/");
    localStorage.clear();
    sessionStorage.clear();
    originalShare = Object.getOwnPropertyDescriptor(navigator, "share");
    originalClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
  });

  afterEach(() => {
    root.remove();
    vi.useRealTimers();
    vi.restoreAllMocks();
    window.history.replaceState({}, "", "/");
    localStorage.clear();
    sessionStorage.clear();
    if (originalShare) {
      Object.defineProperty(navigator, "share", originalShare);
    } else {
      delete (navigator as unknown as Record<string, unknown>).share;
    }
    if (originalClipboard) {
      Object.defineProperty(navigator, "clipboard", originalClipboard);
    } else {
      delete (navigator as unknown as Record<string, unknown>).clipboard;
    }
  });

  it("styles tied rank-1 co-winners equally with podium-first, Crown, gold medal, and rank order", () => {
    const room = createRoomState("TIE01", { hostPlays: true });
    room.phase = "podium";
    room.players["p1"] = makePlayer({
      id: "p1",
      nickname: "נועה",
      score: 420,
      firstPlaceCount: 2,
      validRounds: 5,
      bestRarityCount: 142,
    });
    room.players["p2"] = makePlayer({
      id: "p2",
      nickname: "דניאל",
      score: 420,
      firstPlaceCount: 2,
      validRounds: 5,
      bestRarityCount: 142,
    });
    room.players["p3"] = makePlayer({
      id: "p3",
      nickname: "תומר",
      score: 310,
      firstPlaceCount: 0,
      validRounds: 4,
      bestRarityCount: 500,
    });

    const podium = createPodiumScreen(room, "player", "p1", "https://namesis.app/?room=TIE01", {
      onPlayAgain: vi.fn(),
      onReturnHome: vi.fn(),
      onNotify: vi.fn(),
      onPlayCue: vi.fn(),
    });
    root.replaceChildren(podium.element);

    const grid = root.querySelector<HTMLElement>("#podium-grid");
    expect(grid?.className).toContain("sm:grid-cols-3");

    const cards = Array.from(root.querySelectorAll<HTMLElement>("#podium-grid > article"));
    expect(cards.length).toBe(3);

    // Both rank-1 co-winners get podium-first, Crown SVG, gold medal, equal height, and rank order
    for (const idx of [0, 1]) {
      const card = cards[idx]!;
      expect(card.dataset.podiumRank).toBe("1");
      expect(card.className).toContain("podium-first");
      expect(card.className).toContain("sm:min-h-[235px]");
      expect(card.className).toContain("sm:-mt-4");
      expect(card.className).not.toContain("podium-second");
      expect(card.className).not.toContain("sm:order-2");
      expect(card.className).not.toContain("sm:order-1");
      expect(card.querySelector("svg")).not.toBeNull();
      expect(card.textContent).toContain("🥇");
      expect(card.textContent).toContain("מקום 1");
    }

    // Third player gets rank 3 bronze styling without Crown
    const thirdCard = cards[2]!;
    expect(thirdCard.dataset.podiumRank).toBe("3");
    expect(thirdCard.className).toContain("podium-third");
    expect(thirdCard.className).toContain("sm:min-h-[175px]");
    expect(thirdCard.querySelector("svg")).toBeNull();
    expect(thirdCard.textContent).toContain("🥉");
    expect(thirdCard.textContent).toContain("מקום 3");
  });

  it("adapts #podium-grid to centered 2-column for 2 players and centered 1-column for 1 player", () => {
    // 2-player tied co-winners
    const twoPlayerRoom = createRoomState("TWO01", { hostPlays: true });
    twoPlayerRoom.phase = "podium";
    twoPlayerRoom.players["p1"] = makePlayer({ id: "p1", nickname: "נועה", score: 200 });
    twoPlayerRoom.players["p2"] = makePlayer({ id: "p2", nickname: "דניאל", score: 200 });

    const twoPodium = createPodiumScreen(
      twoPlayerRoom,
      "host",
      "p1",
      "https://namesis.app/?room=TWO01",
      {
        onPlayAgain: vi.fn(),
        onReturnHome: vi.fn(),
        onNotify: vi.fn(),
        onPlayCue: vi.fn(),
      },
    );
    root.replaceChildren(twoPodium.element);

    const twoGrid = root.querySelector<HTMLElement>("#podium-grid");
    expect(twoGrid?.className).toContain("sm:grid-cols-2");
    expect(twoGrid?.className).toContain("mx-auto");
    expect(twoGrid?.className).not.toContain("sm:grid-cols-3");

    const twoCards = Array.from(root.querySelectorAll<HTMLElement>("#podium-grid > article"));
    expect(twoCards.length).toBe(2);
    expect(twoCards[0]?.className).toContain("podium-first");
    expect(twoCards[1]?.className).toContain("podium-first");
    expect(twoCards[0]?.className).not.toContain("sm:order-2");
    expect(twoCards[1]?.className).not.toContain("sm:order-1");

    // 1-player solo room
    const onePlayerRoom = createRoomState("ONE01", { hostPlays: true });
    onePlayerRoom.phase = "podium";
    onePlayerRoom.players["p1"] = makePlayer({ id: "p1", nickname: "שחקן", score: 150 });

    const onePodium = createPodiumScreen(
      onePlayerRoom,
      "host",
      "p1",
      "https://namesis.app/?room=ONE01",
      {
        onPlayAgain: vi.fn(),
        onReturnHome: vi.fn(),
        onNotify: vi.fn(),
        onPlayCue: vi.fn(),
      },
    );
    root.replaceChildren(onePodium.element);

    const oneGrid = root.querySelector<HTMLElement>("#podium-grid");
    expect(oneGrid?.className).toContain("grid-cols-1");
    expect(oneGrid?.className).toContain("mx-auto");
    expect(oneGrid?.className).not.toContain("sm:grid-cols-2");
    expect(oneGrid?.className).not.toContain("sm:grid-cols-3");
    expect(oneGrid?.querySelector("article")?.className).toContain("podium-first");
    expect(oneGrid?.querySelector("article")?.className).not.toContain("sm:order-2");
  });

  it("ignores navigator.share AbortError without overwriting clipboard or firing toast on Podium and Invite panels, while falling back on non-abort errors", async () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    const abortShare = vi.fn(async () => {
      throw new DOMException("Aborted", "AbortError");
    });
    Object.defineProperty(navigator, "share", {
      value: abortShare,
      configurable: true,
    });

    // 1. Podium share AbortError -> no clipboard write, no toast
    const room = createRoomState("SHR01", { hostPlays: true });
    room.phase = "podium";
    room.players["p1"] = makePlayer({ id: "p1", nickname: "נועה", score: 300 });

    const onPodiumNotify = vi.fn();
    const podium = createPodiumScreen(room, "host", "p1", "https://namesis.app/?room=SHR01", {
      onPlayAgain: vi.fn(),
      onReturnHome: vi.fn(),
      onNotify: onPodiumNotify,
      onPlayCue: vi.fn(),
    });
    root.replaceChildren(podium.element);

    const flushAsync = () => new Promise((resolve) => setTimeout(resolve, 0));

    root.querySelector<HTMLButtonElement>("#btn-share-summary")!.click();
    await flushAsync();

    expect(abortShare).toHaveBeenCalledTimes(1);
    expect(writeText).not.toHaveBeenCalled();
    expect(onPodiumNotify).not.toHaveBeenCalled();

    // 2. Invite panel share AbortError -> no clipboard write, no toast
    const onInviteNotify = vi.fn();
    const lobby = createLobbyScreen(room, "host", "p1", "ready", "https://namesis.app/", "נועה", {
      onUpdateSettings: vi.fn(),
      onToggleHostPlays: vi.fn(),
      onHostNicknameChange: vi.fn(),
      onAddBot: vi.fn(),
      onKickPlayer: vi.fn(),
      onStartGame: vi.fn(),
      onNotify: onInviteNotify,
    });
    root.replaceChildren(lobby.element);

    root.querySelector<HTMLButtonElement>("#btn-share-invite")!.click();
    await flushAsync();

    expect(abortShare).toHaveBeenCalledTimes(2);
    expect(writeText).not.toHaveBeenCalled();
    expect(onInviteNotify).not.toHaveBeenCalled();

    // 3. Non-abort error -> falls back to clipboard + toast on both Podium and Invite panel
    const failShare = vi.fn(async () => {
      throw new Error("Share sheet unavailable");
    });
    Object.defineProperty(navigator, "share", {
      value: failShare,
      configurable: true,
    });

    root.querySelector<HTMLButtonElement>("#btn-share-invite")!.click();
    await flushAsync();

    expect(failShare).toHaveBeenCalledTimes(1);
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(onInviteNotify).toHaveBeenCalledTimes(1);

    root.replaceChildren(podium.element);
    root.querySelector<HTMLButtonElement>("#btn-share-summary")!.click();
    await flushAsync();

    expect(failShare).toHaveBeenCalledTimes(2);
    expect(writeText).toHaveBeenCalledTimes(2);
    expect(onPodiumNotify).toHaveBeenCalledTimes(1);

    lobby.dispose();
  });

  it("shareOrCopy returns 'shared', 'aborted', 'copied', and 'failed' across Web Share and clipboard fallback paths", async () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    // 1. Native share succeeds -> "shared" without touching clipboard
    const okShare = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "share", {
      value: okShare,
      configurable: true,
    });
    expect(await shareOrCopy({ title: "Namesis", text: "Hello" }, "fallback")).toBe("shared");
    expect(okShare).toHaveBeenCalledTimes(1);
    expect(writeText).not.toHaveBeenCalled();

    // 2. Native share throws AbortError -> "aborted" without touching clipboard
    const abortShare = vi.fn(async () => {
      throw new DOMException("Aborted", "AbortError");
    });
    Object.defineProperty(navigator, "share", {
      value: abortShare,
      configurable: true,
    });
    expect(await shareOrCopy({ title: "Namesis", text: "Hello" }, "fallback")).toBe("aborted");
    expect(writeText).not.toHaveBeenCalled();

    // 3. Native share throws non-abort error -> falls back to clipboard -> "copied"
    const failShare = vi.fn(async () => {
      throw new Error("Share failed");
    });
    Object.defineProperty(navigator, "share", {
      value: failShare,
      configurable: true,
    });
    expect(await shareOrCopy({ title: "Namesis", text: "Hello" }, "fallback-text")).toBe("copied");
    expect(writeText).toHaveBeenCalledWith("fallback-text");

    // 4. Native share unavailable and clipboard fails -> "failed"
    Object.defineProperty(navigator, "share", {
      value: undefined,
      configurable: true,
    });
    writeText.mockRejectedValueOnce(new Error("Clipboard blocked"));
    expect(await shareOrCopy({ title: "Namesis", text: "Hello" }, "fallback-text")).toBe("failed");
  });

  it("openDailySummaryModal share button uses shareOrCopy with silent abort and clipboard fallback notifications", async () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    const onNotify = vi.fn();
    const modal = openDailySummaryModal(root, {
      country: "IL",
      result: {
        dateKey: "2026-04-01",
        puzzleNumber: 42,
        score: 240,
        rank: 1,
        rounds: ["legendary", "very_rare", "rare", "miss", "legendary"],
        completedAt: Date.UTC(2026, 3, 1, 15, 0, 0),
      },
      currentStreak: 3,
      bestStreak: 5,
      shareUrl: "https://namesis.app/",
      onNotify,
    });

    const shareBtn = root.querySelector<HTMLButtonElement>("#btn-daily-modal-share")!;
    const flushAsync = () => new Promise((resolve) => setTimeout(resolve, 0));

    // AbortError -> silent (no clipboard write, no toast)
    Object.defineProperty(navigator, "share", {
      value: vi.fn(async () => {
        throw new DOMException("Aborted", "AbortError");
      }),
      configurable: true,
    });
    shareBtn.click();
    await flushAsync();
    expect(writeText).not.toHaveBeenCalled();
    expect(onNotify).not.toHaveBeenCalled();

    // Non-abort error -> falls back to clipboard and notifies daily copied
    Object.defineProperty(navigator, "share", {
      value: vi.fn(async () => {
        throw new Error("Unavailable");
      }),
      configurable: true,
    });
    shareBtn.click();
    await flushAsync();
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(onNotify).toHaveBeenLastCalledWith(t("podium.copiedDaily"));

    // Clipboard failure -> notifies copyFailed
    writeText.mockRejectedValueOnce(new Error("Denied"));
    shareBtn.click();
    await flushAsync();
    expect(onNotify).toHaveBeenLastCalledWith(t("podium.copyFailed"));

    modal.close();
  });

  it("resets window scroll on syncScreenView transitions while preserving scroll on in-place lobby patches", () => {
    const scrollToSpy = vi.spyOn(window, "scrollTo").mockImplementation(() => undefined);

    const dispose = mountNamesisApp(root);
    // Initial mount to Home resets scroll
    expect(scrollToSpy).toHaveBeenCalledTimes(1);
    expect(scrollToSpy).toHaveBeenLastCalledWith(0, 0);

    // Transition Home -> Solo Lobby resets scroll
    root.querySelector<HTMLButtonElement>("#btn-solo-quick-play")!.click();
    expect(scrollToSpy).toHaveBeenCalledTimes(2);
    expect(scrollToSpy).toHaveBeenLastCalledWith(0, 0);

    // In-place lobby patch (adding a bot) must NOT reset scroll
    const addBotBtn = root.querySelector<HTMLButtonElement>("#btn-add-bot");
    expect(addBotBtn).not.toBeNull();
    addBotBtn!.click();
    expect(scrollToSpy).toHaveBeenCalledTimes(2);

    // Transition Lobby -> Countdown resets scroll
    const startBtn = root.querySelector<HTMLButtonElement>("#btn-start-game");
    expect(startBtn).not.toBeNull();
    startBtn!.click();
    expect(scrollToSpy).toHaveBeenCalledTimes(3);
    expect(scrollToSpy).toHaveBeenLastCalledWith(0, 0);

    dispose();
  });
});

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
    const howTo = openHowToPlayModal(root);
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

    howTo.close();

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
    expect(cardsGrid?.classList.contains("items-start")).toBe(true);
    expect(cardsGrid?.classList.contains("items-stretch")).toBe(false);

    // Resume banner sits full-width as a direct child of <main> above the two-column grid
    const resumeBanner = home.element.querySelector<HTMLElement>("#resume-session-banner");
    expect(resumeBanner?.parentElement).toBe(home.element);
    expect(cardsGrid?.contains(resumeBanner)).toBe(false);

    // Default order: startCard first, joinCard second, both hugging their content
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
    ).toBe(false);
    const joinFormEl = joinCardEl.querySelector("form");
    expect(joinFormEl?.classList.contains("flex-1")).toBe(false);
    const joinBtnEl = joinCardEl.querySelector("#btn-join-room");
    expect(joinBtnEl?.classList.contains("mt-auto")).toBe(false);
    expect(joinBtnEl?.parentElement?.classList.contains("mt-auto")).toBe(false);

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

    // 3. Solo lobby nickname wrapper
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
    const soloNickWrapper =
      soloLobby.element.querySelector<HTMLInputElement>("#inp-host-nick")!.parentElement!;
    expect(soloNickWrapper.classList.contains("namesis-input")).toBe(true);
    expect(soloNickWrapper.classList.contains("border-slate-700/75")).toBe(false);
    expect(soloNickWrapper.classList.contains("focus-within:border-amber-400/70")).toBe(true);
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
    clearSoloCareerStats();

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
      clearSoloCareerStats();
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

  it("renders a 2px amber has-[:focus-visible] ring on the solo nickname wrapper while keeping focus:outline-none on #inp-host-nick", () => {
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
    expect(nickInput?.classList.contains("focus:outline-none")).toBe(true);

    const wrapper = nickInput?.parentElement;
    expect(wrapper).not.toBeNull();
    expect(wrapper?.classList.contains("has-[:focus-visible]:outline-2")).toBe(true);
    expect(wrapper?.classList.contains("has-[:focus-visible]:outline-offset-2")).toBe(true);
    expect(wrapper?.classList.contains("has-[:focus-visible]:outline-amber-400")).toBe(true);
    expect(wrapper?.classList.contains("focus-within:border-amber-400/70")).toBe(true);

    const label = wrapper?.querySelector<HTMLLabelElement>('label[for="inp-host-nick"]');
    expect(label).not.toBeNull();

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

describe("Debounced Host Nickname & Coalesced Host Storage", () => {
  let root: HTMLElement;

  beforeEach(() => {
    document.body.innerHTML = "";
    root = document.createElement("div");
    document.body.appendChild(root);
    localStorage.clear();
    sessionStorage.clear();
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    document.body.innerHTML = "";
  });

  it("debounces host nickname broadcasts in party mode and flushes on blur, startGame, and dispose", () => {
    vi.useFakeTimers();

    const broadcastSpy = vi.fn();
    vi.mocked(createHostTransport).mockImplementationOnce((callbacks) => {
      let currentCode = "";
      return {
        get status() {
          return "ready" as const;
        },
        get roomCode() {
          return currentCode;
        },
        get relayHostToken() {
          return "tok_nick";
        },
        get relayPlayerSenders() {
          return {};
        },
        get playerReconnectTokens() {
          return {};
        },
        start(code: string) {
          currentCode = code;
          callbacks.onPeerStatusChange("ready", code);
        },
        reconnect: vi.fn(),
        broadcast: broadcastSpy,
        kickPeer: vi.fn(),
        dispose: vi.fn(),
      };
    });

    const dispose = mountNamesisApp(root);
    root.querySelector<HTMLButtonElement>("#btn-create-room")!.click();

    // Enable hostPlays and add a bot so Start is enabled
    root.querySelector<HTMLButtonElement>("#btn-toggle-host-plays")!.click();
    root.querySelector<HTMLButtonElement>("#btn-add-bot")!.click();
    vi.advanceTimersByTime(250);
    broadcastSpy.mockClear();

    const hostNickInput = root.querySelector<HTMLInputElement>("#inp-host-nick")!;
    expect(hostNickInput).not.toBeNull();

    // Typing multiple characters does not broadcast until 250ms elapses
    for (const partial of ["ד", "דנ", "דנה", "דנה ", "דנה ל"]) {
      hostNickInput.value = partial;
      hostNickInput.dispatchEvent(new Event("input", { bubbles: true }));
    }
    expect(hostNickInput.value).toBe("דנה ל");
    expect(broadcastSpy).not.toHaveBeenCalled();

    vi.advanceTimersByTime(249);
    expect(broadcastSpy).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(broadcastSpy).toHaveBeenCalledTimes(1);
    expect(root.querySelector("#player-list")?.textContent).toContain("דנה ל");

    // Blur flushes immediately without waiting 250ms
    broadcastSpy.mockClear();
    hostNickInput.value = "אביב";
    hostNickInput.dispatchEvent(new Event("input", { bubbles: true }));
    expect(broadcastSpy).not.toHaveBeenCalled();
    hostNickInput.dispatchEvent(new Event("blur"));
    expect(broadcastSpy).toHaveBeenCalledTimes(1);
    expect(root.querySelector("#player-list")?.textContent).toContain("אביב");

    // Advancing timers after blur does not double-fire
    vi.advanceTimersByTime(300);
    expect(broadcastSpy).toHaveBeenCalledTimes(1);

    // Clicking Start immediately after typing flushes nickname before startRound broadcasts
    broadcastSpy.mockClear();
    hostNickInput.value = "מארח על";
    hostNickInput.dispatchEvent(new Event("input", { bubbles: true }));
    expect(broadcastSpy).not.toHaveBeenCalled();

    root.querySelector<HTMLButtonElement>("#btn-start-game")!.click();
    expect(broadcastSpy).toHaveBeenCalledTimes(2);
    const startRoomArg = broadcastSpy.mock.calls[1]?.[0] as RoomState;
    expect(startRoomArg.phase).toBe("countdown");
    const hostPlayer = Object.values(startRoomArg.players).find((p) => p.isHost);
    expect(hostPlayer?.nickname).toBe("מארח על");

    // Standalone LobbyView dispose flushes pending change and clears timer so no stale callback fires
    const onNick = vi.fn();
    const standaloneRoom = createRoomState("DSP01", { hostPlays: true });
    const lobbyView = createLobbyScreen(
      standaloneRoom,
      "host",
      "host_DSP01",
      "ready",
      "https://namesis.app/",
      "מארח",
      {
        onUpdateSettings: vi.fn(),
        onToggleHostPlays: vi.fn(),
        onHostNicknameChange: onNick,
        onAddBot: vi.fn(),
        onKickPlayer: vi.fn(),
        onStartGame: vi.fn(),
        onNotify: vi.fn(),
      },
    );
    const standaloneInput = lobbyView.element.querySelector<HTMLInputElement>("#inp-host-nick")!;
    standaloneInput.value = "תמר";
    standaloneInput.dispatchEvent(new Event("input", { bubbles: true }));
    expect(onNick).not.toHaveBeenCalled();
    lobbyView.dispose();
    expect(onNick).toHaveBeenCalledTimes(1);
    expect(onNick).toHaveBeenCalledWith("תמר");
    vi.advanceTimersByTime(500);
    expect(onNick).toHaveBeenCalledTimes(1);

    dispose();
  });

  it("coalesces rapid submission storage writes, flushes on pagehide, cancels on clearHostSession/dispose, and skips host storage in solo mode", () => {
    vi.useFakeTimers();

    let capturedHostCbs: Parameters<typeof createHostTransport>[0] | null = null;
    vi.mocked(createHostTransport).mockImplementationOnce((callbacks) => {
      capturedHostCbs = callbacks;
      let currentCode = "";
      return {
        get status() {
          return "ready" as const;
        },
        get roomCode() {
          return currentCode;
        },
        get relayHostToken() {
          return "tok_coalesce";
        },
        get relayPlayerSenders() {
          return {};
        },
        get playerReconnectTokens() {
          return {};
        },
        start(code: string) {
          currentCode = code;
          callbacks.onPeerStatusChange("ready", code);
        },
        reconnect: vi.fn(),
        broadcast: vi.fn(),
        kickPeer: vi.fn(),
        dispose: vi.fn(),
      };
    });

    const setItemSpy = vi.spyOn(Storage.prototype, "setItem");
    const hostStorageWrites = (): number =>
      setItemSpy.mock.calls.filter(([key]) => key === HOST_SESSION_STORAGE_KEY).length;

    const dispose = mountNamesisApp(root);
    root.querySelector<HTMLButtonElement>("#btn-create-room")!.click();

    // createHostSession flushes immediately
    expect(hostStorageWrites()).toBe(1);
    expect(loadHostSession()).not.toBeNull();

    // onClientJoin flushes immediately
    expect(capturedHostCbs).not.toBeNull();
    capturedHostCbs!.onClientJoin("p_1", "אלון", false);
    capturedHostCbs!.onClientJoin("p_2", "נועה", false);
    capturedHostCbs!.onClientJoin("p_3", "יואב", false);
    expect(hostStorageWrites()).toBe(4);

    // Rapid lobby setting edits coalesce into a single storage write
    setItemSpy.mockClear();
    root.querySelector<HTMLButtonElement>("#btn-mode-spicy")!.click();
    root.querySelector<HTMLInputElement>('input[name="lobby-rounds"][value="7"]')!.click();
    root.querySelector<HTMLInputElement>('input[name="lobby-timer"][value="45"]')!.click();
    expect(hostStorageWrites()).toBe(0);
    vi.advanceTimersByTime(250);
    expect(hostStorageWrites()).toBe(1);
    expect(loadHostSession()?.room.settings.roundsCount).toBe(7);

    // Start game -> countdown (immediate) -> input (immediate)
    setItemSpy.mockClear();
    root.querySelector<HTMLButtonElement>("#btn-start-game")!.click();
    expect(hostStorageWrites()).toBe(1);
    vi.advanceTimersByTime(3200);
    expect(hostStorageWrites()).toBe(2);
    expect(loadHostSession()?.room.phase).toBe("input");

    // Multiple rapid submissions coalesce into a single storage write after 250ms
    setItemSpy.mockClear();
    capturedHostCbs!.onClientSubmit("p_1", 1, "עתליה");
    capturedHostCbs!.onClientSubmit("p_2", 1, "מתושלח");
    expect(hostStorageWrites()).toBe(0);
    vi.advanceTimersByTime(250);
    expect(hostStorageWrites()).toBe(1);
    const afterSubs = loadHostSession();
    expect(afterSubs?.room.submittedPlayerIds).toContain("p_1");
    expect(afterSubs?.room.submittedPlayerIds).toContain("p_2");

    // Deferred write flushes synchronously on pagehide and does not double-write at 250ms
    setItemSpy.mockClear();
    capturedHostCbs!.onClientSubmit("p_1", 1, "עמרי");
    expect(hostStorageWrites()).toBe(0);
    window.dispatchEvent(new Event("pagehide"));
    expect(hostStorageWrites()).toBe(1);
    expect(loadHostSession()?.room.submissions[1]?.["p_1"]?.rawName).toBe("עמרי");
    vi.advanceTimersByTime(300);
    expect(hostStorageWrites()).toBe(1);

    // Confirming exit cancels any queued storage write so a delayed timer cannot resurrect it
    setItemSpy.mockClear();
    capturedHostCbs!.onClientSubmit("p_2", 1, "יובל");
    expect(hostStorageWrites()).toBe(0);
    root.querySelector<HTMLButtonElement>("#btn-exit-room")!.click();
    root.querySelector<HTMLButtonElement>("#btn-confirm-exit")!.click();
    expect(loadHostSession()).toBeNull();
    vi.advanceTimersByTime(500);
    expect(loadHostSession()).toBeNull();
    expect(hostStorageWrites()).toBe(0);

    // Solo mode never writes HOST_SESSION_STORAGE_KEY at all
    setItemSpy.mockClear();
    root.querySelector<HTMLButtonElement>("#btn-solo-quick-play")!.click();
    const soloNickInput = root.querySelector<HTMLInputElement>("#inp-host-nick")!;
    soloNickInput.value = "גיא";
    soloNickInput.dispatchEvent(new Event("input", { bubbles: true }));
    root.querySelector<HTMLButtonElement>("#btn-mode-spicy")!.click();
    root.querySelector<HTMLButtonElement>("#btn-start-game")!.click();
    vi.advanceTimersByTime(4000);
    expect(hostStorageWrites()).toBe(0);
    expect(loadHostSession()).toBeNull();

    dispose();
  });
});

describe("Curated Emoji & Color-Ring Avatar Picker", () => {
  let root: HTMLElement;

  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    root = document.createElement("div");
    document.body.appendChild(root);
  });

  afterEach(() => {
    root.remove();
    localStorage.clear();
    sessionStorage.clear();
  });

  it("lets players pick or randomize avatars on Home without clearing inputs and submits chosen avatar on JOIN", () => {
    const onJoinRoom = vi.fn();
    const onAvatarChange = vi.fn();

    const home = createHomeScreen(
      {
        initialRoomCode: "",
        initialNickname: "",
        initialAvatar: { emoji: "🦁", color: "amber" },
        isDeepLinked: false,
        isJoining: false,
        errorMessage: "",
      },
      {
        onSoloQuickPlay: vi.fn(),
        onCreateHostRoom: vi.fn(),
        onJoinRoom,
        onAvatarChange,
        onClearDeepLink: vi.fn(),
      },
    );
    root.appendChild(home.element);

    const roomInput = root.querySelector<HTMLInputElement>("#inp-room")!;
    const nickInput = root.querySelector<HTMLInputElement>("#inp-nick")!;
    roomInput.value = "ABCDE";
    nickInput.value = "יעל";

    const toggleBtn = root.querySelector<HTMLButtonElement>("#btn-home-avatar-toggle")!;
    const randomBtn = root.querySelector<HTMLButtonElement>("#btn-home-avatar-random")!;
    const drawer = root.querySelector<HTMLElement>("#home-avatar-picker")!;

    expect(toggleBtn.className).toContain("min-h-[48px]");
    expect(randomBtn.className).toContain("min-h-[48px]");
    expect(drawer.hidden).toBe(true);

    // Open picker and select rocket + violet
    toggleBtn.click();
    expect(drawer.hidden).toBe(false);
    expect(toggleBtn.getAttribute("aria-expanded")).toBe("true");

    const rocketBtn = drawer.querySelector<HTMLButtonElement>('[data-avatar-emoji-option="🚀"]')!;
    const violetBtn = drawer.querySelector<HTMLButtonElement>(
      '[data-avatar-color-option="violet"]',
    )!;
    expect(rocketBtn.className).toContain("min-h-[44px]");
    expect(violetBtn.className).toContain("min-h-[44px]");

    rocketBtn.click();
    violetBtn.click();

    expect(onAvatarChange).toHaveBeenLastCalledWith({ emoji: "🚀", color: "violet" });
    expect(toggleBtn.querySelector("[data-avatar-badge]")?.getAttribute("data-avatar-emoji")).toBe(
      "🚀",
    );
    expect(toggleBtn.querySelector("[data-avatar-badge]")?.getAttribute("data-avatar-color")).toBe(
      "violet",
    );

    // Existing room/nick inputs must never be cleared
    expect(roomInput.value).toBe("ABCDE");
    expect(nickInput.value).toBe("יעל");

    // Submitting form forwards chosen avatar
    const form = roomInput.closest("form")!;
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    expect(onJoinRoom).toHaveBeenCalledWith("ABCDE", "יעל", { emoji: "🚀", color: "violet" });
  });

  it("persists chosen avatar in localStorage across reload in mountNamesisApp", () => {
    savePlayerAvatar({ emoji: "🦊", color: "teal" });

    const cleanup1 = mountNamesisApp(root);
    const badge = root.querySelector<HTMLElement>("#btn-home-avatar-toggle [data-avatar-badge]");
    expect(badge?.getAttribute("data-avatar-emoji")).toBe("🦊");
    expect(badge?.getAttribute("data-avatar-color")).toBe("teal");

    // Pick a new avatar via picker
    root.querySelector<HTMLButtonElement>("#btn-home-avatar-toggle")!.click();
    root.querySelector<HTMLButtonElement>('[data-avatar-emoji-option="🦉"]')!.click();
    root.querySelector<HTMLButtonElement>('[data-avatar-color-option="indigo"]')!.click();

    expect(loadPlayerAvatar()).toEqual({ emoji: "🦉", color: "indigo" });
    cleanup1();

    // Remount simulates reload -> restores saved avatar
    const cleanup2 = mountNamesisApp(root);
    const reloadedBadge = root.querySelector<HTMLElement>(
      "#btn-home-avatar-toggle [data-avatar-badge]",
    );
    expect(reloadedBadge?.getAttribute("data-avatar-emoji")).toBe("🦉");
    expect(reloadedBadge?.getAttribute("data-avatar-color")).toBe("indigo");
    cleanup2();
  });

  it("renders inline avatar picker on Lobby player row & Solo setup without stealing #inp-host-nick focus", () => {
    const room = createRoomState("LBY99", { hostPlays: true });
    room.players["host_LBY99"] = makePlayer({
      id: "host_LBY99",
      nickname: "שחקן",
      isHost: true,
      avatarEmoji: "🦁",
      avatarColor: "amber",
    });
    room.players["bot_1"] = makePlayer({
      id: "bot_1",
      nickname: "יעל",
      isBot: true,
      botEmoji: "🦊",
      avatarColor: "orange",
    });

    const onUpdateAvatar = vi.fn();
    const lobby = createLobbyScreen(
      room,
      "host",
      "host_LBY99",
      "ready",
      "https://namesis.app",
      "שחקן",
      {
        onUpdateSettings: vi.fn(),
        onToggleHostPlays: vi.fn(),
        onHostNicknameChange: vi.fn(),
        onUpdateAvatar,
        onAddBot: vi.fn(),
        onKickPlayer: vi.fn(),
        onStartGame: vi.fn(),
        onNotify: vi.fn(),
      },
    );
    root.appendChild(lobby.element);

    // Host row has avatar badge toggle + compact instant randomizer; bot row has bot avatar badge
    expect(root.querySelectorAll('[data-avatar-badge="true"]').length).toBeGreaterThanOrEqual(2);
    expect(root.querySelector("#btn-toggle-avatar-picker")).toBeNull();

    const badgeBtn = root.querySelector<HTMLButtonElement>("#btn-lobby-avatar-badge")!;
    expect(badgeBtn).not.toBeNull();
    expect(badgeBtn.className).toContain("min-h-[44px]");
    expect(badgeBtn.className).toContain("min-w-[44px]");
    expect(badgeBtn.getAttribute("aria-expanded")).toBe("false");
    expect(badgeBtn.getAttribute("aria-controls")).toBe("lobby-avatar-picker");

    const randomBtn = root.querySelector<HTMLButtonElement>("#btn-lobby-avatar-random")!;
    expect(randomBtn).not.toBeNull();
    expect(randomBtn.className).toContain("min-h-[44px]");
    expect(randomBtn.className).toContain("min-w-[44px]");
    expect(randomBtn.textContent).toBe("🎲");
    expect(randomBtn.getAttribute("aria-label")).toBe("אווטאר אקראי");
    expect(randomBtn.getAttribute("title")).toBe("אווטאר אקראי");

    // Clicking #btn-lobby-avatar-random randomizes immediately without opening the drawer
    randomBtn.click();
    expect(onUpdateAvatar).toHaveBeenCalledTimes(1);
    const randomizedWhileClosed = onUpdateAvatar.mock.calls[0]?.[0];
    expect(randomizedWhileClosed).toBeDefined();
    expect(randomizedWhileClosed.emoji !== "🦁" || randomizedWhileClosed.color !== "amber").toBe(
      true,
    );
    expect(root.querySelector("#lobby-avatar-picker")).toBeNull();

    // Clicking #btn-lobby-avatar-badge opens #lobby-avatar-picker
    badgeBtn.click();
    const picker = root.querySelector<HTMLElement>("#lobby-avatar-picker")!;
    expect(picker).not.toBeNull();
    expect(picker.hidden).toBe(false);
    expect(
      root
        .querySelector<HTMLButtonElement>("#btn-lobby-avatar-badge")
        ?.getAttribute("aria-expanded"),
    ).toBe("true");

    // Clicking #btn-lobby-avatar-random while picker is open syncs the open picker selection
    root.querySelector<HTMLButtonElement>("#btn-lobby-avatar-random")!.click();
    expect(onUpdateAvatar).toHaveBeenCalledTimes(2);
    const randomizedWhileOpen = onUpdateAvatar.mock.calls[1]?.[0];
    expect(randomizedWhileOpen).toBeDefined();
    expect(
      picker
        .querySelector<HTMLButtonElement>(
          `[data-avatar-emoji-option="${randomizedWhileOpen.emoji}"]`,
        )
        ?.getAttribute("aria-checked"),
    ).toBe("true");

    picker.querySelector<HTMLButtonElement>('[data-avatar-emoji-option="🐼"]')!.click();
    expect(onUpdateAvatar).toHaveBeenLastCalledWith({
      emoji: "🐼",
      color: randomizedWhileOpen.color,
    });

    // Patching player list must preserve focus on #inp-host-nick
    const hostNickInput = root.querySelector<HTMLInputElement>("#inp-host-nick")!;
    hostNickInput.focus();
    expect(document.activeElement).toBe(hostNickInput);

    room.players["host_LBY99"]!.avatarEmoji = "🐼";
    lobby.patch(room, "ready");
    expect(document.activeElement).toBe(hostNickInput);
    lobby.dispose();

    // Solo mode setup card renders its own avatar picker & randomizer
    const soloRoom = createRoomState("SOL99", { hostPlays: true });
    soloRoom.players["host_SOL99"] = makePlayer({
      id: "host_SOL99",
      nickname: "דני",
      isHost: true,
      avatarEmoji: "🦁",
      avatarColor: "amber",
    });
    const onSoloAvatar = vi.fn();
    const soloLobby = createLobbyScreen(
      soloRoom,
      "host",
      "host_SOL99",
      "ready",
      "https://namesis.app",
      "דני",
      {
        onUpdateSettings: vi.fn(),
        onToggleHostPlays: vi.fn(),
        onHostNicknameChange: vi.fn(),
        onUpdateAvatar: onSoloAvatar,
        onAddBot: vi.fn(),
        onKickPlayer: vi.fn(),
        onStartGame: vi.fn(),
        onNotify: vi.fn(),
      },
      { soloMode: true },
    );
    root.replaceChildren(soloLobby.element);
    const soloToggle = root.querySelector<HTMLButtonElement>("#btn-solo-avatar-toggle")!;
    const soloRandom = root.querySelector<HTMLButtonElement>("#btn-solo-avatar-random")!;
    expect(soloToggle).not.toBeNull();
    expect(soloRandom).not.toBeNull();
    soloToggle.click();
    root
      .querySelector<HTMLButtonElement>('#solo-avatar-picker [data-avatar-color-option="sky"]')!
      .click();
    expect(onSoloAvatar).toHaveBeenCalledWith({ emoji: "🦁", color: "sky" });
    soloLobby.dispose();
  });

  it("syncs solo avatar preview badge and picker on lobby.patch without firing onUpdateAvatar", () => {
    const soloRoom = createRoomState("SOL88", { hostPlays: true });
    soloRoom.players["host_SOL88"] = makePlayer({
      id: "host_SOL88",
      nickname: "דני",
      isHost: true,
      avatarEmoji: "🦁",
      avatarColor: "amber",
    });
    const onSoloAvatar = vi.fn();
    const soloLobby = createLobbyScreen(
      soloRoom,
      "host",
      "host_SOL88",
      "ready",
      "https://namesis.app",
      "דני",
      {
        onUpdateSettings: vi.fn(),
        onToggleHostPlays: vi.fn(),
        onHostNicknameChange: vi.fn(),
        onUpdateAvatar: onSoloAvatar,
        onAddBot: vi.fn(),
        onKickPlayer: vi.fn(),
        onStartGame: vi.fn(),
        onNotify: vi.fn(),
      },
      { soloMode: true },
    );
    root.replaceChildren(soloLobby.element);

    // Open the picker drawer so both preview badge and picker radios are mounted
    root.querySelector<HTMLButtonElement>("#btn-solo-avatar-toggle")!.click();
    expect(onSoloAvatar).not.toHaveBeenCalled();

    // Patch room with a new host avatar -> must update badge + picker without firing onUpdateAvatar
    soloRoom.players["host_SOL88"]!.avatarEmoji = "🦄";
    soloRoom.players["host_SOL88"]!.avatarColor = "emerald";
    soloLobby.patch(soloRoom, "ready");

    const preview = root.querySelector<HTMLElement>("#solo-avatar-preview")!;
    expect(preview.getAttribute("data-avatar-emoji")).toBe("🦄");
    expect(preview.getAttribute("data-avatar-color")).toBe("emerald");
    expect(
      root
        .querySelector<HTMLButtonElement>('#solo-avatar-picker [data-avatar-emoji-option="🦄"]')
        ?.getAttribute("aria-checked"),
    ).toBe("true");
    expect(
      root
        .querySelector<HTMLButtonElement>(
          '#solo-avatar-picker [data-avatar-color-option="emerald"]',
        )
        ?.getAttribute("aria-checked"),
    ).toBe("true");
    expect(onSoloAvatar).not.toHaveBeenCalled();

    soloLobby.dispose();
  });

  it("renders colored-ring avatar badges across Input chips, Results cards/leaderboard, and Podium", () => {
    const room = createRoomState("AVTR1", { hostPlays: true });
    room.players["p1"] = makePlayer({
      id: "p1",
      nickname: "יעל",
      score: 210,
      avatarEmoji: "🦁",
      avatarColor: "amber",
    });
    room.players["p2"] = makePlayer({
      id: "p2",
      nickname: "תומר",
      score: 160,
      avatarEmoji: "🚀",
      avatarColor: "sky",
    });
    room.players["p3"] = makePlayer({
      id: "p3",
      nickname: "דנה",
      score: 120,
      avatarEmoji: "🦄",
      avatarColor: "violet",
    });
    room.players["p4"] = makePlayer({
      id: "p4",
      nickname: "עומר",
      score: 80,
      avatarEmoji: "🐸",
      avatarColor: "emerald",
    });

    // 1. Input screen submission chips
    room.phase = "input";
    room.round = 1;
    const inputView = createInputScreen(room, "player", "p1", {
      onSubmitGuess: vi.fn(),
      onFinishRoundEarly: vi.fn(),
      onKickPlayer: vi.fn(),
    });
    root.replaceChildren(inputView.element);
    const inputBadges = root.querySelectorAll(
      '#submission-status-chips [data-avatar-badge="true"]',
    );
    expect(inputBadges.length).toBe(4);
    expect(inputBadges[0]?.getAttribute("data-avatar-emoji")).toBe("🦁");

    // 2. Results screen reveal cards + cumulative leaderboard
    room.phase = "results";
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
        rarityBonus: 20,
        points: 120,
        rarityTier: "very_rare",
        rarityPct: 41,
        source: "local_db",
      },
      {
        playerId: "p2",
        nickname: "תומר",
        submittedName: "דוד",
        canonicalName: "דוד",
        count: 50000,
        status: "valid",
        rank: 2,
        basePoints: 60,
        rarityBonus: 0,
        points: 60,
        rarityTier: null,
        rarityPct: 90,
        source: "local_db",
      },
    ];
    const resultsView = createResultsScreen(room, "host", "p1", new Map(), {
      onNextRound: vi.fn(),
      onPlayCue: vi.fn(),
    });
    root.replaceChildren(resultsView.element);
    expect(root.querySelectorAll('#leaderboard-card [data-avatar-badge="true"]').length).toBe(4);
    expect(root.querySelectorAll('[data-avatar-badge="true"]').length).toBe(6);
    resultsView.dispose();

    // 3. Podium pedestals (top 3) + extra standings (4th place)
    room.phase = "podium";
    const podiumView = createPodiumScreen(room, "host", "p1", "https://namesis.app/?room=AVTR1", {
      onPlayAgain: vi.fn(),
      onReturnHome: vi.fn(),
      onNotify: vi.fn(),
      onPlayCue: vi.fn(),
    });
    root.replaceChildren(podiumView.element);
    const podiumBadges = root.querySelectorAll('[data-avatar-badge="true"]');
    expect(podiumBadges.length).toBe(4);
    expect(localStorage.getItem(PLAYER_AVATAR_STORAGE_KEY)).toBeNull();
  });

  it("exposes active avatar in trigger aria-labels, moves focus on open, supports Escape on triggers, and restores Multiplayer Lobby focus to the opener", () => {
    // 1. formatAvatarTriggerLabel preserves base prefix followed by emoji & ring color labels
    expect(formatAvatarTriggerLabel({ emoji: "🦁", color: "amber" }, "שנה אווטאר")).toBe(
      "שנה אווטאר: אריה, צבע מסגרת ענבר",
    );

    // 2. Home screen: dynamic aria-label, focusSelected on open, Escape from toggle button
    const home = createHomeScreen(
      {
        initialRoomCode: "",
        initialNickname: "",
        initialAvatar: { emoji: "🦊", color: "teal" },
        isDeepLinked: false,
        isJoining: false,
        errorMessage: "",
      },
      {
        onSoloQuickPlay: vi.fn(),
        onCreateHostRoom: vi.fn(),
        onJoinRoom: vi.fn(),
        onAvatarChange: vi.fn(),
        onClearDeepLink: vi.fn(),
      },
    );
    root.replaceChildren(home.element);

    const homeToggle = root.querySelector<HTMLButtonElement>("#btn-home-avatar-toggle")!;
    const homeDrawer = root.querySelector<HTMLElement>("#home-avatar-picker")!;
    expect(homeToggle.getAttribute("aria-label")).toBe(
      "בחירת אווטאר וצבע מסגרת: שועל, צבע מסגרת טורקיז",
    );

    homeToggle.click();
    expect(homeDrawer.hidden).toBe(false);
    expect(document.activeElement).toBe(
      homeDrawer.querySelector<HTMLButtonElement>('[data-avatar-emoji-option="🦊"]'),
    );

    // Escape directly on #btn-home-avatar-toggle closes the open drawer
    homeToggle.focus();
    homeToggle.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(homeDrawer.hidden).toBe(true);
    expect(homeToggle.getAttribute("aria-expanded")).toBe("false");

    // Reopening focuses selected emoji again and selecting updates aria-label
    homeToggle.click();
    expect(document.activeElement).toBe(
      homeDrawer.querySelector<HTMLButtonElement>('[data-avatar-emoji-option="🦊"]'),
    );
    homeDrawer.querySelector<HTMLButtonElement>('[data-avatar-emoji-option="🚀"]')!.click();
    homeDrawer.querySelector<HTMLButtonElement>('[data-avatar-color-option="violet"]')!.click();
    expect(homeToggle.getAttribute("aria-label")).toBe(
      "בחירת אווטאר וצבע מסגרת: רקטה, צבע מסגרת סגול",
    );
    home.dispose?.();

    // 3. Multiplayer Lobby: dynamic aria-labels, opener focus restoration, Escape on both triggers
    const room = createRoomState("LBYF1", { hostPlays: true });
    room.players["host_LBYF1"] = makePlayer({
      id: "host_LBYF1",
      nickname: "שחקן",
      isHost: true,
      avatarEmoji: "🦄",
      avatarColor: "pink",
    });
    const lobby = createLobbyScreen(
      room,
      "host",
      "host_LBYF1",
      "ready",
      "https://namesis.app",
      "שחקן",
      {
        onUpdateSettings: vi.fn(),
        onToggleHostPlays: vi.fn(),
        onHostNicknameChange: vi.fn(),
        onUpdateAvatar: vi.fn(),
        onAddBot: vi.fn(),
        onKickPlayer: vi.fn(),
        onStartGame: vi.fn(),
        onNotify: vi.fn(),
      },
    );
    root.replaceChildren(lobby.element);

    const badgeTrigger = root.querySelector<HTMLButtonElement>("#btn-lobby-avatar-badge")!;
    const randomTrigger = root.querySelector<HTMLButtonElement>("#btn-lobby-avatar-random")!;
    expect(root.querySelector("#btn-toggle-avatar-picker")).toBeNull();
    expect(badgeTrigger.getAttribute("aria-label")).toBe("שינוי אווטאר: חד-קרן, צבע מסגרת ורוד");
    expect(randomTrigger.getAttribute("aria-label")).toBe("אווטאר אקראי");

    // Open from #btn-lobby-avatar-badge -> Escape inside picker restores focus to #btn-lobby-avatar-badge
    badgeTrigger.click();
    const lobbyPicker = root.querySelector<HTMLElement>("#lobby-avatar-picker")!;
    expect(document.activeElement).toBe(
      lobbyPicker.querySelector<HTMLButtonElement>('[data-avatar-emoji-option="🦄"]'),
    );
    (document.activeElement as HTMLElement).dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
    expect(root.querySelector("#lobby-avatar-picker")).toBeNull();
    expect(document.activeElement).toBe(root.querySelector("#btn-lobby-avatar-badge"));

    // Escape directly on #btn-lobby-avatar-badge closes drawer and keeps focus on badge trigger
    root.querySelector<HTMLButtonElement>("#btn-lobby-avatar-badge")!.click();
    const reopenedBadgeTrigger = root.querySelector<HTMLButtonElement>("#btn-lobby-avatar-badge")!;
    reopenedBadgeTrigger.focus();
    reopenedBadgeTrigger.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
    expect(root.querySelector("#lobby-avatar-picker")).toBeNull();
    expect(document.activeElement).toBe(root.querySelector("#btn-lobby-avatar-badge"));

    // Patching avatar updates badge trigger aria-label
    room.players["host_LBYF1"]!.avatarEmoji = "🐼";
    room.players["host_LBYF1"]!.avatarColor = "emerald";
    lobby.patch(room, "ready");
    expect(root.querySelector("#btn-lobby-avatar-badge")?.getAttribute("aria-label")).toBe(
      "שינוי אווטאר: פנדה, צבע מסגרת אמרלד",
    );
    lobby.dispose();

    // 4. Solo Lobby: dynamic aria-label, focusSelected on open, Escape on toggle, patch sync
    const soloRoom = createRoomState("SOLF1", { hostPlays: true });
    soloRoom.players["host_SOLF1"] = makePlayer({
      id: "host_SOLF1",
      nickname: "דני",
      isHost: true,
      avatarEmoji: "🐸",
      avatarColor: "sky",
    });
    const soloLobby = createLobbyScreen(
      soloRoom,
      "host",
      "host_SOLF1",
      "ready",
      "https://namesis.app",
      "דני",
      {
        onUpdateSettings: vi.fn(),
        onToggleHostPlays: vi.fn(),
        onHostNicknameChange: vi.fn(),
        onUpdateAvatar: vi.fn(),
        onAddBot: vi.fn(),
        onKickPlayer: vi.fn(),
        onStartGame: vi.fn(),
        onNotify: vi.fn(),
      },
      { soloMode: true },
    );
    root.replaceChildren(soloLobby.element);

    const soloToggle = root.querySelector<HTMLButtonElement>("#btn-solo-avatar-toggle")!;
    const soloDrawer = root.querySelector<HTMLElement>("#solo-avatar-picker")!;
    expect(soloToggle.getAttribute("aria-label")).toBe(
      "בחירת אווטאר וצבע מסגרת: צפרדע, צבע מסגרת תכלת",
    );

    soloToggle.click();
    expect(soloDrawer.hidden).toBe(false);
    expect(document.activeElement).toBe(
      soloDrawer.querySelector<HTMLButtonElement>('[data-avatar-emoji-option="🐸"]'),
    );

    // Escape directly on #btn-solo-avatar-toggle closes the drawer
    soloToggle.focus();
    soloToggle.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(soloDrawer.hidden).toBe(true);
    expect(soloToggle.getAttribute("aria-expanded")).toBe("false");

    // Patching updates solo toggle aria-label
    soloRoom.players["host_SOLF1"]!.avatarEmoji = "🦉";
    soloRoom.players["host_SOLF1"]!.avatarColor = "indigo";
    soloLobby.patch(soloRoom, "ready");
    expect(soloToggle.getAttribute("aria-label")).toBe(
      "בחירת אווטאר וצבע מסגרת: ינשוף, צבע מסגרת אינדיגו",
    );
    soloLobby.dispose();
  });

  it("shows persistent host disconnect banner across lobby, countdown, input, results, and podium, preserves #inp-guess focus/value, and reconnects live with recovery toast", async () => {
    vi.useFakeTimers();
    type HostCallbacksArg = Parameters<typeof createHostTransport>[0];
    let capturedHostCbs: HostCallbacksArg | null = null;
    let activeCode = "";
    let currentStatus: "idle" | "connecting" | "ready" | "reconnecting" | "offline" | "error" =
      "ready";
    const reconnectSpy = vi.fn(() => {
      currentStatus = "reconnecting";
      capturedHostCbs?.onPeerStatusChange("reconnecting", activeCode);
    });

    vi.mocked(createHostTransport).mockImplementationOnce((callbacks) => {
      capturedHostCbs = callbacks;
      return {
        get status() {
          return currentStatus;
        },
        get roomCode() {
          return activeCode;
        },
        get relayHostToken() {
          return "tok_banner_test";
        },
        get relayPlayerSenders() {
          return {};
        },
        get playerReconnectTokens() {
          return {};
        },
        start(code: string) {
          activeCode = code;
          currentStatus = "ready";
          callbacks.onPeerStatusChange("ready", code);
        },
        reconnect: reconnectSpy,
        broadcast: vi.fn(),
        kickPeer: vi.fn(),
        dispose: vi.fn(),
      };
    });

    const dispose = mountNamesisApp(root);

    // Create multiplayer party room, enable hostPlays, add 1 bot, set 1 round for full lifecycle traversal
    root.querySelector<HTMLButtonElement>("#btn-create-room")!.click();
    expect(capturedHostCbs).not.toBeNull();

    const bannerWrap = root.querySelector<HTMLElement>("#host-status-banner-wrap")!;
    const bannerEl = root.querySelector<HTMLElement>("#host-disconnect-banner")!;
    const retryBtn = root.querySelector<HTMLButtonElement>("#btn-host-banner-reconnect")!;
    expect(bannerWrap).not.toBeNull();
    expect(bannerWrap.hidden).toBe(true);
    expect(bannerEl.getAttribute("role")).toBeNull();
    expect(bannerEl.getAttribute("aria-live")).toBeNull();
    expect(retryBtn.className).toContain("btn-action-danger");
    expect(retryBtn.className).toContain("min-h-[44px]");
    expect(retryBtn.className).not.toMatch(/(?:^|\s)(?:hover:)?bg-rose-500(?:\s|$)/);

    const getAnnouncerText = (politeness: "polite" | "assertive"): string => {
      const announcer = getActiveAnnouncerElement();
      if (!announcer) return "";
      return Array.from(
        announcer.querySelectorAll<HTMLElement>(`[data-namesis-live-region="${politeness}"]`),
      )
        .map((n) => n.textContent ?? "")
        .join("");
    };

    // Verify banner is directly below topNav and before #main-content
    const navEl = root.querySelector("nav")!;
    const mainEl = root.querySelector("#main-content")!;
    expect(navEl.nextElementSibling).toBe(bannerWrap);
    expect(bannerWrap.nextElementSibling).toBe(mainEl);

    // 1. LOBBY phase: offline -> shows banner AND lobby #btn-lobby-reconnect
    const focusAnchor = root.querySelector<HTMLButtonElement>("#btn-add-bot")!;
    focusAnchor.focus();
    capturedHostCbs!.onPeerStatusChange("offline", activeCode);
    expect(bannerWrap.hidden).toBe(false);
    expect(bannerEl.textContent).toContain("החיבור לרשת נותק");
    expect(retryBtn.disabled).toBe(false);
    expect(getAnnouncerText("assertive")).toContain("החיבור לרשת נותק");
    expect(document.activeElement).toBe(focusAnchor);

    const peerBadge = root.querySelector<HTMLElement>("#peer-status-badge")!;
    const lobbyReconnectBtn = root.querySelector<HTMLButtonElement>("#btn-lobby-reconnect")!;
    expect(peerBadge.getAttribute("role")).toBeNull();
    expect(peerBadge.getAttribute("aria-live")).toBeNull();
    expect(lobbyReconnectBtn).not.toBeNull();
    expect(peerBadge.contains(lobbyReconnectBtn)).toBe(false);
    expect(lobbyReconnectBtn.className).toContain("btn-action-danger");
    expect(lobbyReconnectBtn.className).toContain("min-h-[44px]");
    expect(lobbyReconnectBtn.className).not.toMatch(/(?:^|\s)(?:hover:)?bg-rose-500(?:\s|$)/);
    lobbyReconnectBtn.click();
    expect(reconnectSpy).toHaveBeenCalledTimes(1);
    expect(bannerWrap.hidden).toBe(false);
    expect(bannerEl.textContent).toContain("מנסה להתחבר מחדש");
    expect(retryBtn.disabled).toBe(true);
    expect(getAnnouncerText("polite")).toContain("מנסה להתחבר מחדש");

    // Recovery back to ready hides banner and shows Hebrew recovery toast
    capturedHostCbs!.onPeerStatusChange("ready", activeCode);
    expect(bannerWrap.hidden).toBe(true);
    expect(root.querySelector("#toast-banner")?.textContent).toContain("החיבור לחדר חזר");

    // Prepare 3-round game (hostPlays + 1 bot) to traverse countdown -> input -> results -> podium
    root.querySelector<HTMLButtonElement>("#btn-toggle-host-plays")!.click();
    root.querySelector<HTMLButtonElement>("#btn-add-bot")!.click();
    const threeRoundsRadio = root.querySelector<HTMLInputElement>('input[type="radio"][value="3"]');
    expect(threeRoundsRadio).not.toBeNull();
    threeRoundsRadio!.checked = true;
    threeRoundsRadio!.dispatchEvent(new Event("change", { bubbles: true }));

    // Start game -> COUNTDOWN phase
    root.querySelector<HTMLButtonElement>("#btn-start-game")!.click();
    expect(root.querySelector("#countdown-number")).not.toBeNull();

    // 2. COUNTDOWN phase: error state displays banner
    capturedHostCbs!.onPeerStatusChange("error", activeCode);
    expect(bannerWrap.hidden).toBe(false);
    expect(bannerEl.textContent).toContain("שגיאה בחיבור לחדר");
    expect(retryBtn.disabled).toBe(false);
    capturedHostCbs!.onPeerStatusChange("ready", activeCode);
    expect(bannerWrap.hidden).toBe(true);

    // Advance past countdown -> INPUT phase
    await vi.advanceTimersByTimeAsync(4_000);
    const inpGuess = root.querySelector<HTMLInputElement>("#inp-guess")!;
    expect(inpGuess).not.toBeNull();
    const roomCodeBeforeDrop = root.querySelector("#btn-room-invite")?.textContent?.trim();
    expect(roomCodeBeforeDrop).toBe(activeCode);

    // Focus #inp-guess and type a partial Hebrew name
    inpGuess.focus();
    inpGuess.value = "אביג";
    inpGuess.dispatchEvent(new Event("input", { bubbles: true }));
    expect(document.activeElement).toBe(inpGuess);

    // 3. INPUT phase: toggle reconnecting -> offline -> click banner Retry -> ready
    capturedHostCbs!.onPeerStatusChange("reconnecting", activeCode);
    expect(bannerWrap.hidden).toBe(false);
    expect(retryBtn.disabled).toBe(true);
    expect(root.querySelector("#inp-guess")).toBe(inpGuess);
    expect(inpGuess.value).toBe("אביג");
    expect(document.activeElement).toBe(inpGuess);

    capturedHostCbs!.onPeerStatusChange("offline", activeCode);
    expect(bannerWrap.hidden).toBe(false);
    expect(retryBtn.disabled).toBe(false);
    expect(root.querySelector("#inp-guess")).toBe(inpGuess);
    expect(inpGuess.value).toBe("אביג");
    expect(document.activeElement).toBe(inpGuess);

    // Click Retry button on banner -> triggers reconnect(), disables button, then ready hides banner
    retryBtn.click();
    expect(reconnectSpy).toHaveBeenCalledTimes(2);
    expect(retryBtn.disabled).toBe(true);

    capturedHostCbs!.onPeerStatusChange("ready", activeCode);
    expect(bannerWrap.hidden).toBe(true);
    expect(root.querySelector("#inp-guess")).toBe(inpGuess);
    expect(inpGuess.value).toBe("אביג");
    expect(root.querySelector("#btn-room-invite")?.textContent?.trim()).toBe(roomCodeBeforeDrop);

    // Submit guess and finish rounds to reach RESULTS and PODIUM
    inpGuess.value = "עתליה";
    inpGuess.dispatchEvent(new Event("input", { bubbles: true }));
    root.querySelector<HTMLButtonElement>("#btn-submit-guess")!.click();
    await vi.advanceTimersByTimeAsync(35_000);

    // 4. RESULTS phase: offline shows banner, ready hides it
    expect(root.querySelector("#btn-next-round")).not.toBeNull();
    capturedHostCbs!.onPeerStatusChange("offline", activeCode);
    expect(bannerWrap.hidden).toBe(false);
    capturedHostCbs!.onPeerStatusChange("ready", activeCode);
    expect(bannerWrap.hidden).toBe(true);

    // Finish remaining rounds to reach PODIUM
    for (let r = 2; r <= 3; r += 1) {
      root.querySelector<HTMLButtonElement>("#btn-next-round")!.click();
      await vi.advanceTimersByTimeAsync(4_000);
      const roundInp = root.querySelector<HTMLInputElement>("#inp-guess");
      if (roundInp) {
        roundInp.value = "דוד";
        roundInp.dispatchEvent(new Event("input", { bubbles: true }));
        root.querySelector<HTMLButtonElement>("#btn-submit-guess")?.click();
      }
      await vi.advanceTimersByTimeAsync(35_000);
    }
    root.querySelector<HTMLButtonElement>("#btn-next-round")!.click();

    // 5. PODIUM phase: offline shows banner, leaving room hides it
    expect(root.querySelector("#btn-play-again")).not.toBeNull();
    capturedHostCbs!.onPeerStatusChange("offline", activeCode);
    expect(bannerWrap.hidden).toBe(false);

    // Leaving room hides the banner
    root.querySelector<HTMLButtonElement>("#btn-exit-room")!.click();
    root.querySelector<HTMLButtonElement>("#btn-confirm-exit")!.click();
    expect(bannerWrap.hidden).toBe(true);

    dispose();
  });

  it("never shows the host disconnect banner in solo host sessions or guest sessions", () => {
    // 1. Solo host session starts with peerStatus="offline" -> banner must stay hidden
    const disposeSolo = mountNamesisApp(root);
    root.querySelector<HTMLButtonElement>("#btn-solo-quick-play")!.click();
    const soloBannerWrap = root.querySelector<HTMLElement>("#host-status-banner-wrap")!;
    expect(soloBannerWrap.hidden).toBe(true);
    disposeSolo();

    // 2. Guest session receiving offline/reconnecting status -> banner must stay hidden
    let capturedClientCbs: Parameters<typeof createClientTransport>[0] | null = null;
    vi.mocked(createClientTransport).mockImplementationOnce((cbs) => {
      capturedClientCbs = cbs;
      return {
        get status() {
          return "offline" as const;
        },
        get isLocalTab() {
          return false;
        },
        get reconnectState() {
          return {
            state: "offline" as const,
            attempt: 3,
            maxAttempts: 3,
            reason: "connection_lost" as const,
          };
        },
        connect: vi.fn(),
        reconnect: vi.fn(() => true),
        submitGuess: vi.fn(() => Promise.resolve(true)),
        leave: vi.fn(),
        dispose: vi.fn(),
      };
    });

    const disposeGuest = mountNamesisApp(root);
    const codeInput = root.querySelector<HTMLInputElement>("#inp-room")!;
    const nickInput = root.querySelector<HTMLInputElement>("#inp-nick")!;
    codeInput.value = "GST12";
    codeInput.dispatchEvent(new Event("input", { bubbles: true }));
    nickInput.value = "אורח";
    nickInput.dispatchEvent(new Event("input", { bubbles: true }));
    root.querySelector<HTMLButtonElement>("#btn-join-room")!.click();

    const guestRoom = createRoomState("GST12");
    guestRoom.players["p_guest"] = makePlayer({ id: "p_guest", nickname: "אורח" });
    capturedClientCbs!.onJoinAck({
      type: "JOIN_ACK",
      accepted: true,
      playerId: "p_guest",
      assignedNickname: "אורח",
      room: guestRoom,
    });
    capturedClientCbs!.onStatusChange("offline");

    const guestBannerWrap = root.querySelector<HTMLElement>("#host-status-banner-wrap")!;
    expect(guestBannerWrap.hidden).toBe(true);
    expect(root.querySelector("#btn-lobby-reconnect")).toBeNull();
    disposeGuest();
  });
});

describe("Host Moderation: Room Lock, Universal Kick, Rejoin Blocklist & Rematch Pruning", () => {
  let root: HTMLElement;

  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    root = document.createElement("div");
    document.body.replaceChildren(root);
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    root.remove();
  });

  it("toggles room lock from lobby, mid-game invite modal, and header pill, blocking new joins while allowing REJOIN", () => {
    const hostTransportMock = vi.mocked(createHostTransport);
    hostTransportMock.mockClear();

    const dispose = mountNamesisApp(root);
    root.querySelector<HTMLButtonElement>("#btn-create-room")!.click();

    const hostCallbacks = hostTransportMock.mock.calls[0]![0];
    const hostInstance = hostTransportMock.mock.results[0]!.value;

    // Guest joins while room is unlocked
    const join1 = hostCallbacks.onClientJoin("p_alice", "אליס", false);
    expect(join1.accepted).toBe(true);

    // Lock room from lobby invite panel
    const lobbyLockBtn = root.querySelector<HTMLButtonElement>("#btn-lobby-room-lock")!;
    expect(lobbyLockBtn).not.toBeNull();
    expect(lobbyLockBtn.getAttribute("aria-checked")).toBe("false");
    expect(lobbyLockBtn.classList.contains("border-slate-400/80")).toBe(true);
    expect(lobbyLockBtn.classList.contains("border-slate-700/80")).toBe(false);
    const unlockedLobbyTrack = lobbyLockBtn.querySelector<HTMLElement>("[data-switch-track]")!;
    expect(unlockedLobbyTrack.classList.contains("namesis-switch-track")).toBe(true);
    expect(unlockedLobbyTrack.dataset["checked"]).toBe("false");
    lobbyLockBtn.click();

    expect(lobbyLockBtn.getAttribute("aria-checked")).toBe("true");
    const lockedLobbyTrack = lobbyLockBtn.querySelector<HTMLElement>("[data-switch-track]")!;
    expect(lockedLobbyTrack.classList.contains("namesis-switch-track")).toBe(true);
    expect(lockedLobbyTrack.dataset["checked"]).toBe("true");
    // Header lock & invite controls stay hidden during lobby while inline card is visible
    expect(root.querySelector<HTMLButtonElement>("#btn-header-room-lock")?.hidden).toBe(true);
    expect(root.querySelector<HTMLButtonElement>("#btn-room-invite")?.hidden).toBe(true);
    // Broadcast carried isLocked === true
    const lastBroadcastRoom = hostInstance.broadcast.mock.calls.at(-1)?.[0] as RoomState;
    expect(lastBroadcastRoom.isLocked).toBe(true);

    // New joiner is rejected with localized Hebrew message while locked
    const rejectedNew = hostCallbacks.onClientJoin("p_bob", "בוב", false);
    expect(rejectedNew.accepted).toBe(false);
    expect(rejectedNew.reason).toContain("נעול");

    // Existing player disconnects and reconnects with isRejoin === true -> still accepted!
    hostCallbacks.onPeerDisconnected("p_alice");
    const rejoinExisting = hostCallbacks.onClientJoin("p_alice", "אליס", true);
    expect(rejoinExisting.accepted).toBe(true);

    // Start match -> header lock & invite buttons appear synced with room.isLocked === true
    root.querySelector<HTMLButtonElement>("#btn-toggle-host-plays")!.click();
    root.querySelector<HTMLButtonElement>("#btn-start-game")!.click();
    const headerLockBtn = root.querySelector<HTMLButtonElement>("#btn-header-room-lock")!;
    const headerInviteBtn = root.querySelector<HTMLButtonElement>("#btn-room-invite")!;
    expect(headerLockBtn.hidden).toBe(false);
    expect(headerLockBtn.getAttribute("aria-pressed")).toBe("true");
    expect(headerLockBtn.dataset.roomLocked).toBe("true");
    expect(headerInviteBtn.hidden).toBe(false);

    // Open mid-game invite modal and unlock from inside the modal
    headerInviteBtn.click();
    const modalLockBtn = root.querySelector<HTMLButtonElement>("#btn-modal-room-lock")!;
    expect(modalLockBtn).not.toBeNull();
    expect(modalLockBtn.getAttribute("aria-checked")).toBe("true");
    const lockedModalTrack = modalLockBtn.querySelector<HTMLElement>("[data-switch-track]")!;
    expect(lockedModalTrack.classList.contains("namesis-switch-track")).toBe(true);
    expect(lockedModalTrack.dataset["checked"]).toBe("true");
    modalLockBtn.click();

    expect(modalLockBtn.getAttribute("aria-checked")).toBe("false");
    expect(modalLockBtn.classList.contains("border-slate-400/80")).toBe(true);
    expect(modalLockBtn.classList.contains("border-slate-700/80")).toBe(false);
    const unlockedModalTrack = modalLockBtn.querySelector<HTMLElement>("[data-switch-track]")!;
    expect(unlockedModalTrack.classList.contains("namesis-switch-track")).toBe(true);
    expect(unlockedModalTrack.dataset["checked"]).toBe("false");
    expect(headerLockBtn.getAttribute("aria-pressed")).toBe("false");
    expect(headerLockBtn.dataset.roomLocked).toBe("false");

    // Now new joiner is accepted
    const acceptedNew = hostCallbacks.onClientJoin("p_bob", "בוב", false);
    expect(acceptedNew.accepted).toBe(true);

    dispose();
  });

  it("renders universal mid-round kick buttons on input screen with 2-tap confirm for connected players, preserves #inp-guess, and excludes disconnected players from pendingHumanCount", () => {
    const onKickPlayer = vi.fn();
    const onFinishRoundEarly = vi.fn();
    const room = createRoomState("MOD01", { hostPlays: true, roundDurationSec: 30 });
    room.phase = "input";
    room.round = 1;
    room.roundRemainingMs = 20_000;
    room.players["host_MOD01"] = makePlayer({
      id: "host_MOD01",
      nickname: "תמר",
      isHost: true,
      connected: true,
    });
    room.players["p_idle"] = makePlayer({
      id: "p_idle",
      nickname: "דנה",
      connected: true,
    });
    room.players["p_disc"] = makePlayer({
      id: "p_disc",
      nickname: "איתי",
      connected: false,
    });
    room.submittedPlayerIds = ["host_MOD01"];

    const view = createInputScreen(room, "host", "host_MOD01", {
      onSubmitGuess: vi.fn(),
      onFinishRoundEarly,
      onKickPlayer,
    });
    root.replaceChildren(view.element);

    // Host's own chip never has a kick button
    const hostChip = root.querySelector('[data-player-chip-id="host_MOD01"]')!;
    expect(hostChip.querySelector("button")).toBeNull();

    // Disconnected player chip has immediate kick button
    const discKickBtn = root.querySelector<HTMLButtonElement>(
      '[data-player-chip-id="p_disc"] [data-kick-player-id="p_disc"]',
    )!;
    expect(discKickBtn).not.toBeNull();
    expect(discKickBtn.className).toContain("min-h-[44px]");

    // Connected player chip has kick button requiring lightweight 2-tap confirmation
    const idleKickBtn = root.querySelector<HTMLButtonElement>(
      '[data-player-chip-id="p_idle"] [data-kick-player-id="p_idle"]',
    )!;
    expect(idleKickBtn).not.toBeNull();
    expect(idleKickBtn.className).toContain("min-h-[44px]");

    // First tap enters confirm state without kicking yet
    idleKickBtn.click();
    expect(onKickPlayer).not.toHaveBeenCalled();

    const confirmBtn = root.querySelector<HTMLButtonElement>(
      '[data-confirm-kick-player-id="p_idle"]',
    )!;
    expect(confirmBtn).not.toBeNull();
    expect(confirmBtn.textContent).toContain("אשר הסרה");

    // Second tap executes kick
    confirmBtn.click();
    expect(onKickPlayer).toHaveBeenCalledTimes(1);
    expect(onKickPlayer).toHaveBeenCalledWith("p_idle");

    // Now simulate p_idle removed; only host (submitted) + p_disc (disconnected) remain.
    // pendingHumanCount must exclude disconnected p_disc so early finish triggers directly without confirm bar!
    delete room.players["p_idle"];
    view.patchRoom(room);
    view.updateTimer(20_000, 30_000);

    const earlyBtn = root.querySelector<HTMLButtonElement>("#btn-finish-round-early")!;
    expect(earlyBtn.disabled).toBe(false);
    earlyBtn.click();
    expect(onFinishRoundEarly).toHaveBeenCalledTimes(1);

    // Also verify #inp-guess is never recreated when patching chips after a kick
    const roomWithUnsubs = createRoomState("MOD02", { hostPlays: true, roundDurationSec: 30 });
    roomWithUnsubs.phase = "input";
    roomWithUnsubs.round = 1;
    roomWithUnsubs.roundRemainingMs = 20_000;
    roomWithUnsubs.players["host_MOD02"] = makePlayer({
      id: "host_MOD02",
      nickname: "תמר",
      isHost: true,
      connected: true,
    });
    roomWithUnsubs.players["p_other"] = makePlayer({
      id: "p_other",
      nickname: "נועה",
      connected: true,
    });
    const view2 = createInputScreen(roomWithUnsubs, "host", "host_MOD02", {
      onSubmitGuess: vi.fn(),
      onFinishRoundEarly: vi.fn(),
      onKickPlayer: vi.fn(),
    });
    root.replaceChildren(view2.element);
    const inputBefore = root.querySelector<HTMLInputElement>("#inp-guess")!;
    inputBefore.value = "אחיתופל";
    root.querySelector<HTMLButtonElement>('[data-kick-player-id="p_other"]')!.click();
    delete roomWithUnsubs.players["p_other"];
    view2.patchRoom(roomWithUnsubs);
    const inputAfter = root.querySelector<HTMLInputElement>("#inp-guess")!;
    expect(inputAfter).toBe(inputBefore);
    expect(inputAfter.value).toBe("אחיתופל");

    view.dispose();
    view2.dispose();
  });

  it("keeps mid-round kick confirmation open past 5s, supports Cancel button and Escape with focus restoration, and dismisses on outside pointerdown without stealing focus", () => {
    vi.useFakeTimers();
    try {
      const onKickPlayer = vi.fn();
      const room = createRoomState("MOD04", { hostPlays: true, roundDurationSec: 30 });
      room.phase = "input";
      room.round = 1;
      room.roundRemainingMs = 20_000;
      room.players["host_MOD04"] = makePlayer({
        id: "host_MOD04",
        nickname: "תמר",
        isHost: true,
        connected: true,
      });
      room.players["p_idle"] = makePlayer({
        id: "p_idle",
        nickname: "דנה",
        connected: true,
      });
      room.players["p_other"] = makePlayer({
        id: "p_other",
        nickname: "נועה",
        connected: true,
      });

      const view = createInputScreen(room, "host", "host_MOD04", {
        onSubmitGuess: vi.fn(),
        onFinishRoundEarly: vi.fn(),
        onKickPlayer,
      });
      root.replaceChildren(view.element);

      // Enter kick confirmation for p_idle
      const idleKickBtn = root.querySelector<HTMLButtonElement>('[data-kick-player-id="p_idle"]')!;
      idleKickBtn.focus();
      idleKickBtn.click();

      const confirmBtn = root.querySelector<HTMLButtonElement>(
        '[data-confirm-kick-player-id="p_idle"]',
      )!;
      const cancelBtn = root.querySelector<HTMLButtonElement>(
        '[data-cancel-kick-player-id="p_idle"]',
      )!;
      expect(confirmBtn).not.toBeNull();
      expect(cancelBtn).not.toBeNull();
      expect(document.activeElement).toBe(confirmBtn);
      expect(cancelBtn.type).toBe("button");
      expect(cancelBtn.className).toContain("min-h-[44px]");
      expect(cancelBtn.textContent).toBe("ביטול");
      expect(cancelBtn.getAttribute("aria-label")).toBe("ביטול הסרת דנה");
      expect(cancelBtn.hasAttribute("data-kick-btn")).toBe(false);

      // Confirmation persists past the old 5,000 ms timeout (WCAG 2.2 SC 2.2.1)
      vi.advanceTimersByTime(15_000);
      expect(root.querySelector('[data-confirm-kick-player-id="p_idle"]')).not.toBeNull();
      expect(root.querySelector('[data-cancel-kick-player-id="p_idle"]')).not.toBeNull();
      expect(onKickPlayer).not.toHaveBeenCalled();

      // Pointerdown inside the confirming chip must NOT dismiss confirmation
      confirmBtn.dispatchEvent(new Event("pointerdown", { bubbles: true }));
      expect(root.querySelector('[data-confirm-kick-player-id="p_idle"]')).not.toBeNull();

      // Clicking "ביטול" dismisses confirmation and restores focus to [data-kick-player-id="p_idle"]
      cancelBtn.focus();
      cancelBtn.click();
      expect(onKickPlayer).not.toHaveBeenCalled();
      expect(root.querySelector('[data-confirm-kick-player-id="p_idle"]')).toBeNull();
      expect(root.querySelector('[data-cancel-kick-player-id="p_idle"]')).toBeNull();
      const restoredKickBtn1 = root.querySelector<HTMLButtonElement>(
        '[data-kick-player-id="p_idle"]',
      )!;
      expect(restoredKickBtn1).not.toBeNull();
      expect(document.activeElement).toBe(restoredKickBtn1);

      // Re-enter confirmation and press Escape on "אשר הסרה" -> dismisses & restores focus
      restoredKickBtn1.click();
      const confirmBtn2 = root.querySelector<HTMLButtonElement>(
        '[data-confirm-kick-player-id="p_idle"]',
      )!;
      expect(document.activeElement).toBe(confirmBtn2);
      const escEvent = new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
      });
      confirmBtn2.dispatchEvent(escEvent);
      expect(escEvent.defaultPrevented).toBe(true);
      expect(onKickPlayer).not.toHaveBeenCalled();
      expect(root.querySelector('[data-confirm-kick-player-id="p_idle"]')).toBeNull();
      const restoredKickBtn2 = root.querySelector<HTMLButtonElement>(
        '[data-kick-player-id="p_idle"]',
      )!;
      expect(document.activeElement).toBe(restoredKickBtn2);

      // Re-enter confirmation and press Escape on "ביטול" -> dismisses & restores focus
      restoredKickBtn2.click();
      const cancelBtn2 = root.querySelector<HTMLButtonElement>(
        '[data-cancel-kick-player-id="p_idle"]',
      )!;
      cancelBtn2.focus();
      cancelBtn2.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
      expect(root.querySelector('[data-confirm-kick-player-id="p_idle"]')).toBeNull();
      expect(document.activeElement).toBe(
        root.querySelector<HTMLButtonElement>('[data-kick-player-id="p_idle"]'),
      );

      // Switching confirmation to another connected player replaces confirmingKickPlayerId cleanly
      root.querySelector<HTMLButtonElement>('[data-kick-player-id="p_idle"]')!.click();
      expect(root.querySelector('[data-confirm-kick-player-id="p_idle"]')).not.toBeNull();
      root.querySelector<HTMLButtonElement>('[data-kick-player-id="p_other"]')!.click();
      expect(root.querySelector('[data-confirm-kick-player-id="p_idle"]')).toBeNull();
      expect(root.querySelector('[data-confirm-kick-player-id="p_other"]')).not.toBeNull();

      // Outside pointerdown on #inp-guess dismisses confirmation without stealing focus
      const guessInput = root.querySelector<HTMLInputElement>("#inp-guess")!;
      guessInput.focus();
      expect(document.activeElement).toBe(guessInput);
      guessInput.dispatchEvent(new Event("pointerdown", { bubbles: true }));
      expect(root.querySelector('[data-confirm-kick-player-id="p_other"]')).toBeNull();
      expect(root.querySelector('[data-kick-player-id="p_other"]')).not.toBeNull();
      expect(document.activeElement).toBe(guessInput);
      expect(onKickPlayer).not.toHaveBeenCalled();

      view.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("renders host-only kick buttons on results and podium screens (never on host) and patches in-place", () => {
    const onKickResults = vi.fn();
    const room = createRoomState("MOD03", { hostPlays: true, roundsCount: 3 });
    room.phase = "results";
    room.round = 1;
    room.players["host_MOD03"] = makePlayer({
      id: "host_MOD03",
      nickname: "תמר",
      isHost: true,
      score: 100,
    });
    room.players["p_guest"] = makePlayer({
      id: "p_guest",
      nickname: "עומר",
      score: 70,
    });
    room.roundResults[1] = [];

    const resultsView = createResultsScreen(room, "host", "host_MOD03", new Map(), {
      onNextRound: vi.fn(),
      onPlayCue: vi.fn(),
      onKickPlayer: onKickResults,
    });
    root.replaceChildren(resultsView.element);

    // Host row has no kick button; guest row has 44px kick button
    expect(
      root.querySelector('[data-leaderboard-player-id="host_MOD03"] [data-kick-player-id]'),
    ).toBeNull();
    const resKickBtn = root.querySelector<HTMLButtonElement>(
      '[data-leaderboard-player-id="p_guest"] [data-kick-player-id="p_guest"]',
    )!;
    expect(resKickBtn).not.toBeNull();
    expect(resKickBtn.className).toContain("min-h-[44px]");
    // First tap arms inline confirmation without kicking; second tap on "אשר הסרה" kicks
    resKickBtn.click();
    expect(onKickResults).not.toHaveBeenCalled();
    const resConfirmBtn = root.querySelector<HTMLButtonElement>(
      '[data-leaderboard-player-id="p_guest"] [data-confirm-kick-player-id="p_guest"]',
    )!;
    expect(resConfirmBtn).not.toBeNull();
    expect(resConfirmBtn.className).toContain("min-h-[44px]");
    resConfirmBtn.click();
    expect(onKickResults).toHaveBeenCalledWith("p_guest");

    // Patching removes kicked player from leaderboard in-place
    delete room.players["p_guest"];
    resultsView.patch(room);
    expect(root.querySelector('[data-leaderboard-player-id="p_guest"]')).toBeNull();
    resultsView.dispose();

    // Podium screen with 2 players (<= 3): host still sees standings card with kick button for guest, never host
    const onKickPodium = vi.fn();
    room.phase = "podium";
    room.players["p_guest"] = makePlayer({
      id: "p_guest",
      nickname: "עומר",
      score: 70,
    });
    const podiumView = createPodiumScreen(
      room,
      "host",
      "host_MOD03",
      "https://namesis.app/?room=MOD03",
      {
        onPlayAgain: vi.fn(),
        onReturnHome: vi.fn(),
        onNotify: vi.fn(),
        onPlayCue: vi.fn(),
        onKickPlayer: onKickPodium,
      },
    );
    root.replaceChildren(podiumView.element);

    expect(
      root.querySelector('[data-podium-standing-player-id="host_MOD03"] [data-kick-player-id]'),
    ).toBeNull();
    const podKickBtn = root.querySelector<HTMLButtonElement>(
      '[data-podium-standing-player-id="p_guest"] [data-kick-player-id="p_guest"]',
    )!;
    expect(podKickBtn).not.toBeNull();
    expect(podKickBtn.className).toContain("min-h-[44px]");
    // First tap arms inline confirmation without kicking; second tap on "אשר הסרה" kicks
    podKickBtn.click();
    expect(onKickPodium).not.toHaveBeenCalled();
    const podConfirmBtn = root.querySelector<HTMLButtonElement>(
      '[data-podium-standing-player-id="p_guest"] [data-confirm-kick-player-id="p_guest"]',
    )!;
    expect(podConfirmBtn).not.toBeNull();
    expect(podConfirmBtn.className).toContain("min-h-[44px]");
    podConfirmBtn.click();
    expect(onKickPodium).toHaveBeenCalledWith("p_guest");

    delete room.players["p_guest"];
    podiumView.patch(room);
    expect(root.querySelector('[data-podium-standing-player-id="p_guest"]')).toBeNull();
  });

  it("preserves keyboard focus on kick buttons during live results and podium patches with fallback and non-stealing", () => {
    // 1. Results screen: focus retention -> last-row fallback -> non-stealing
    const resRoom = createRoomState("FOC01", { hostPlays: true, roundsCount: 3 });
    resRoom.phase = "results";
    resRoom.round = 1;
    resRoom.players["host_FOC01"] = makePlayer({
      id: "host_FOC01",
      nickname: "תמר",
      isHost: true,
      score: 120,
    });
    resRoom.players["p_g1"] = makePlayer({ id: "p_g1", nickname: "עומר", score: 90 });
    resRoom.players["p_g2"] = makePlayer({ id: "p_g2", nickname: "נועה", score: 70 });
    resRoom.roundResults[1] = [];

    const resultsView = createResultsScreen(resRoom, "host", "host_FOC01", new Map(), {
      onNextRound: vi.fn(),
      onPlayCue: vi.fn(),
      onKickPlayer: vi.fn(),
    });
    root.replaceChildren(resultsView.element);

    const resKick1 = root.querySelector<HTMLButtonElement>('button[data-kick-player-id="p_g1"]')!;
    resKick1.focus();
    expect(document.activeElement).toBe(resKick1);

    // Removing focused first guest moves focus to surviving guest kick button at same index
    delete resRoom.players["p_g1"];
    resultsView.patch(resRoom);
    const resKick2 = root.querySelector<HTMLButtonElement>('button[data-kick-player-id="p_g2"]')!;
    expect(document.activeElement).toBe(resKick2);

    // Removing the last remaining kickable guest disables #btn-next-round on non-final round,
    // so focus falls back to #leaderboard-card instead of the disabled CTA
    delete resRoom.players["p_g2"];
    resultsView.patch(resRoom);
    const nextRoundBtn = root.querySelector<HTMLButtonElement>("#btn-next-round")!;
    const leaderboardCard = root.querySelector<HTMLElement>("#leaderboard-card")!;
    expect(nextRoundBtn.disabled).toBe(true);
    expect(document.activeElement).toBe(leaderboardCard);

    // Non-stealing: focus outside leaderboardList stays untouched on live patch while CTA stays enabled
    resRoom.players["p_g3"] = makePlayer({ id: "p_g3", nickname: "דניאל", score: 60 });
    resRoom.players["p_g4"] = makePlayer({ id: "p_g4", nickname: "איתמר", score: 50 });
    resultsView.patch(resRoom);
    expect(nextRoundBtn.disabled).toBe(false);
    nextRoundBtn.focus();
    expect(document.activeElement).toBe(nextRoundBtn);
    delete resRoom.players["p_g3"];
    resultsView.patch(resRoom);
    expect(document.activeElement).toBe(nextRoundBtn);
    resultsView.dispose();

    // 2. Podium screen: focus retention -> hidden-section fallback -> non-stealing
    const podRoom = createRoomState("FOC02", { hostPlays: true, roundsCount: 3 });
    podRoom.phase = "podium";
    podRoom.players["host_FOC02"] = makePlayer({
      id: "host_FOC02",
      nickname: "תמר",
      isHost: true,
      score: 120,
    });
    podRoom.players["p_g1"] = makePlayer({ id: "p_g1", nickname: "עומר", score: 90 });
    podRoom.players["p_g2"] = makePlayer({ id: "p_g2", nickname: "נועה", score: 70 });

    const podiumView = createPodiumScreen(
      podRoom,
      "host",
      "host_FOC02",
      "https://namesis.app/?room=FOC02",
      {
        onPlayAgain: vi.fn(),
        onReturnHome: vi.fn(),
        onNotify: vi.fn(),
        onPlayCue: vi.fn(),
        onKickPlayer: vi.fn(),
      },
    );
    root.replaceChildren(podiumView.element);

    const standingsCard = root.querySelector<HTMLElement>("#podium-standings-card")!;
    expect(standingsCard.hidden).toBe(false);

    const podKick1 = root.querySelector<HTMLButtonElement>('button[data-kick-player-id="p_g1"]')!;
    podKick1.focus();
    expect(document.activeElement).toBe(podKick1);

    // Removing focused guest moves focus to surviving guest kick button
    delete podRoom.players["p_g1"];
    podiumView.patch(podRoom);
    const podKick2 = root.querySelector<HTMLButtonElement>('button[data-kick-player-id="p_g2"]')!;
    expect(document.activeElement).toBe(podKick2);

    // Removing the last guest hides #podium-standings-card and moves focus to #btn-play-again
    delete podRoom.players["p_g2"];
    podiumView.patch(podRoom);
    expect(standingsCard.hidden).toBe(true);
    const playAgainBtn = root.querySelector<HTMLButtonElement>("#btn-play-again")!;
    expect(document.activeElement).toBe(playAgainBtn);

    // Non-stealing: focus outside standings card stays untouched during live patch
    podRoom.players["p_g3"] = makePlayer({ id: "p_g3", nickname: "דניאל", score: 60 });
    podiumView.patch(podRoom);
    const shareBtn = root.querySelector<HTMLButtonElement>("#btn-share-summary")!;
    shareBtn.focus();
    expect(document.activeElement).toBe(shareBtn);
    delete podRoom.players["p_g3"];
    podiumView.patch(podRoom);
    expect(document.activeElement).toBe(shareBtn);
    podiumView.dispose?.();
  });

  it("navigates createAvatarPicker emoji and color grids by active column count across compact, mobile, and desktop viewports", () => {
    const origMatchMedia = window.matchMedia;
    const mockViewport = (isDesktop: boolean) => {
      Object.defineProperty(window, "matchMedia", {
        configurable: true,
        writable: true,
        value: vi.fn((query: string) => ({
          matches: query === "(min-width: 640px)" ? isDesktop : false,
          media: query,
          onchange: null,
          addListener: vi.fn(),
          removeListener: vi.fn(),
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
          dispatchEvent: vi.fn(),
        })),
      });
    };

    const dispatchKey = (target: HTMLElement, key: string) => {
      target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
    };

    try {
      // 1. Compact mode always uses 4 columns even on desktop viewports (>= 640px)
      mockViewport(true);
      const compactChanges: Array<{ emoji: string; color: string }> = [];
      const compactPicker = createAvatarPicker({
        value: { emoji: AVATAR_EMOJIS[0]!, color: AVATAR_COLORS[0]! },
        compact: true,
        onChange: (next) => compactChanges.push(next),
      });
      root.replaceChildren(compactPicker.element);

      const compactEmoji0 = root.querySelector<HTMLButtonElement>(
        `[data-avatar-emoji-option="${AVATAR_EMOJIS[0]}"]`,
      )!;
      compactEmoji0.focus();
      dispatchKey(compactEmoji0, "ArrowDown");
      expect(document.activeElement).toBe(
        root.querySelector(`[data-avatar-emoji-option="${AVATAR_EMOJIS[4]}"]`),
      );
      dispatchKey(document.activeElement as HTMLElement, "ArrowUp");
      expect(document.activeElement).toBe(compactEmoji0);

      const compactColor0 = root.querySelector<HTMLButtonElement>(
        `[data-avatar-color-option="${AVATAR_COLORS[0]}"]`,
      )!;
      compactColor0.focus();
      dispatchKey(compactColor0, "ArrowDown");
      expect(document.activeElement).toBe(
        root.querySelector(`[data-avatar-color-option="${AVATAR_COLORS[4]}"]`),
      );
      dispatchKey(document.activeElement as HTMLElement, "ArrowUp");
      expect(document.activeElement).toBe(compactColor0);

      // 2. Non-compact mobile viewport (< 640px): 4-column steps for both emojis and colors
      mockViewport(false);
      const responsivePicker = createAvatarPicker({
        value: { emoji: AVATAR_EMOJIS[0]!, color: AVATAR_COLORS[0]! },
        onChange: vi.fn(),
      });
      root.replaceChildren(responsivePicker.element);

      const emoji0 = root.querySelector<HTMLButtonElement>(
        `[data-avatar-emoji-option="${AVATAR_EMOJIS[0]}"]`,
      )!;
      emoji0.focus();
      dispatchKey(emoji0, "ArrowDown");
      expect(document.activeElement).toBe(
        root.querySelector(`[data-avatar-emoji-option="${AVATAR_EMOJIS[4]}"]`),
      );
      dispatchKey(emoji0, "ArrowUp");
      expect(document.activeElement).toBe(
        root.querySelector(`[data-avatar-emoji-option="${AVATAR_EMOJIS[12]}"]`),
      );

      const color0 = root.querySelector<HTMLButtonElement>(
        `[data-avatar-color-option="${AVATAR_COLORS[0]}"]`,
      )!;
      color0.focus();
      dispatchKey(color0, "ArrowDown");
      expect(document.activeElement).toBe(
        root.querySelector(`[data-avatar-color-option="${AVATAR_COLORS[4]}"]`),
      );
      dispatchKey(document.activeElement as HTMLElement, "ArrowDown");
      expect(document.activeElement).toBe(color0);

      // 3. Non-compact desktop viewport (>= 640px): 8-column emoji steps, 1-step single-row colors
      mockViewport(true);
      emoji0.focus();
      dispatchKey(emoji0, "ArrowDown");
      expect(document.activeElement).toBe(
        root.querySelector(`[data-avatar-emoji-option="${AVATAR_EMOJIS[8]}"]`),
      );
      dispatchKey(document.activeElement as HTMLElement, "ArrowDown");
      expect(document.activeElement).toBe(emoji0);
      dispatchKey(emoji0, "ArrowUp");
      expect(document.activeElement).toBe(
        root.querySelector(`[data-avatar-emoji-option="${AVATAR_EMOJIS[8]}"]`),
      );

      color0.focus();
      dispatchKey(color0, "ArrowDown");
      expect(document.activeElement).toBe(
        root.querySelector(`[data-avatar-color-option="${AVATAR_COLORS[1]}"]`),
      );
      dispatchKey(color0, "ArrowUp");
      expect(document.activeElement).toBe(
        root.querySelector(`[data-avatar-color-option="${AVATAR_COLORS[7]}"]`),
      );

      // 4. Computed gridTemplateColumns takes precedence over matchMedia
      mockViewport(false);
      const emojiGrid = root.querySelector<HTMLElement>('[data-avatar-emoji-grid="true"]')!;
      emojiGrid.style.gridTemplateColumns = "44px 44px 44px 44px 44px 44px 44px 44px";
      emoji0.focus();
      dispatchKey(emoji0, "ArrowDown");
      expect(document.activeElement).toBe(
        root.querySelector(`[data-avatar-emoji-option="${AVATAR_EMOJIS[8]}"]`),
      );
      emojiGrid.style.gridTemplateColumns = "";

      // 5. Missing matchMedia falls back safely to 4 columns without throwing
      Object.defineProperty(window, "matchMedia", {
        configurable: true,
        writable: true,
        value: undefined,
      });
      emoji0.focus();
      dispatchKey(emoji0, "ArrowDown");
      expect(document.activeElement).toBe(
        root.querySelector(`[data-avatar-emoji-option="${AVATAR_EMOJIS[4]}"]`),
      );
      expect(compactChanges.length).toBeGreaterThan(0);
    } finally {
      Object.defineProperty(window, "matchMedia", {
        configurable: true,
        writable: true,
        value: origMatchMedia,
      });
    }
  });

  it("blocks a kicked player from immediately rejoining with a fresh player ID until TTL expires or host unlocks", () => {
    const hostTransportMock = vi.mocked(createHostTransport);
    hostTransportMock.mockClear();

    const dispose = mountNamesisApp(root);
    root.querySelector<HTMLButtonElement>("#btn-create-room")!.click();

    const hostCallbacks = hostTransportMock.mock.calls[0]![0];

    expect(hostCallbacks.onClientJoin("p_troll_1", "יוסי", false).accepted).toBe(true);

    // Host kicks "יוסי" from the lobby via two-tap confirmation
    const kickBtn = root.querySelector<HTMLButtonElement>(
      '#player-list button[aria-label*="יוסי"]',
    )!;
    kickBtn.click();
    const confirmKickBtn = root.querySelector<HTMLButtonElement>(
      '#player-list button[data-confirm-kick-player-id="p_troll_1"]',
    )!;
    expect(confirmKickBtn).not.toBeNull();
    confirmKickBtn.click();
    expect(root.querySelector("#toast-banner")?.textContent).toContain("נחסם/ה מהצטרפות חוזרת");

    // Kicked client clears session and tries to rejoin immediately with a brand-new player ID
    const blockedRejoin = hostCallbacks.onClientJoin("p_troll_fresh_id", "יוסי", false);
    expect(blockedRejoin.accepted).toBe(false);
    expect(blockedRejoin.reason).toContain("הוסרת מהחדר");

    // After short-lived blocklist TTL (5 minutes) expires, the entry automatically clears
    vi.advanceTimersByTime(5 * 60 * 1000 + 1000);
    const allowedAfterExpiry = hostCallbacks.onClientJoin("p_troll_after_ttl", "יוסי", false);
    expect(allowedAfterExpiry.accepted).toBe(true);

    dispose();
  });

  it("prunes disconnected non-host human players in restartSameRoom and finalizes input round when kicking last unsubmitted player", async () => {
    const hostTransportMock = vi.mocked(createHostTransport);
    hostTransportMock.mockClear();

    const dispose = mountNamesisApp(root);
    root.querySelector<HTMLButtonElement>("#btn-create-room")!.click();

    const hostCallbacks = hostTransportMock.mock.calls[0]![0];
    const hostInstance = hostTransportMock.mock.results[0]!.value;

    // Enable host-plays and join 2 guests
    root.querySelector<HTMLButtonElement>("#btn-toggle-host-plays")!.click();
    expect(hostCallbacks.onClientJoin("p_active", "נועה", false).accepted).toBe(true);
    expect(hostCallbacks.onClientJoin("p_afk", "דנה", false).accepted).toBe(true);

    // Start 3-round game (3 rounds -> set rounds to 3, start game)
    root.querySelector<HTMLInputElement>('input[name="lobby-rounds"][value="3"]')!.click();
    root.querySelector<HTMLButtonElement>("#btn-start-game")!.click();

    // Advance past 3s countdown into input phase
    vi.advanceTimersByTime(3200);

    // Host submits guess
    const guessInput = root.querySelector<HTMLInputElement>("#inp-guess")!;
    guessInput.value = "עתליה";
    guessInput.dispatchEvent(new Event("input", { bubbles: true }));
    guessInput
      .closest("form")!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));

    // p_active submits guess; p_afk stays connected and idle
    hostCallbacks.onClientSubmit("p_active", 1, "אחיתופל");

    // Host kicks connected idle p_afk via 2-tap confirm -> all remaining active players submitted -> finalizes round!
    root.querySelector<HTMLButtonElement>('[data-kick-player-id="p_afk"]')!.click();
    root.querySelector<HTMLButtonElement>('[data-confirm-kick-player-id="p_afk"]')!.click();

    // Flush async finalizeRound
    await vi.runAllTimersAsync();

    // Room should now be on results screen
    expect(root.querySelector("#leaderboard-card")).not.toBeNull();

    // Advance through remaining rounds to reach podium (skip reveal if needed)
    root.querySelector<HTMLButtonElement>("#btn-skip-reveal")?.click();
    root.querySelector<HTMLButtonElement>("#btn-next-round")!.click();
    vi.advanceTimersByTime(3200);
    // Round 2: host and p_active submit
    const r2Input = root.querySelector<HTMLInputElement>("#inp-guess")!;
    r2Input.value = "דוד";
    r2Input.dispatchEvent(new Event("input", { bubbles: true }));
    r2Input
      .closest("form")!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    hostCallbacks.onClientSubmit("p_active", 2, "תמר");
    await vi.runAllTimersAsync();

    root.querySelector<HTMLButtonElement>("#btn-skip-reveal")?.click();
    root.querySelector<HTMLButtonElement>("#btn-next-round")!.click();
    vi.advanceTimersByTime(3200);
    // Round 3: host and p_active submit
    const r3Input = root.querySelector<HTMLInputElement>("#inp-guess")!;
    r3Input.value = "יעל";
    r3Input.dispatchEvent(new Event("input", { bubbles: true }));
    r3Input
      .closest("form")!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    hostCallbacks.onClientSubmit("p_active", 3, "נועה");
    await vi.runAllTimersAsync();

    root.querySelector<HTMLButtonElement>("#btn-skip-reveal")?.click();
    root.querySelector<HTMLButtonElement>("#btn-next-round")!.click();

    // On podium: p_active disconnects before rematch, then host clicks Play Again (restartSameRoom)
    hostCallbacks.onPeerDisconnected("p_active");
    root.querySelector<HTMLButtonElement>("#btn-play-again")!.click();

    // Disconnected p_active must be pruned from room.players, while host remains
    const latestRoom = hostInstance.broadcast.mock.calls.at(-1)?.[0] as RoomState;
    expect(latestRoom.phase).toBe("lobby");
    expect(latestRoom.players["p_active"]).toBeUndefined();
    expect(Object.values(latestRoom.players).some((p) => p.isHost)).toBe(true);

    dispose();
  });
});

describe("Solo Play Host Session Persistence Isolation", () => {
  let root: HTMLElement;

  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    window.history.replaceState({}, "", "/");
    root = document.createElement("div");
    document.body.appendChild(root);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    root.remove();
    localStorage.clear();
    sessionStorage.clear();
    window.history.replaceState({}, "", "/");
  });

  it("never writes HOST_SESSION_STORAGE_KEY across solo lobby, round, podium, restart, or reload while preserving solo nickname", async () => {
    vi.useFakeTimers();
    const setItemSpy = vi.spyOn(Storage.prototype, "setItem");
    const hostStorageWrites = (): number =>
      setItemSpy.mock.calls.filter(([key]) => key === HOST_SESSION_STORAGE_KEY).length;

    const dispose = mountNamesisApp(root);
    root.querySelector<HTMLButtonElement>("#btn-solo-quick-play")!.click();

    // Edit solo nickname -> persists solo nickname only, never host session
    const soloNickInput = root.querySelector<HTMLInputElement>("#inp-host-nick")!;
    soloNickInput.value = "איתן";
    soloNickInput.dispatchEvent(new Event("input", { bubbles: true }));
    await vi.advanceTimersByTimeAsync(350);
    expect(loadPlayerProfile().nickname).toBe("איתן");

    // Change settings, add a bot, kick a bot
    root.querySelector<HTMLButtonElement>("#btn-mode-spicy")!.click();
    root.querySelector<HTMLInputElement>('input[name="lobby-rounds"][value="3"]')!.click();
    root.querySelector<HTMLInputElement>('input[name="lobby-timer"][value="20"]')!.click();
    root.querySelector<HTMLButtonElement>("#btn-add-bot")!.click();
    const kickBotBtn = root.querySelector<HTMLButtonElement>(
      '#player-list button[aria-label*="הסר"]',
    );
    expect(kickBotBtn).not.toBeNull();
    kickBotBtn!.click();

    // Start round -> play 3 rounds through results -> podium -> restart
    root.querySelector<HTMLButtonElement>("#btn-start-game")!.click();
    const guesses = ["עתליה", "אחיתופל", "אביגיל"];
    for (let i = 0; i < 3; i += 1) {
      await vi.advanceTimersByTimeAsync(4_000);
      const guessInput = root.querySelector<HTMLInputElement>("#inp-guess");
      expect(guessInput).not.toBeNull();
      guessInput!.value = guesses[i]!;
      guessInput!.dispatchEvent(new Event("input", { bubbles: true }));
      root
        .querySelector<HTMLFormElement>("form")!
        .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      await vi.advanceTimersByTimeAsync(21_000);
      root.querySelector<HTMLButtonElement>("#btn-skip-reveal")?.click();
      const nextBtn = root.querySelector<HTMLButtonElement>("#btn-next-round");
      expect(nextBtn).not.toBeNull();
      nextBtn!.click();
    }

    const playAgainBtn = root.querySelector<HTMLButtonElement>("#btn-play-again");
    expect(playAgainBtn).not.toBeNull();
    playAgainBtn!.click();
    await vi.advanceTimersByTimeAsync(500);

    expect(hostStorageWrites()).toBe(0);
    expect(loadHostSession()).toBeNull();
    expect(loadPlayerProfile().nickname).toBe("איתן");

    // Simulate page reload -> Home must not show #resume-host-session-banner
    dispose();
    const disposeReloaded = mountNamesisApp(root);
    expect(root.querySelector("#resume-host-session-banner")).toBeNull();
    disposeReloaded();
  });

  it("preserves saved multiplayer host and guest sessions when exiting solo lobby, active round, and podium", async () => {
    vi.useFakeTimers();
    const now = Date.now();
    const savedPartyRoom = createRoomState("PRTY9", { roundsCount: 5, hostPlays: true });
    savedPartyRoom.phase = "lobby";
    savedPartyRoom.players["host_PRTY9"] = makePlayer({
      id: "host_PRTY9",
      nickname: "אביב",
      isHost: true,
    });
    savedPartyRoom.players["p_friend"] = makePlayer({
      id: "p_friend",
      nickname: "נועה",
    });

    saveHostSession({
      roomCode: "PRTY9",
      relayHostToken: "tok_party_9",
      hostNickname: "אביב",
      localPlayerId: "host_PRTY9",
      room: savedPartyRoom,
      savedAt: now,
    });
    savePlayerSession({
      playerId: "p_guest_1",
      roomCode: "GUST1",
      nickname: "דנה",
      savedAt: now,
    });

    const dispose = mountNamesisApp(root);
    expect(root.querySelector("#resume-host-session-banner")?.textContent).toContain("PRTY9");

    // 1. Enter solo lobby, mutate settings, and exit via back button
    root.querySelector<HTMLButtonElement>("#btn-solo-quick-play")!.click();
    root.querySelector<HTMLButtonElement>("#btn-mode-spicy")!.click();
    await vi.advanceTimersByTimeAsync(300);
    root.querySelector<HTMLButtonElement>("#btn-exit-room")!.click();

    expect(loadHostSession()?.roomCode).toBe("PRTY9");
    expect(loadPlayerSession()?.roomCode).toBe("GUST1");
    expect(root.querySelector("#resume-host-session-banner")?.textContent).toContain("PRTY9");

    // 2. Enter solo, start an active round, and exit via confirm modal
    root.querySelector<HTMLButtonElement>("#btn-solo-quick-play")!.click();
    root.querySelector<HTMLInputElement>('input[name="lobby-rounds"][value="3"]')!.click();
    root.querySelector<HTMLButtonElement>("#btn-start-game")!.click();
    await vi.advanceTimersByTimeAsync(3500);
    root.querySelector<HTMLButtonElement>("#btn-exit-room")!.click();
    root.querySelector<HTMLButtonElement>("#btn-confirm-exit")!.click();

    expect(loadHostSession()?.roomCode).toBe("PRTY9");
    expect(loadPlayerSession()?.roomCode).toBe("GUST1");
    expect(root.querySelector("#resume-host-session-banner")?.textContent).toContain("PRTY9");

    // 3. Enter solo, finish a 3-round match to podium, and exit via #btn-podium-home
    root.querySelector<HTMLButtonElement>("#btn-solo-quick-play")!.click();
    root.querySelector<HTMLInputElement>('input[name="lobby-rounds"][value="3"]')!.click();
    root.querySelector<HTMLInputElement>('input[name="lobby-timer"][value="20"]')!.click();
    root.querySelector<HTMLButtonElement>("#btn-start-game")!.click();
    for (let r = 0; r < 3; r += 1) {
      await vi.advanceTimersByTimeAsync(4_000);
      await vi.advanceTimersByTimeAsync(21_000);
      root.querySelector<HTMLButtonElement>("#btn-skip-reveal")?.click();
      root.querySelector<HTMLButtonElement>("#btn-next-round")!.click();
    }
    const podiumHomeBtn = root.querySelector<HTMLButtonElement>("#btn-podium-home");
    expect(podiumHomeBtn).not.toBeNull();
    podiumHomeBtn!.click();

    expect(loadHostSession()?.roomCode).toBe("PRTY9");
    expect(loadPlayerSession()?.roomCode).toBe("GUST1");
    expect(root.querySelector("#resume-host-session-banner")?.textContent).toContain("PRTY9");

    // 4. Resuming the saved multiplayer host session still starts hostTransport and clears on party exit
    const startSpy = vi.fn();
    vi.mocked(createHostTransport).mockImplementationOnce((cbs) => ({
      get status() {
        return "ready" as const;
      },
      get roomCode() {
        return "PRTY9";
      },
      get relayHostToken() {
        return "tok_party_9";
      },
      get relayPlayerSenders() {
        return {};
      },
      get playerReconnectTokens() {
        return {};
      },
      start(code: string, persistedToken?: string) {
        startSpy(code, persistedToken);
        cbs.onPeerStatusChange("ready", code);
      },
      reconnect: vi.fn(),
      broadcast: vi.fn(),
      kickPeer: vi.fn(),
      dispose: vi.fn(),
    }));

    root.querySelector<HTMLButtonElement>("#btn-resume-host-session")!.click();
    expect(startSpy).toHaveBeenCalledWith("PRTY9", "tok_party_9");
    expect(root.querySelector<HTMLButtonElement>("#btn-room-invite")?.hidden).toBe(true);
    expect(root.querySelector<HTMLElement>("#lobby-room-code")?.textContent?.trim()).toBe("PRTY9");

    // Exiting the real multiplayer host room clears HOST_SESSION_STORAGE_KEY while keeping guest session intact
    root.querySelector<HTMLButtonElement>("#btn-exit-room")!.click();
    root.querySelector<HTMLButtonElement>("#btn-confirm-exit")!.click();
    expect(loadHostSession()).toBeNull();
    expect(loadPlayerSession()?.roomCode).toBe("GUST1");

    dispose();
  });

  it("persists a newly created party room when upgrading from a solo lobby via #btn-switch-to-party", () => {
    const startSpy = vi.fn();
    const broadcastSpy = vi.fn();
    vi.mocked(createHostTransport).mockImplementationOnce((cbs) => {
      let currentCode = "";
      return {
        get status() {
          return "ready" as const;
        },
        get roomCode() {
          return currentCode;
        },
        get relayHostToken() {
          return "tok_upgraded_party";
        },
        get relayPlayerSenders() {
          return {};
        },
        get playerReconnectTokens() {
          return {};
        },
        start(code: string) {
          currentCode = code;
          startSpy(code);
          cbs.onPeerStatusChange("ready", code);
        },
        reconnect: vi.fn(),
        broadcast: broadcastSpy,
        kickPeer: vi.fn(),
        dispose: vi.fn(),
      };
    });

    const dispose = mountNamesisApp(root);
    root.querySelector<HTMLButtonElement>("#btn-solo-quick-play")!.click();
    expect(loadHostSession()).toBeNull();

    const switchBtn = root.querySelector<HTMLButtonElement>("#btn-switch-to-party");
    expect(switchBtn).not.toBeNull();
    switchBtn!.click();

    expect(startSpy).toHaveBeenCalledTimes(1);
    expect(broadcastSpy).toHaveBeenCalled();
    const savedParty = loadHostSession();
    expect(savedParty).not.toBeNull();
    expect(savedParty?.isSolo).toBe(false);
    expect(savedParty?.relayHostToken).toBe("tok_upgraded_party");

    dispose();
  });
});

describe("Accessibility: Dynamic Focus Restoration & No Early-Finish Timeout", () => {
  let root: HTMLElement;

  beforeEach(() => {
    window.history.replaceState({}, "", "/");
    localStorage.clear();
    sessionStorage.clear();
    root = document.createElement("div");
    document.body.appendChild(root);
  });

  afterEach(() => {
    vi.useRealTimers();
    root.remove();
    window.history.replaceState({}, "", "/");
    localStorage.clear();
    sessionStorage.clear();
  });

  it("shared focus helpers transfer focus only when contained and preserve list button index across replaceChildren", () => {
    const outsideBtn = document.createElement("button");
    outsideBtn.textContent = "Outside";
    const container = document.createElement("div");
    const insideBtn = document.createElement("button");
    insideBtn.textContent = "Inside";
    const disabledFallback = document.createElement("button");
    disabledFallback.disabled = true;
    const validFallback = document.createElement("button");
    validFallback.textContent = "Fallback";

    container.appendChild(insideBtn);
    root.append(outsideBtn, container, disabledFallback, validFallback);

    // Does NOT steal focus when focused outside container
    outsideBtn.focus();
    expect(transferFocusIfContained(container, disabledFallback, validFallback)).toBeNull();
    expect(document.activeElement).toBe(outsideBtn);

    // Transfers focus to first focusable fallback when focused inside container
    insideBtn.focus();
    expect(transferFocusIfContained(container, disabledFallback, validFallback)).toBe(
      validFallback,
    );
    expect(document.activeElement).toBe(validFallback);

    // replaceChildrenPreservingFocus preserves index and skips focus move when outside
    const list = document.createElement("ul");
    const makeListNodes = (ids: string[]) =>
      ids.map((id) => {
        const li = document.createElement("li");
        const btn = document.createElement("button");
        btn.type = "button";
        btn.dataset.itemBtn = "true";
        btn.dataset.id = id;
        li.appendChild(btn);
        return li;
      });
    list.replaceChildren(...makeListNodes(["a", "b", "c"]));
    root.appendChild(list);

    // Focused outside -> remote rebuild must not steal focus
    outsideBtn.focus();
    replaceChildrenPreservingFocus(list, makeListNodes(["a", "c"]), {
      itemSelector: 'button[data-item-btn="true"]',
      fallbacks: [validFallback],
    });
    expect(document.activeElement).toBe(outsideBtn);

    // Focused on index 1 ("c") -> remove "c", focus moves to previous surviving item ("a")
    list.querySelectorAll<HTMLButtonElement>('button[data-item-btn="true"]')[1]!.focus();
    replaceChildrenPreservingFocus(list, makeListNodes(["a"]), {
      itemSelector: 'button[data-item-btn="true"]',
      fallbacks: [validFallback],
    });
    expect((document.activeElement as HTMLElement)?.dataset.id).toBe("a");

    // Remove last item -> focus moves to fallback
    replaceChildrenPreservingFocus(list, makeListNodes([]), {
      itemSelector: 'button[data-item-btn="true"]',
      fallbacks: [disabledFallback, validFallback],
    });
    expect(document.activeElement).toBe(validFallback);
  });

  it("early-finish confirmation moves focus on open/cancel/Escape, never auto-dismisses, and restores focus on remote completion only when focused inside", () => {
    vi.useFakeTimers();
    const room = createRoomState("FOCE1", { hostPlays: true, roundDurationSec: 30 });
    room.phase = "input";
    room.roundRemainingMs = 24000;
    room.players["host"] = makePlayer({ id: "host", nickname: "מארח", isHost: true });
    room.players["h1"] = makePlayer({ id: "h1", nickname: "נועה" });
    room.players["h2"] = makePlayer({ id: "h2", nickname: "דניאל" });
    room.submittedPlayerIds = ["host"];

    const inputView = createInputScreen(room, "host", "host", {
      onSubmitGuess: vi.fn(),
      onFinishRoundEarly: vi.fn(),
      onKickPlayer: vi.fn(),
    });
    root.appendChild(inputView.element);
    inputView.updateTimer(24000, 30000);

    const earlyBtn = root.querySelector<HTMLButtonElement>("#btn-finish-round-early")!;
    const confirmBar = root.querySelector<HTMLElement>("#early-finish-confirm-bar")!;
    const cancelBtn = root.querySelector<HTMLButtonElement>("#btn-cancel-finish-round-early")!;
    const pauseBtn = root.querySelector<HTMLButtonElement>("#btn-toggle-pause")!;

    // Activating #btn-finish-round-early moves focus into #early-finish-confirm-bar (#btn-cancel-finish-round-early)
    earlyBtn.focus();
    earlyBtn.click();
    expect(confirmBar.hidden).toBe(false);
    expect(document.activeElement).toBe(cancelBtn);

    // Waiting > 5 seconds does NOT auto-dismiss
    vi.advanceTimersByTime(15000);
    expect(confirmBar.hidden).toBe(false);
    expect(document.activeElement).toBe(cancelBtn);

    // Activating Cancel returns focus to #btn-finish-round-early
    cancelBtn.click();
    expect(confirmBar.hidden).toBe(true);
    expect(document.activeElement).toBe(earlyBtn);

    // Re-open and press Escape -> returns focus to #btn-finish-round-early
    earlyBtn.click();
    expect(document.activeElement).toBe(cancelBtn);
    cancelBtn.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(confirmBar.hidden).toBe(true);
    expect(document.activeElement).toBe(earlyBtn);

    // Re-open, move focus OUTSIDE confirm bar, then remote players finish -> must NOT steal focus
    earlyBtn.click();
    pauseBtn.focus();
    room.submittedPlayerIds = ["host", "h1", "h2"];
    inputView.patchRoom(room);
    expect(confirmBar.hidden).toBe(true);
    expect(document.activeElement).toBe(pauseBtn);

    // Re-open with pending humans, keep focus inside bar, then phase=finalizing -> moves focus to progress heading (not body)
    room.submittedPlayerIds = ["host"];
    inputView.patchRoom(room);
    earlyBtn.focus();
    earlyBtn.click();
    expect(document.activeElement).toBe(cancelBtn);
    room.phase = "finalizing";
    inputView.patchRoom(room);
    expect(confirmBar.hidden).toBe(true);
    expect(document.activeElement).not.toBe(document.body);
    expect((document.activeElement as HTMLElement)?.tagName).toBe("H2");

    inputView.dispose();
  });

  it("renderLockedSubmissionCard moves focus to #btn-edit-guess when enabled, to h2[tabindex=-1] when disabled, and never steals focus on remote sync", () => {
    // 1. Enabled edit button case
    const room = createRoomState("FOCS1", { hostPlays: true, roundDurationSec: 30 });
    room.phase = "input";
    room.roundRemainingMs = 25000;
    room.players["p1"] = makePlayer({ id: "p1", nickname: "יעל", isHost: true });
    room.players["p2"] = makePlayer({ id: "p2", nickname: "תומר" });

    const view1 = createInputScreen(room, "host", "p1", {
      onSubmitGuess: () => true,
      onFinishRoundEarly: vi.fn(),
      onKickPlayer: vi.fn(),
    });
    root.appendChild(view1.element);

    const guessInput = root.querySelector<HTMLInputElement>("#inp-guess")!;
    guessInput.focus();
    guessInput.value = "עתליה";
    guessInput.closest("form")!.dispatchEvent(new Event("submit", { cancelable: true }));

    const editBtn = root.querySelector<HTMLButtonElement>("#btn-edit-guess")!;
    expect(editBtn).not.toBeNull();
    expect(editBtn.disabled).toBe(false);
    expect(document.activeElement).toBe(editBtn);
    view1.dispose();

    // 2. Disabled edit button case (e.g. async delivery resolves after timer reaches 0)
    root.replaceChildren();
    let resolveSubmit!: (ok: boolean) => void;
    const room2 = createRoomState("FOCS2", { hostPlays: true, roundDurationSec: 30 });
    room2.phase = "input";
    room2.roundRemainingMs = 20000;
    room2.players["p1"] = makePlayer({ id: "p1", nickname: "יעל", isHost: true });
    room2.players["p2"] = makePlayer({ id: "p2", nickname: "תומר" });

    const view2 = createInputScreen(room2, "host", "p1", {
      onSubmitGuess: () =>
        new Promise<boolean>((resolve) => {
          resolveSubmit = resolve;
        }),
      onFinishRoundEarly: vi.fn(),
      onKickPlayer: vi.fn(),
    });
    root.appendChild(view2.element);

    const guessInput2 = root.querySelector<HTMLInputElement>("#inp-guess")!;
    guessInput2.focus();
    guessInput2.value = "עתליה";
    guessInput2.closest("form")!.dispatchEvent(new Event("submit", { cancelable: true }));

    // Simulate timer hitting 0 before async ack arrives
    view2.updateTimer(0, 30000);
    resolveSubmit(true);

    return Promise.resolve().then(() => {
      const editBtn2 = root.querySelector<HTMLButtonElement>("#btn-edit-guess")!;
      const lockedHeading = root.querySelector<HTMLHeadingElement>("#guess-card-slot h2")!;
      expect(editBtn2.disabled).toBe(true);
      expect(lockedHeading.getAttribute("tabindex")).toBe("-1");
      expect(document.activeElement).toBe(lockedHeading);
      view2.dispose();

      // 3. Remote SYNC_ROOM locking guessCardSlot when user is focused outside does NOT steal focus
      root.replaceChildren();
      const room3 = createRoomState("FOCS3", { hostPlays: true, roundDurationSec: 30 });
      room3.phase = "input";
      room3.roundRemainingMs = 20000;
      room3.players["p1"] = makePlayer({ id: "p1", nickname: "יעל", isHost: true });
      room3.players["p2"] = makePlayer({ id: "p2", nickname: "תומר" });

      const view3 = createInputScreen(room3, "host", "p1", {
        onSubmitGuess: vi.fn(),
        onFinishRoundEarly: vi.fn(),
        onKickPlayer: vi.fn(),
      });
      root.appendChild(view3.element);

      const pauseBtn = root.querySelector<HTMLButtonElement>("#btn-toggle-pause")!;
      pauseBtn.focus();
      room3.submittedPlayerIds = ["p1"];
      view3.patchRoom(room3);
      expect(root.querySelector("#btn-edit-guess")).not.toBeNull();
      expect(document.activeElement).toBe(pauseBtn);
      view3.dispose();
    });
  });

  it("dismissing home resume banners transfers focus to remaining banner or primary start button instead of document.body", () => {
    const homeView = createHomeScreen(
      {
        initialRoomCode: "",
        initialNickname: "",
        isDeepLinked: false,
        isJoining: false,
        errorMessage: "",
        resumeHostSession: {
          roomCode: "HOST1",
          phase: "lobby",
          round: 1,
          roundsCount: 5,
          playerCount: 3,
        },
        resumeSession: {
          roomCode: "PLAY1",
          nickname: "נועה",
        },
      },
      {
        onSoloQuickPlay: vi.fn(),
        onCreateHostRoom: vi.fn(),
        onJoinRoom: vi.fn(),
        onClearDeepLink: vi.fn(),
      },
    );
    root.appendChild(homeView.element);

    const dismissHostBtn = root.querySelector<HTMLButtonElement>("#btn-dismiss-resume-host")!;
    const resumeSessionBtn = root.querySelector<HTMLButtonElement>("#btn-resume-session")!;
    const dismissSessionBtn = root.querySelector<HTMLButtonElement>("#btn-dismiss-resume")!;
    const soloBtn = root.querySelector<HTMLButtonElement>("#btn-solo-quick-play")!;

    // Dismissing host banner while focused moves focus to the remaining player resume banner action
    dismissHostBtn.focus();
    dismissHostBtn.click();
    expect(root.querySelector("#resume-host-session-banner")).toBeNull();
    expect(document.activeElement).toBe(resumeSessionBtn);

    // Dismissing the remaining banner moves focus to the primary start button in the cards grid
    dismissSessionBtn.focus();
    dismissSessionBtn.click();
    expect(root.querySelector("#resume-session-banner")).toBeNull();
    expect(document.activeElement).toBe(soloBtn);

    // Dismissing when focus is outside the banner must NOT steal focus
    root.replaceChildren();
    const homeView2 = createHomeScreen(
      {
        initialRoomCode: "",
        initialNickname: "",
        isDeepLinked: false,
        isJoining: false,
        errorMessage: "",
        resumeSession: {
          roomCode: "PLAY2",
          nickname: "דני",
        },
      },
      {
        onSoloQuickPlay: vi.fn(),
        onCreateHostRoom: vi.fn(),
        onJoinRoom: vi.fn(),
        onClearDeepLink: vi.fn(),
      },
    );
    root.appendChild(homeView2.element);
    const nickInput = root.querySelector<HTMLInputElement>("#inp-nick")!;
    nickInput.focus();
    root.querySelector<HTMLButtonElement>("#btn-dismiss-resume")!.click();
    expect(document.activeElement).toBe(nickInput);
  });

  it("kicking bots/players in solo lobby, party lobby, and mid-round chips preserves focus by index or falls back without stealing focus on remote updates", () => {
    // 1. Solo lobby bot removal
    const soloRoom = createRoomState("SOLF1", { hostPlays: true, roundDurationSec: 30 });
    soloRoom.players["host"] = makePlayer({ id: "host", nickname: "אתה", isHost: true });
    soloRoom.players["b1"] = makePlayer({ id: "b1", nickname: "בוט 1", isBot: true });
    soloRoom.players["b2"] = makePlayer({ id: "b2", nickname: "בוט 2", isBot: true });
    soloRoom.players["b3"] = makePlayer({ id: "b3", nickname: "בוט 3", isBot: true });

    const soloView = createLobbyScreen(
      soloRoom,
      "host",
      "host",
      "offline",
      "https://namesis.app/",
      "אתה",
      {
        onUpdateSettings: vi.fn(),
        onToggleHostPlays: vi.fn(),
        onHostNicknameChange: vi.fn(),
        onAddBot: vi.fn(),
        onKickPlayer: (id) => {
          delete soloRoom.players[id];
          soloView.patch(soloRoom, "offline");
        },
        onStartGame: vi.fn(),
        onNotify: vi.fn(),
      },
      { soloMode: true },
    );
    root.appendChild(soloView.element);

    // Focus 2nd bot remove button (index 1) and remove -> focus moves to surviving index 1 (bot 3)
    const soloBtns1 = root.querySelectorAll<HTMLButtonElement>(
      '#player-list button[data-kick-btn="true"]',
    );
    expect(soloBtns1.length).toBe(3);
    soloBtns1[1]!.focus();
    soloBtns1[1]!.click();
    const soloBtns2 = root.querySelectorAll<HTMLButtonElement>(
      '#player-list button[data-kick-btn="true"]',
    );
    expect(soloBtns2.length).toBe(2);
    expect(document.activeElement).toBe(soloBtns2[1]);

    // Remove last bot (index 1) -> focus moves to previous surviving button (index 0)
    soloBtns2[1]!.click();
    const soloBtns3 = root.querySelectorAll<HTMLButtonElement>(
      '#player-list button[data-kick-btn="true"]',
    );
    expect(soloBtns3.length).toBe(1);
    expect(document.activeElement).toBe(soloBtns3[0]);

    // Remove final remaining bot -> focus moves to #btn-add-bot
    soloBtns3[0]!.click();
    expect(document.activeElement).toBe(root.querySelector("#btn-add-bot"));
    soloView.dispose();

    // 2. Party lobby player kick + remote update non-stealing
    root.replaceChildren();
    const partyRoom = createRoomState("PRTF1", { hostPlays: true, roundDurationSec: 30 });
    partyRoom.players["host"] = makePlayer({ id: "host", nickname: "מארח", isHost: true });
    partyRoom.players["p1"] = makePlayer({ id: "p1", nickname: "נועה" });
    partyRoom.players["p2"] = makePlayer({ id: "p2", nickname: "דניאל" });

    const partyView = createLobbyScreen(
      partyRoom,
      "host",
      "host",
      "ready",
      "https://namesis.app/",
      "מארח",
      {
        onUpdateSettings: vi.fn(),
        onToggleHostPlays: vi.fn(),
        onHostNicknameChange: vi.fn(),
        onAddBot: vi.fn(),
        onKickPlayer: (id) => {
          delete partyRoom.players[id];
          partyView.patch(partyRoom, "ready");
        },
        onStartGame: vi.fn(),
        onNotify: vi.fn(),
      },
    );
    root.appendChild(partyView.element);

    // Remote player joins while host is focused on #inp-host-nick -> must NOT steal focus
    const hostNick = root.querySelector<HTMLInputElement>("#inp-host-nick")!;
    hostNick.focus();
    partyRoom.players["p3"] = makePlayer({ id: "p3", nickname: "יעל" });
    partyView.patch(partyRoom, "ready");
    expect(document.activeElement).toBe(hostNick);

    // Kick all 3 guests in sequence via keyboard focus (two-tap confirm per connected human)
    const pBtns1 = root.querySelectorAll<HTMLButtonElement>(
      '#player-list button[data-kick-btn="true"]',
    );
    expect(pBtns1.length).toBe(3);
    pBtns1[0]!.focus();
    pBtns1[0]!.click();
    const confirmP1 = root.querySelector<HTMLButtonElement>(
      '#player-list button[data-confirm-kick-player-id="p1"]',
    )!;
    expect(document.activeElement).toBe(confirmP1);
    confirmP1.click();
    const pBtns2 = root.querySelectorAll<HTMLButtonElement>(
      '#player-list button[data-kick-btn="true"]',
    );
    expect(document.activeElement).toBe(pBtns2[0]);

    pBtns2[1]!.focus();
    pBtns2[1]!.click();
    const confirmP3 = root.querySelector<HTMLButtonElement>(
      '#player-list button[data-confirm-kick-player-id="p3"]',
    )!;
    expect(document.activeElement).toBe(confirmP3);
    confirmP3.click();
    const pBtns3 = root.querySelectorAll<HTMLButtonElement>(
      '#player-list button[data-kick-btn="true"]',
    );
    expect(document.activeElement).toBe(pBtns3[0]);

    pBtns3[0]!.click();
    const confirmP2 = root.querySelector<HTMLButtonElement>(
      '#player-list button[data-confirm-kick-player-id="p2"]',
    )!;
    confirmP2.click();
    expect(document.activeElement).toBe(root.querySelector("#btn-add-bot"));
    partyView.dispose();

    // 3. Mid-round disconnected player kick + remote update non-stealing
    root.replaceChildren();
    const midRoom = createRoomState("MIDF1", { hostPlays: true, roundDurationSec: 30 });
    midRoom.phase = "input";
    midRoom.roundRemainingMs = 25000;
    midRoom.players["host"] = makePlayer({ id: "host", nickname: "מארח", isHost: true });
    midRoom.players["d1"] = makePlayer({ id: "d1", nickname: "מנותק 1", connected: false });
    midRoom.players["d2"] = makePlayer({ id: "d2", nickname: "מנותק 2", connected: false });

    const midView = createInputScreen(midRoom, "host", "host", {
      onSubmitGuess: vi.fn(),
      onFinishRoundEarly: vi.fn(),
      onKickPlayer: (id) => {
        delete midRoom.players[id];
        midView.patchRoom(midRoom);
      },
    });
    root.appendChild(midView.element);

    // Remote submission update while focused on #inp-guess -> must NOT steal focus
    const guessInput = root.querySelector<HTMLInputElement>("#inp-guess")!;
    guessInput.focus();
    midRoom.submittedPlayerIds = ["d1"];
    midView.patchRoom(midRoom);
    expect(document.activeElement).toBe(guessInput);

    // Kick first disconnected player -> focus moves to surviving kick button
    const chipKickBtns1 = root.querySelectorAll<HTMLButtonElement>(
      '#submission-status-chips button[data-kick-btn="true"]',
    );
    expect(chipKickBtns1.length).toBe(2);
    chipKickBtns1[0]!.focus();
    chipKickBtns1[0]!.click();
    const chipKickBtns2 = root.querySelectorAll<HTMLButtonElement>(
      '#submission-status-chips button[data-kick-btn="true"]',
    );
    expect(chipKickBtns2.length).toBe(1);
    expect(document.activeElement).toBe(chipKickBtns2[0]);

    // Kick last disconnected player -> focus moves to host control bar (#btn-toggle-pause)
    chipKickBtns2[0]!.click();
    expect(document.activeElement).toBe(root.querySelector("#btn-toggle-pause"));
    midView.dispose();
  });
});

describe("Inline Join Recovery Bar & Friendly Rejoin Fallback", () => {
  let root: HTMLElement;

  beforeEach(() => {
    document.body.innerHTML = "";
    root = document.createElement("div");
    document.body.appendChild(root);
    localStorage.clear();
    sessionStorage.clear();
    window.history.replaceState({}, "", "/");
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
    localStorage.clear();
    sessionStorage.clear();
    window.history.replaceState({}, "", "/");
    document.body.innerHTML = "";
  });

  it("shows inline recovery actions only for form errors, disables retry while joining, keeps room code on retry, and reveals/clears #inp-room on deep-link failure", () => {
    const onJoinRoom = vi.fn();
    const onCreateHostRoom = vi.fn();
    const onClearDeepLink = vi.fn();

    const homeView = createHomeScreen(
      {
        initialRoomCode: "K7P2M",
        initialNickname: "אליס",
        isDeepLinked: true,
        isJoining: false,
        errorMessage: "",
      },
      {
        onSoloQuickPlay: vi.fn(),
        onCreateHostRoom,
        onJoinRoom,
        onClearDeepLink,
      },
    );
    root.appendChild(homeView.element);

    const roomInput = root.querySelector<HTMLInputElement>("#inp-room")!;
    const nickInput = root.querySelector<HTMLInputElement>("#inp-nick")!;
    const roomWrapper = roomInput.parentElement!;
    const banner = root.querySelector<HTMLElement>("#home-error-banner")!;
    const clearRoomBtn = Array.from(root.querySelectorAll<HTMLButtonElement>("button")).find(
      (btn) => btn.textContent?.trim() === "החלף חדר",
    )!;

    // Initially deep-linked: room input is hidden and header clearRoomBtn is visible
    expect(roomWrapper.classList.contains("hidden")).toBe(true);
    expect(banner.hidden).toBe(true);
    expect(clearRoomBtn.hidden).toBe(false);

    // Validation errors ("room" / "nick") do NOT show recovery actions, keep clearRoomBtn visible, and preserve aria-describedby
    homeView.updateJoinStatus(false, "הכינוי חייב להיות באורך 2 עד 18 תווים", "nick");
    expect(banner.hidden).toBe(false);
    expect(banner.querySelector("#home-error-recovery-actions")).toBeNull();
    expect(clearRoomBtn.hidden).toBe(false);
    expect(nickInput.getAttribute("aria-describedby")).toBe("home-error-banner");
    expect(nickInput.getAttribute("aria-invalid")).toBe("true");
    expect(roomWrapper.classList.contains("hidden")).toBe(true);

    // Form/network error reveals #inp-room with K7P2M intact, hides duplicate header clearRoomBtn, and renders all 3 recovery buttons
    homeView.updateJoinStatus(false, "לא הצלחנו להתחבר לחדר K7P2M.", "form");
    expect(banner.hidden).toBe(false);
    expect(roomWrapper.classList.contains("hidden")).toBe(false);
    expect(clearRoomBtn.hidden).toBe(true);
    expect(roomInput.value).toBe("K7P2M");
    expect(nickInput.getAttribute("aria-describedby")).toBeNull();

    const retryBtn = banner.querySelector<HTMLButtonElement>("#btn-home-retry-join")!;
    const changeCodeBtn = banner.querySelector<HTMLButtonElement>("#btn-home-change-code")!;
    const createRoomBtn = banner.querySelector<HTMLButtonElement>("#btn-home-create-from-error")!;
    expect(retryBtn.textContent).toContain("נסה שוב");
    expect(changeCodeBtn.textContent).toContain("הזן קוד אחר");
    expect(createRoomBtn.textContent).toContain("פתח חדר חדש");
    expect(retryBtn.hidden).toBe(false);
    expect(retryBtn.disabled).toBe(false);

    // Clearing #inp-room hides #btn-home-retry-join while keeping the other recovery actions available; typing shows it again
    roomInput.value = "";
    roomInput.dispatchEvent(new Event("input", { bubbles: true }));
    expect(retryBtn.hidden).toBe(true);
    expect(changeCodeBtn.hidden).toBe(false);
    expect(createRoomBtn.hidden).toBe(false);

    roomInput.value = "K7P2M";
    roomInput.dispatchEvent(new Event("input", { bubbles: true }));
    expect(retryBtn.hidden).toBe(false);

    // Switching back to a validation error restores header clearRoomBtn and focuses revealed deep-link #inp-room on "room" error
    homeView.updateJoinStatus(false, "קוד חדר חייב להכיל 4 עד 6 אותיות או ספרות באנגלית", "room");
    expect(clearRoomBtn.hidden).toBe(false);
    expect(document.activeElement).toBe(roomInput);

    // Restoring form error hides clearRoomBtn again
    homeView.updateJoinStatus(false, "לא הצלחנו להתחבר לחדר K7P2M.", "form");
    expect(clearRoomBtn.hidden).toBe(true);

    // Clicking Retry Join preserves roomInput value and calls onJoinRoom
    retryBtn.click();
    expect(roomInput.value).toBe("K7P2M");
    expect(onJoinRoom).toHaveBeenCalledTimes(1);
    expect(onJoinRoom).toHaveBeenCalledWith("K7P2M", "אליס", expect.any(Object));

    // Retry Join button is disabled while isJoining is true
    homeView.updateJoinStatus(true, "לא הצלחנו להתחבר לחדר K7P2M.", "form");
    expect(retryBtn.disabled).toBe(true);
    homeView.updateJoinStatus(false, "לא הצלחנו להתחבר לחדר K7P2M.", "form");
    expect(retryBtn.disabled).toBe(false);

    // Clicking Create New Room invokes onCreateHostRoom
    createRoomBtn.click();
    expect(onCreateHostRoom).toHaveBeenCalledTimes(1);

    // Clicking Enter Another Code clears roomInput, exits deep-link mode, clears banner, and focuses #inp-room
    changeCodeBtn.click();
    expect(roomInput.value).toBe("");
    expect(roomWrapper.classList.contains("hidden")).toBe(false);
    expect(clearRoomBtn.hidden).toBe(true);
    expect(banner.hidden).toBe(true);
    expect(onClearDeepLink).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(roomInput);
    expect(root.querySelector("h2")?.textContent).toContain("הצטרפות לחדר קיים");
  });

  it("preserves the failed room code on rejected deep-link rejoin so clicking Retry submits a fresh join", () => {
    window.history.replaceState({}, "", "/?room=K7P2M");
    savePlayerSession({
      playerId: "p_stale_deep",
      roomCode: "K7P2M",
      nickname: "אליס",
      reconnectToken: "d".repeat(64),
      savedAt: Date.now(),
    });

    type ClientCbs = Parameters<typeof createClientTransport>[0];
    const attempts: Array<{
      cbs: ClientCbs;
      connect: ReturnType<typeof vi.fn>;
    }> = [];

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

      // 1st attempt: automatic REJOIN on deep-link mount using saved session for K7P2M
      expect(attempts).toHaveLength(1);
      expect(attempts[0]!.connect).toHaveBeenCalledWith(
        "K7P2M",
        "p_stale_deep",
        "אליס",
        true,
        "d".repeat(64),
      );

      // Host rejects rejoin (e.g., room locked) -> deep-link exits, URL clears, but #inp-room keeps K7P2M
      attempts[0]!.cbs.onJoinAck({
        type: "JOIN_ACK",
        playerId: "p_stale_deep",
        accepted: false,
        reason: "החדר נעול על ידי המארח ולא ניתן להצטרף כרגע",
      });

      expect(window.location.search).toBe("");
      expect(roomInput.value).toBe("K7P2M");
      expect(roomInput.parentElement!.classList.contains("hidden")).toBe(false);
      const banner = root.querySelector<HTMLElement>("#home-error-banner")!;
      expect(banner.hidden).toBe(false);
      expect(banner.textContent).toContain("החדר נעול על ידי המארח");

      const retryBtn = banner.querySelector<HTMLButtonElement>("#btn-home-retry-join")!;
      expect(retryBtn.hidden).toBe(false);

      // Clicking Retry submits a fresh join with K7P2M instead of failing room validation on an empty code
      retryBtn.click();
      expect(attempts).toHaveLength(2);
      const [retryCode, retryPlayerId, retryNick, retryIsRejoin, retryToken] =
        attempts[1]!.connect.mock.calls[0]!;
      expect(retryCode).toBe("K7P2M");
      expect(retryPlayerId).not.toBe("p_stale_deep");
      expect(retryNick).toBe("אליס");
      expect(retryIsRejoin).toBe(false);
      expect(retryToken).toBeUndefined();
    } finally {
      dispose();
      window.history.replaceState({}, "", "/");
    }
  });

  it("retries once as a fresh JOIN when REJOIN is rejected for an invalid reconnect token and succeeds on fallback", () => {
    savePlayerSession({
      playerId: "p_stale_1",
      roomCode: "K7P2M",
      nickname: "אליס",
      reconnectToken: "a".repeat(64),
      savedAt: Date.now(),
    });

    type ClientCbs = Parameters<typeof createClientTransport>[0];
    const attempts: Array<{
      cbs: ClientCbs;
      connect: ReturnType<typeof vi.fn>;
    }> = [];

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
    const roomInput = root.querySelector<HTMLInputElement>("#inp-room")!;
    const nickInput = root.querySelector<HTMLInputElement>("#inp-nick")!;
    const form = roomInput.closest("form")!;

    roomInput.value = "K7P2M";
    nickInput.value = "אליס";
    form.dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));

    // 1st attempt: REJOIN with saved playerId & reconnectToken
    expect(attempts).toHaveLength(1);
    expect(attempts[0]!.connect).toHaveBeenCalledWith(
      "K7P2M",
      "p_stale_1",
      "אליס",
      true,
      "a".repeat(64),
      expect.any(Object),
    );

    // Host rejects REJOIN with invalid reconnect token
    attempts[0]!.cbs.onJoinAck({
      type: "JOIN_ACK",
      playerId: "p_stale_1",
      accepted: false,
      reason: INVALID_REJOIN_REASON,
    });

    // 2nd attempt: automatic fresh JOIN with brand-new playerId and isRejoin=false
    expect(attempts).toHaveLength(2);
    const [retryCode, retryPlayerId, retryNick, retryIsRejoin, retryToken] =
      attempts[1]!.connect.mock.calls[0]!;
    expect(retryCode).toBe("K7P2M");
    expect(retryPlayerId).not.toBe("p_stale_1");
    expect(retryNick).toBe("אליס");
    expect(retryIsRejoin).toBe(false);
    expect(retryToken).toBeUndefined();

    // Fresh JOIN accepted -> enters room lobby
    const syncedRoom = createRoomState("K7P2M");
    syncedRoom.players[retryPlayerId as string] = makePlayer({
      id: retryPlayerId as string,
      nickname: "אליס",
    });
    attempts[1]!.cbs.onJoinAck({
      type: "JOIN_ACK",
      playerId: retryPlayerId as string,
      accepted: true,
      assignedNickname: "אליס",
      reconnectToken: "b".repeat(64),
      room: syncedRoom,
    });

    expect(root.querySelector("#home-error-banner")).toBeNull();
    expect(loadPlayerSession()?.playerId).toBe(retryPlayerId);
    expect(loadPlayerSession()?.reconnectToken).toBe("b".repeat(64));

    dispose();
  });

  it("caps fresh JOIN fallback at one retry and shows friendly Hebrew copy without raw token jargon if fallback also fails", () => {
    savePlayerSession({
      playerId: "p_stale_2",
      roomCode: "K7P2M",
      nickname: "אליס",
      reconnectToken: "c".repeat(64),
      savedAt: Date.now(),
    });

    type ClientCbs = Parameters<typeof createClientTransport>[0];
    const attempts: Array<{
      cbs: ClientCbs;
      connect: ReturnType<typeof vi.fn>;
    }> = [];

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
    const roomInput = root.querySelector<HTMLInputElement>("#inp-room")!;
    const nickInput = root.querySelector<HTMLInputElement>("#inp-nick")!;
    const form = roomInput.closest("form")!;

    roomInput.value = "K7P2M";
    nickInput.value = "אליס";
    form.dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));

    // 1st attempt rejected with legacy raw token jargon
    expect(attempts).toHaveLength(1);
    attempts[0]!.cbs.onJoinAck({
      type: "JOIN_ACK",
      playerId: "p_stale_2",
      accepted: false,
      reason: "אסימון החיבור מחדש אינו תקף",
    });

    // Triggers exactly one fresh JOIN fallback
    expect(attempts).toHaveLength(2);
    const fallbackPlayerId = attempts[1]!.connect.mock.calls[0]![1] as string;

    // Fallback also rejected (e.g., raw token message or closed/full room) -> stops retrying, no loop!
    attempts[1]!.cbs.onJoinAck({
      type: "JOIN_ACK",
      playerId: fallbackPlayerId,
      accepted: false,
      reason: "אסימון החיבור מחדש אינו תקף",
    });

    expect(attempts).toHaveLength(2);
    const banner = root.querySelector<HTMLElement>("#home-error-banner")!;
    expect(banner.hidden).toBe(false);
    const errorText = banner.querySelector<HTMLElement>("#home-error-text")?.textContent ?? "";
    expect(errorText).toBe(t("wj.INVALID_REJOIN"));
    expect(errorText).not.toContain("אסימון");
    expect(banner.querySelector("#home-error-recovery-actions")).not.toBeNull();

    dispose();
  });
});

/**
 * Shared WCAG 2.2 SC 2.5.3 (Label in Name) guard:
 * Inspects every visible `button[aria-label]` with non-icon text inside `container`
 * and asserts that its accessible name contains its exact visible text.
 */
function getVisibleButtonText(button: HTMLButtonElement): string {
  const collect = (node: Node): string => {
    if (node.nodeType === Node.TEXT_NODE) {
      return node.textContent ?? "";
    }
    if (node.nodeType === Node.ELEMENT_NODE) {
      const elem = node as Element;
      if (
        elem.getAttribute("aria-hidden") === "true" ||
        elem.hasAttribute("hidden") ||
        elem.tagName.toLowerCase() === "svg"
      ) {
        return "";
      }
      let out = "";
      for (const child of elem.childNodes) {
        out += collect(child);
      }
      return out;
    }
    return "";
  };
  return collect(button).replace(/\s+/g, " ").trim();
}

function assertButtonAriaLabelsMatchVisibleText(container: ParentNode, screenLabel: string): void {
  const buttons = Array.from(container.querySelectorAll<HTMLButtonElement>("button[aria-label]"));
  for (const btn of buttons) {
    if (btn.hidden || btn.closest("[hidden]") !== null) continue;
    const visibleText = getVisibleButtonText(btn);
    // Skip icon-only or emoji-only buttons without visible alphanumeric/Hebrew text
    if (!/[\p{L}\p{N}]/u.test(visibleText)) continue;
    const ariaLabel = (btn.getAttribute("aria-label") ?? "").replace(/\s+/g, " ").trim();
    expect(
      ariaLabel,
      `[${screenLabel}] button#${btn.id || "(no-id)"} aria-label "${ariaLabel}" must contain visible text "${visibleText}" (WCAG 2.2 SC 2.5.3)`,
    ).toContain(visibleText);
  }
}

describe("WCAG 2.2 SC 2.5.3 Label in Name Guard", () => {
  let root: HTMLDivElement;

  beforeEach(() => {
    resetI18nForTests();
    root = document.createElement("div");
    document.body.appendChild(root);
    window.history.replaceState({}, "", "/");
    localStorage.clear();
    sessionStorage.clear();
  });

  afterEach(() => {
    root.remove();
    vi.useRealTimers();
    resetI18nForTests();
    window.history.replaceState({}, "", "/");
    localStorage.clear();
    sessionStorage.clear();
  });

  it("ensures every visible button[aria-label] with text across mounted screens satisfies WCAG 2.2 SC 2.5.3 Label in Name in both Hebrew and English", async () => {
    for (const locale of ["he", "en"] as const) {
      vi.useRealTimers();
      await setLocale(locale, { persist: false });
      localStorage.clear();
      sessionStorage.clear();
      root.replaceChildren();

      vi.useFakeTimers();
      const now = Date.now();
      const savedRoom = createRoomState("LBL99", { hostPlays: true });
      savedRoom.phase = "input";
      savedRoom.round = 1;
      savedRoom.players["host_LBL99"] = makePlayer({
        id: "host_LBL99",
        nickname: "דני",
        isHost: true,
        score: 100,
      });
      saveHostSession({
        roomCode: "LBL99",
        relayHostToken: "tok_lbl_guard",
        hostNickname: "דני",
        localPlayerId: "host_LBL99",
        room: savedRoom,
        savedAt: now,
      });
      savePlayerSession({
        roomCode: "LBL88",
        playerId: "p_lbl_1",
        nickname: "נועה",
        savedAt: now,
      });

      // 1. Home screen (including both host-resume and player-resume banners)
      const dispose = mountNamesisApp(root);
      expect(root.querySelector("#btn-dismiss-resume-host")).not.toBeNull();
      expect(root.querySelector("#btn-dismiss-resume")).not.toBeNull();
      assertButtonAriaLabelsMatchVisibleText(root, `home (${locale})`);

      // 2. Host Lobby screen
      root.querySelector<HTMLButtonElement>("#btn-create-room")!.click();
      assertButtonAriaLabelsMatchVisibleText(root, `lobby (${locale})`);

      // 3. Active Round Input screen (host controls including #btn-extend-timer)
      root.querySelector<HTMLButtonElement>("#btn-add-3-bots")!.click();
      root.querySelector<HTMLButtonElement>("#btn-start-game")!.click();
      vi.advanceTimersByTime(3100);
      expect(root.querySelector("#btn-extend-timer")).not.toBeNull();
      assertButtonAriaLabelsMatchVisibleText(root, `input (${locale})`);

      // 4. Results screen
      root.querySelector<HTMLButtonElement>("#btn-finish-round-early")!.click();
      await vi.advanceTimersByTimeAsync(100);
      assertButtonAriaLabelsMatchVisibleText(root, `results (${locale})`);

      dispose();

      // 5. Podium screen
      const podiumRoom = createRoomState("POD99", { hostPlays: true });
      podiumRoom.phase = "podium";
      podiumRoom.players["p1"] = makePlayer({
        id: "p1",
        nickname: "יעל",
        isHost: true,
        score: 150,
      });
      const podiumView = createPodiumScreen(
        podiumRoom,
        "host",
        "p1",
        "https://namesis.app/?room=POD99",
        {
          onPlayAgain: vi.fn(),
          onReturnHome: vi.fn(),
          onNotify: vi.fn(),
          onPlayCue: vi.fn(),
        },
      );
      root.replaceChildren(podiumView.element);
      assertButtonAriaLabelsMatchVisibleText(root, `podium (${locale})`);
      podiumView.dispose?.();
    }
  });

  it("ensures conditional PWA install and service-worker update buttons start their aria-label with exact visible text in both Hebrew and English", async () => {
    const expectedLabels = {
      he: {
        homeInstall: "התקינו את Namesis",
        podiumDismiss: "לא עכשיו",
        updateAction: "עדכון עכשיו",
      },
      en: {
        homeInstall: "Install Namesis",
        podiumDismiss: "Not now",
        updateAction: "Update now",
      },
    } as const;

    for (const locale of ["he", "en"] as const) {
      await setLocale(locale, { persist: false });
      localStorage.clear();
      sessionStorage.clear();
      root.replaceChildren();

      const expected = expectedLabels[locale];

      // 1. Home screen install button: native and iOS Safari modes
      const homeView = createHomeScreen(
        {
          initialRoomCode: "",
          initialNickname: "",
          isDeepLinked: false,
          isJoining: false,
          errorMessage: "",
          installMode: "native",
        },
        {
          onSoloQuickPlay: vi.fn(),
          onCreateHostRoom: vi.fn(),
          onJoinRoom: vi.fn(),
          onClearDeepLink: vi.fn(),
          onInstallClick: vi.fn(),
        },
      );
      root.replaceChildren(homeView.element);

      const homeInstallBtn = root.querySelector<HTMLButtonElement>("#btn-home-install")!;
      expect(homeInstallBtn).not.toBeNull();
      expect(homeInstallBtn.closest("[hidden]")).toBeNull();
      expect(getVisibleButtonText(homeInstallBtn)).toBe(expected.homeInstall);
      expect(homeInstallBtn.getAttribute("aria-label")?.startsWith(expected.homeInstall)).toBe(
        true,
      );
      assertButtonAriaLabelsMatchVisibleText(root, `home-install-native (${locale})`);

      homeView.setInstallMode("ios-safari");
      expect(homeInstallBtn.closest("[hidden]")).toBeNull();
      expect(getVisibleButtonText(homeInstallBtn)).toBe(expected.homeInstall);
      expect(homeInstallBtn.getAttribute("aria-label")?.startsWith(expected.homeInstall)).toBe(
        true,
      );
      assertButtonAriaLabelsMatchVisibleText(root, `home-install-ios-safari (${locale})`);
      homeView.dispose?.();

      // 2. Podium screen install prompt dismiss button
      const podiumRoom = createRoomState("PWA99", { hostPlays: true });
      podiumRoom.phase = "podium";
      podiumRoom.players["p1"] = makePlayer({
        id: "p1",
        nickname: "יעל",
        isHost: true,
        score: 150,
      });
      const podiumView = createPodiumScreen(
        podiumRoom,
        "host",
        "p1",
        "https://namesis.app/?room=PWA99",
        {
          onPlayAgain: vi.fn(),
          onReturnHome: vi.fn(),
          onNotify: vi.fn(),
          onPlayCue: vi.fn(),
          onInstallClick: vi.fn(),
          onDismissInstallPrompt: vi.fn(),
        },
        {
          installMode: "native",
          showInstallPrompt: true,
          suppressCelebration: true,
        },
      );
      root.replaceChildren(podiumView.element);

      const podiumDismissBtn = root.querySelector<HTMLButtonElement>(
        "#btn-podium-install-dismiss",
      )!;
      expect(podiumDismissBtn).not.toBeNull();
      expect(podiumDismissBtn.closest("[hidden]")).toBeNull();
      expect(getVisibleButtonText(podiumDismissBtn)).toBe(expected.podiumDismiss);
      expect(podiumDismissBtn.getAttribute("aria-label")?.startsWith(expected.podiumDismiss)).toBe(
        true,
      );
      assertButtonAriaLabelsMatchVisibleText(root, `podium-install-prompt (${locale})`);
      podiumView.dispose?.();

      // 3. Pending service-worker update toast action button
      root.replaceChildren();
      const swUpdate = createSwUpdateCoordinator({
        serviceWorker: null,
        reload: vi.fn(),
      });
      swUpdate.notifyUpdateAvailable();
      const disposeApp = mountNamesisApp(root, { swUpdate });

      const updateActionBtn = root.querySelector<HTMLButtonElement>('[data-toast-action="true"]')!;
      expect(updateActionBtn).not.toBeNull();
      expect(updateActionBtn.closest("[hidden]")).toBeNull();
      expect(getVisibleButtonText(updateActionBtn)).toBe(expected.updateAction);
      expect(updateActionBtn.getAttribute("aria-label")?.startsWith(expected.updateAction)).toBe(
        true,
      );
      assertButtonAriaLabelsMatchVisibleText(root, `sw-update-toast (${locale})`);

      disposeApp();
      swUpdate.dispose();
    }
  });

  it("supports multi-name chip switching, dynamic winner/non-winner headings, and selectName/onSelectName sync in createNameInsightsCard", async () => {
    const noaInsights: NameInsights = {
      name: "נועה",
      total: 64820,
      gender: { male: 648, female: 64172 },
      sectors: { jewish: 64172, muslim: 320, christian: 180, druze: 148 },
      decades: [
        { label: "שנות ה-2000", shortLabel: "2000׳", startYear: 2000, endYear: 2009, count: 18000 },
      ],
      peakYear: 2004,
      peakYearCount: 1842,
    };
    const onSelectName = vi.fn();

    const handle = createNameInsightsCard({
      candidates: [
        {
          name: "עתליה",
          playerNames: ["דנה"],
          isWinner: true,
          chipLabel: "🥇 עתליה",
          subtitleDetail: "הוגש ע״י דנה",
        },
        {
          name: "נועה",
          playerNames: ["שחק (את/ה)"],
          isWinner: false,
          chipLabel: "את/ה • נועה",
          subtitleDetail: "הוגש ע״י שחק (את/ה)",
        },
      ],
      loader: async (name) => (name === "נועה" ? noaInsights : (MOCK_INSIGHTS_MAP[name] ?? null)),
      onSelectName,
    });
    root.appendChild(handle.element);

    await Promise.resolve();
    await Promise.resolve();

    // Defaults to Rank 1 winner with winner heading
    expect(handle.getSelectedName()).toBe("עתליה");
    expect(handle.element.querySelector("h2")?.textContent).toBe("מאחורי השם המנצח: עתליה");
    expect(handle.element.textContent).toContain("נתוני הלמ״ס הרשמיים • הוגש ע״י דנה");

    const chips = handle.element.querySelectorAll<HTMLButtonElement>("[data-insight-switch-name]");
    expect(chips.length).toBe(2);
    expect(chips[0]?.textContent).toBe("🥇 עתליה");
    expect(chips[1]?.textContent).toBe("את/ה • נועה");
    expect(chips[0]?.getAttribute("aria-pressed")).toBe("true");
    expect(chips[1]?.getAttribute("aria-pressed")).toBe("false");

    // Programmatic selectName switches to non-winner, updates heading & chips, and fires onSelectName
    expect(handle.selectName("נועה")).toBe(true);
    await Promise.resolve();
    await Promise.resolve();

    expect(onSelectName).toHaveBeenCalledTimes(1);
    expect(onSelectName).toHaveBeenCalledWith("נועה", expect.objectContaining({ name: "נועה" }));
    expect(handle.getSelectedName()).toBe("נועה");
    expect(handle.element.querySelector("h2")?.textContent).toBe("מאחורי השם: נועה");
    expect(handle.element.textContent).toContain("נתוני הלמ״ס הרשמיים • הוגש ע״י שחק (את/ה)");
    expect(handle.element.textContent).toContain("64,820 אנשים בישראל");
    expect(chips[0]?.getAttribute("aria-pressed")).toBe("false");
    expect(chips[1]?.getAttribute("aria-pressed")).toBe("true");

    // Clicking first chip switches back to winner
    chips[0]!.click();
    await Promise.resolve();
    await Promise.resolve();
    expect(onSelectName).toHaveBeenCalledTimes(2);
    expect(handle.element.querySelector("h2")?.textContent).toBe("מאחורי השם המנצח: עתליה");

    // Unknown name returns false without changing state
    expect(handle.selectName("לאקיים")).toBe(false);
    expect(handle.getSelectedName()).toBe("עתליה");

    handle.dispose();
  });

  it("orders round insight chips (winners -> local player -> rarity), bounds preloads, gates inspect buttons until revealComplete, and excludes non-CBS rows", async () => {
    const { loadNameInsights: mockedLoad, preloadNameInsights: mockedPreload } = await import(
      "../data/nameInsights"
    );
    vi.mocked(mockedLoad).mockClear();
    vi.mocked(mockedPreload).mockClear();

    // Disable reduced motion so reveal animation runs and gates inspect controls initially
    const originalMatchMedia = window.matchMedia;
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      value: vi.fn((query: string) => ({
        matches: false,
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });

    try {
      const room = createRoomState("ALLN1", { hostPlays: true });
      room.players["p1"] = makePlayer({ id: "p1", nickname: "דנה", isHost: true, score: 100 });
      room.players["p2"] = makePlayer({ id: "p2", nickname: "עומר", score: 70 });
      room.players["p3"] = makePlayer({ id: "p3", nickname: "שחק", score: 50 });
      room.players["p4"] = makePlayer({ id: "p4", nickname: "נועם", score: 25 });
      room.players["p5"] = makePlayer({ id: "p5", nickname: "גיל", score: 0 });
      room.players["p6"] = makePlayer({ id: "p6", nickname: "רועי", score: 0 });
      room.players["p7"] = makePlayer({ id: "p7", nickname: "אביב", score: 0 });

      room.roundResults[1] = [
        {
          playerId: "p1",
          nickname: "דנה",
          submittedName: "עתליה",
          canonicalName: "עתליה",
          count: 885,
          status: "valid",
          rank: 1,
          basePoints: 100,
          rarityBonus: 0,
          points: 100,
          rarityTier: "rare",
          rarityPct: 45,
          source: "local_db",
        },
        {
          playerId: "p2",
          nickname: "עומר",
          submittedName: "נדב",
          canonicalName: "נדב",
          count: 28410,
          status: "valid",
          rank: 2,
          basePoints: 70,
          rarityBonus: 0,
          points: 70,
          rarityTier: "mainstream",
          rarityPct: 22,
          source: "local_db",
        },
        {
          playerId: "p3",
          nickname: "שחק",
          submittedName: "נועה",
          canonicalName: "נועה",
          count: 64820,
          status: "valid",
          rank: 3,
          basePoints: 50,
          rarityBonus: 0,
          points: 50,
          rarityTier: "mainstream",
          rarityPct: 14,
          source: "local_db",
        },
        {
          playerId: "p4",
          nickname: "נועם",
          submittedName: "דוד",
          canonicalName: "דוד",
          count: 97354,
          status: "valid",
          rank: 4,
          basePoints: 25,
          rarityBonus: 0,
          points: 25,
          rarityTier: "mainstream",
          rarityPct: 8,
          source: "local_db",
        },
        {
          playerId: "p5",
          nickname: "גיל",
          submittedName: "שםלאקיים",
          canonicalName: "שםלאקיים",
          count: 0,
          status: "not_found",
          rank: null,
          basePoints: 0,
          rarityBonus: 0,
          points: 0,
          rarityTier: null,
          rarityPct: 0,
          source: "none",
        },
        {
          playerId: "p6",
          nickname: "רועי",
          submittedName: "אילוץלאתקין",
          canonicalName: "אילוץלאתקין",
          count: 0,
          status: "invalid_constraint",
          rank: null,
          basePoints: 0,
          rarityBonus: 0,
          points: 0,
          rarityTier: null,
          rarityPct: 0,
          source: "none",
        },
        {
          playerId: "p7",
          nickname: "אביב",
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
      ];

      // Local player is p3 ("שחק" -> "נועה", rank 3)
      const resultsView = createResultsScreen(room, "player", "p3", new Map(), {
        onNextRound: vi.fn(),
        onPlayCue: vi.fn(),
      });
      root.replaceChildren(resultsView.element);

      // Only Rank 1 winner ("עתליה") and local player ("נועה") are preloaded
      expect(mockedPreload).toHaveBeenCalledTimes(2);
      expect(mockedPreload).toHaveBeenCalledWith("עתליה");
      expect(mockedPreload).toHaveBeenCalledWith("נועה");
      expect(mockedPreload).not.toHaveBeenCalledWith("נדב");
      expect(mockedPreload).not.toHaveBeenCalledWith("דוד");

      // Pending hint refers to round names rather than only the winning name
      const pendingHint = root.querySelector<HTMLElement>("#reveal-pending-hint");
      expect(pendingHint?.textContent).toContain("נתוני השמות בסיבוב");

      // Chips are ordered: winner -> local player -> remaining names by rarity (ascending count)
      const chips = Array.from(
        root.querySelectorAll<HTMLButtonElement>("[data-insight-switch-name]"),
      );
      expect(chips.map((c) => c.dataset.insightSwitchName)).toEqual([
        "עתליה",
        "נועה",
        "נדב",
        "דוד",
      ]);
      expect(chips[0]?.textContent).toBe("🥇 עתליה");
      expect(chips[1]?.textContent).toBe("את/ה • נועה");
      expect(chips[2]?.textContent).toBe("נדב");

      // Non-CBS rows (not_found, invalid_constraint with count 0, no_submission) have NO inspect button
      const inspectBtns = Array.from(
        root.querySelectorAll<HTMLButtonElement>("[data-result-inspect-btn]"),
      );
      expect(inspectBtns.map((b) => b.dataset.inspectName)).toEqual([
        "עתליה",
        "נדב",
        "נועה",
        "דוד",
      ]);

      // Before reveal finishes, inspect buttons are hidden & disabled
      for (const btn of inspectBtns) {
        expect(btn.hidden).toBe(true);
        expect(btn.disabled).toBe(true);
      }

      // Skip reveal -> inspect buttons unlock
      root.querySelector<HTMLButtonElement>("#btn-skip-reveal")!.click();
      for (const btn of inspectBtns) {
        expect(btn.hidden).toBe(false);
        expect(btn.disabled).toBe(false);
      }

      // Spy on scrollIntoView on #winner-insights-card
      const insightsCard = root.querySelector<HTMLElement>("#winner-insights-card")!;
      const scrollSpy = vi.fn();
      insightsCard.scrollIntoView = scrollSpy;

      // Click local player's inspect button ("נועה")
      const noaBtn = inspectBtns.find((b) => b.dataset.inspectName === "נועה")!;
      noaBtn.click();
      await Promise.resolve();
      await Promise.resolve();

      expect(noaBtn.getAttribute("aria-pressed")).toBe("true");
      expect(chips[1]?.getAttribute("aria-pressed")).toBe("true");
      expect(insightsCard.querySelector("h2")?.textContent).toBe("מאחורי השם: נועה");
      expect(scrollSpy).toHaveBeenCalledWith({ behavior: "smooth", block: "nearest" });

      assertButtonAriaLabelsMatchVisibleText(root, "results-all-names");
      resultsView.dispose();
    } finally {
      Object.defineProperty(window, "matchMedia", {
        configurable: true,
        value: originalMatchMedia,
      });
    }
  });

  it("lazily inspects podium highlight names on click, skips telepathy fallback, and cancels in-flight loads on dispose", async () => {
    const { loadNameInsights: mockedLoad, preloadNameInsights: mockedPreload } = await import(
      "../data/nameInsights"
    );
    vi.mocked(mockedLoad).mockClear();
    vi.mocked(mockedPreload).mockClear();

    // Case 1: Both rarestOverall and mostCommonOverall present (no telepathy fallback)
    const podiumRoom = createRoomState("PODIN1", { hostPlays: true });
    podiumRoom.phase = "podium";
    podiumRoom.players["p1"] = makePlayer({ id: "p1", nickname: "יעל", isHost: true, score: 200 });
    podiumRoom.rarestOverall = {
      name: "עתליה",
      count: 885,
      playerId: "p1",
      nickname: "יעל",
      round: 1,
    };
    podiumRoom.mostCommonOverall = {
      name: "דוד",
      count: 97354,
      playerId: "p2",
      nickname: "דני",
      round: 2,
    };

    const podiumView = createPodiumScreen(
      podiumRoom,
      "host",
      "p1",
      "https://namesis.app/?room=PODIN1",
      {
        onPlayAgain: vi.fn(),
        onReturnHome: vi.fn(),
        onNotify: vi.fn(),
        onPlayCue: vi.fn(),
      },
    );
    root.replaceChildren(podiumView.element);

    // Zero shard loads or preloads on initial podium mount
    expect(mockedLoad).not.toHaveBeenCalled();
    expect(mockedPreload).not.toHaveBeenCalled();
    expect(root.querySelector("#podium-insights-card")).toBeNull();
    expect(root.querySelector<HTMLElement>("#podium-insights-slot")?.hidden).toBe(true);

    const rarestBtn = root.querySelector<HTMLButtonElement>(
      '[data-podium-highlight-inspect="rarest"]',
    );
    const commonBtn = root.querySelector<HTMLButtonElement>(
      '[data-podium-highlight-inspect="most_common"]',
    );
    expect(rarestBtn).not.toBeNull();
    expect(commonBtn).not.toBeNull();
    expect(rarestBtn?.getAttribute("aria-expanded")).toBe("false");
    expect(commonBtn?.getAttribute("aria-expanded")).toBe("false");
    expect(rarestBtn?.getAttribute("aria-pressed")).toBeNull();
    expect(commonBtn?.getAttribute("aria-pressed")).toBeNull();
    assertButtonAriaLabelsMatchVisibleText(root, "podium-highlights");

    // First click lazily mounts #podium-insights-card and loads only the clicked highlight
    rarestBtn!.click();
    await Promise.resolve();
    await Promise.resolve();

    expect(mockedLoad).toHaveBeenCalledTimes(1);
    expect(mockedLoad).toHaveBeenCalledWith("עתליה");
    expect(root.querySelector<HTMLElement>("#podium-insights-slot")?.hidden).toBe(false);
    expect(root.querySelector("#podium-insights-card")?.textContent).toContain("885 אנשים בישראל");
    expect(rarestBtn?.getAttribute("aria-expanded")).toBe("true");
    expect(commonBtn?.getAttribute("aria-expanded")).toBe("false");
    expect(rarestBtn?.getAttribute("aria-pressed")).toBeNull();
    expect(commonBtn?.getAttribute("aria-pressed")).toBeNull();

    // Clicking the second highlight switches without remounting
    let resolveCommon!: (val: NameInsights | null) => void;
    vi.mocked(mockedLoad).mockImplementationOnce(
      () =>
        new Promise<NameInsights | null>((resolve) => {
          resolveCommon = resolve;
        }),
    );
    commonBtn!.click();
    expect(mockedLoad).toHaveBeenCalledTimes(2);
    expect(mockedLoad).toHaveBeenLastCalledWith("דוד");
    expect(rarestBtn?.getAttribute("aria-expanded")).toBe("false");
    expect(commonBtn?.getAttribute("aria-expanded")).toBe("true");
    expect(rarestBtn?.getAttribute("aria-pressed")).toBeNull();
    expect(commonBtn?.getAttribute("aria-pressed")).toBeNull();

    // Clicking the active highlight again collapses #podium-insights-slot
    commonBtn!.click();
    expect(root.querySelector<HTMLElement>("#podium-insights-slot")?.hidden).toBe(true);
    expect(rarestBtn?.getAttribute("aria-expanded")).toBe("false");
    expect(commonBtn?.getAttribute("aria-expanded")).toBe("false");
    expect(rarestBtn?.getAttribute("aria-pressed")).toBeNull();
    expect(commonBtn?.getAttribute("aria-pressed")).toBeNull();

    // Disposing podium view cancels in-flight load so stale response does not mutate DOM
    podiumView.dispose?.();
    resolveCommon({
      name: "דוד",
      total: 97354,
      gender: { male: 97334, female: 20 },
      sectors: { jewish: 97000, muslim: 200, christian: 100, druze: 54 },
      decades: [],
      peakYear: 1962,
      peakYearCount: 1800,
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(root.querySelector("#podium-insights-card")?.textContent).not.toContain(
      "97,354 אנשים בישראל",
    );

    // Case 2: Telepathy fallback active -> second card skips inspect button
    const telepathyRoom = createRoomState("PODIN2", { hostPlays: true });
    telepathyRoom.phase = "podium";
    telepathyRoom.players["p1"] = makePlayer({
      id: "p1",
      nickname: "יעל",
      isHost: true,
      score: 100,
    });
    telepathyRoom.rarestOverall = {
      name: "עתליה",
      count: 885,
      playerId: "p1",
      nickname: "יעל",
      round: 1,
    };
    telepathyRoom.mostCommonOverall = {
      name: "עתליה",
      count: 885,
      playerId: "p1",
      nickname: "יעל",
      round: 1,
    };
    telepathyRoom.totalDuplicateCollisions = 2;

    const telepathyView = createPodiumScreen(
      telepathyRoom,
      "host",
      "p1",
      "https://namesis.app/?room=PODIN2",
      {
        onPlayAgain: vi.fn(),
        onReturnHome: vi.fn(),
        onNotify: vi.fn(),
        onPlayCue: vi.fn(),
      },
    );
    root.replaceChildren(telepathyView.element);

    expect(
      root.querySelector<HTMLButtonElement>('[data-podium-highlight-inspect="rarest"]'),
    ).not.toBeNull();
    expect(
      root.querySelector<HTMLButtonElement>('[data-podium-highlight-inspect="most_common"]'),
    ).toBeNull();
    telepathyView.dispose?.();
  });

  it("renders a loading skeleton while the insights chunk is pending and selects the latest clicked highlight on resolve", async () => {
    nameInsightsCardLoader.reset();
    type NameInsightsCardModule = typeof import("./components/nameInsightsCard");
    let resolveChunk!: (mod: NameInsightsCardModule) => void;
    const pendingChunk = new Promise<NameInsightsCardModule>((resolve) => {
      resolveChunk = resolve;
    });
    const loadSpy = vi.spyOn(nameInsightsCardLoader, "load").mockImplementation(() => pendingChunk);

    const podiumRoom = createRoomState("PODSK1", { hostPlays: true });
    podiumRoom.phase = "podium";
    podiumRoom.players["p1"] = makePlayer({ id: "p1", nickname: "יעל", isHost: true, score: 200 });
    podiumRoom.rarestOverall = {
      name: "עתליה",
      count: 885,
      playerId: "p1",
      nickname: "יעל",
      round: 1,
    };
    podiumRoom.mostCommonOverall = {
      name: "דוד",
      count: 97354,
      playerId: "p2",
      nickname: "דני",
      round: 2,
    };

    const podiumView = createPodiumScreen(
      podiumRoom,
      "host",
      "p1",
      "https://namesis.app/?room=PODSK1",
      {
        onPlayAgain: vi.fn(),
        onReturnHome: vi.fn(),
        onNotify: vi.fn(),
        onPlayCue: vi.fn(),
      },
    );
    root.replaceChildren(podiumView.element);

    const rarestBtn = root.querySelector<HTMLButtonElement>(
      '[data-podium-highlight-inspect="rarest"]',
    )!;
    const commonBtn = root.querySelector<HTMLButtonElement>(
      '[data-podium-highlight-inspect="most_common"]',
    )!;
    const slot = root.querySelector<HTMLElement>("#podium-insights-slot")!;

    try {
      // Click first highlight while uncached -> skeleton renders immediately
      rarestBtn.click();
      expect(loadSpy).toHaveBeenCalledTimes(1);
      expect(slot.hidden).toBe(false);
      expect(rarestBtn.getAttribute("aria-expanded")).toBe("true");
      expect(commonBtn.getAttribute("aria-expanded")).toBe("false");

      const skeleton = slot.querySelector<HTMLElement>('[data-podium-insights-loading="true"]');
      expect(skeleton).not.toBeNull();
      expect(skeleton?.getAttribute("role")).toBe("status");
      expect(skeleton?.getAttribute("aria-busy")).toBe("true");
      expect(skeleton?.textContent).toContain(t("podium.insightsLoading"));

      // Click second highlight while first chunk load is still pending -> updates active highlight
      commonBtn.click();
      expect(rarestBtn.getAttribute("aria-expanded")).toBe("false");
      expect(commonBtn.getAttribute("aria-expanded")).toBe("true");
      expect(slot.querySelector('[data-podium-insights-loading="true"]')).not.toBeNull();

      // Resolving the chunk replaces the skeleton with the card selected to the latest highlight ("דוד")
      const actualMod = await import("./components/nameInsightsCard");
      resolveChunk(actualMod);
      await Promise.resolve();
      await Promise.resolve();

      expect(slot.querySelector('[data-podium-insights-loading="true"]')).toBeNull();
      expect(slot.querySelector("#podium-insights-card")).not.toBeNull();
      expect(rarestBtn.getAttribute("aria-expanded")).toBe("false");
      expect(commonBtn.getAttribute("aria-expanded")).toBe("true");
    } finally {
      loadSpy.mockRestore();
      podiumView.dispose?.();
    }
  });

  it("shows a localized inline error card with a retry button on chunk load failure and recovers on retry", async () => {
    nameInsightsCardLoader.reset();
    type NameInsightsCardModule = typeof import("./components/nameInsightsCard");
    let resolveRetry!: (mod: NameInsightsCardModule) => void;
    const loadSpy = vi
      .spyOn(nameInsightsCardLoader, "load")
      .mockRejectedValueOnce(new Error("Chunk load failed"))
      .mockImplementationOnce(
        () =>
          new Promise<NameInsightsCardModule>((resolve) => {
            resolveRetry = resolve;
          }),
      );

    const podiumRoom = createRoomState("PODER1", { hostPlays: true });
    podiumRoom.phase = "podium";
    podiumRoom.players["p1"] = makePlayer({ id: "p1", nickname: "יעל", isHost: true, score: 200 });
    podiumRoom.rarestOverall = {
      name: "עתליה",
      count: 885,
      playerId: "p1",
      nickname: "יעל",
      round: 1,
    };

    const podiumView = createPodiumScreen(
      podiumRoom,
      "host",
      "p1",
      "https://namesis.app/?room=PODER1",
      {
        onPlayAgain: vi.fn(),
        onReturnHome: vi.fn(),
        onNotify: vi.fn(),
        onPlayCue: vi.fn(),
      },
    );
    root.replaceChildren(podiumView.element);

    const rarestBtn = root.querySelector<HTMLButtonElement>(
      '[data-podium-highlight-inspect="rarest"]',
    )!;
    const slot = root.querySelector<HTMLElement>("#podium-insights-slot")!;

    try {
      rarestBtn.click();
      await Promise.resolve();
      await Promise.resolve();

      // Slot stays visible with error card and retry button
      expect(slot.hidden).toBe(false);
      expect(rarestBtn.getAttribute("aria-expanded")).toBe("true");
      const errorCard = slot.querySelector<HTMLElement>('[data-podium-insights-error="true"]');
      expect(errorCard).not.toBeNull();
      expect(errorCard?.getAttribute("role")).toBe("alert");
      expect(errorCard?.textContent).toContain(t("podium.insightsLoadError"));

      const retryBtn = slot.querySelector<HTMLButtonElement>('[data-podium-insights-retry="true"]');
      expect(retryBtn).not.toBeNull();
      expect(retryBtn?.textContent).toContain(t("podium.insightsRetry"));
      assertButtonAriaLabelsMatchVisibleText(slot, "podium-insights-error");

      // Clicking retry shows skeleton again and re-invokes loader
      retryBtn!.click();
      expect(loadSpy).toHaveBeenCalledTimes(2);
      expect(slot.hidden).toBe(false);
      expect(slot.querySelector('[data-podium-insights-loading="true"]')).not.toBeNull();
      expect(slot.querySelector('[data-podium-insights-error="true"]')).toBeNull();

      // Resolving retry mounts the insights card
      const actualMod = await import("./components/nameInsightsCard");
      resolveRetry(actualMod);
      await Promise.resolve();
      await Promise.resolve();

      expect(slot.hidden).toBe(false);
      expect(slot.querySelector('[data-podium-insights-loading="true"]')).toBeNull();
      expect(slot.querySelector("#podium-insights-card")).not.toBeNull();
      expect(rarestBtn.getAttribute("aria-expanded")).toBe("true");
    } finally {
      loadSpy.mockRestore();
      podiumView.dispose?.();
    }
  });

  it("collapses #podium-insights-slot when toggling the active highlight during loading or error and ignores late settlements or disposed views", async () => {
    nameInsightsCardLoader.reset();
    type NameInsightsCardModule = typeof import("./components/nameInsightsCard");
    let resolvePending!: (mod: NameInsightsCardModule) => void;
    let rejectDisposed!: (err: Error) => void;
    const loadSpy = vi
      .spyOn(nameInsightsCardLoader, "load")
      .mockImplementationOnce(
        () =>
          new Promise<NameInsightsCardModule>((resolve) => {
            resolvePending = resolve;
          }),
      )
      .mockRejectedValueOnce(new Error("Offline"))
      .mockImplementationOnce(
        () =>
          new Promise<NameInsightsCardModule>((_resolve, reject) => {
            rejectDisposed = reject;
          }),
      );

    const podiumRoom = createRoomState("PODCL1", { hostPlays: true });
    podiumRoom.phase = "podium";
    podiumRoom.players["p1"] = makePlayer({ id: "p1", nickname: "יעל", isHost: true, score: 200 });
    podiumRoom.rarestOverall = {
      name: "עתליה",
      count: 885,
      playerId: "p1",
      nickname: "יעל",
      round: 1,
    };

    const podiumView = createPodiumScreen(
      podiumRoom,
      "host",
      "p1",
      "https://namesis.app/?room=PODCL1",
      {
        onPlayAgain: vi.fn(),
        onReturnHome: vi.fn(),
        onNotify: vi.fn(),
        onPlayCue: vi.fn(),
      },
    );
    root.replaceChildren(podiumView.element);

    const rarestBtn = root.querySelector<HTMLButtonElement>(
      '[data-podium-highlight-inspect="rarest"]',
    )!;
    const slot = root.querySelector<HTMLElement>("#podium-insights-slot")!;

    try {
      // 1. Toggle collapse while loading
      rarestBtn.click();
      expect(slot.hidden).toBe(false);
      expect(slot.querySelector('[data-podium-insights-loading="true"]')).not.toBeNull();
      rarestBtn.click();
      expect(slot.hidden).toBe(true);
      expect(rarestBtn.getAttribute("aria-expanded")).toBe("false");

      // Late resolution after collapse is ignored
      const actualMod = await import("./components/nameInsightsCard");
      resolvePending(actualMod);
      await Promise.resolve();
      await Promise.resolve();
      expect(slot.hidden).toBe(true);
      expect(slot.querySelector("#podium-insights-card")).toBeNull();

      // 2. Toggle collapse while in error state
      rarestBtn.click();
      await Promise.resolve();
      await Promise.resolve();
      expect(slot.hidden).toBe(false);
      expect(slot.querySelector('[data-podium-insights-error="true"]')).not.toBeNull();
      expect(rarestBtn.getAttribute("aria-expanded")).toBe("true");

      rarestBtn.click();
      expect(slot.hidden).toBe(true);
      expect(rarestBtn.getAttribute("aria-expanded")).toBe("false");

      // 3. Disposing while a load is pending makes late rejection a no-op
      rarestBtn.click();
      expect(slot.hidden).toBe(false);
      expect(slot.querySelector('[data-podium-insights-loading="true"]')).not.toBeNull();

      podiumView.dispose?.();
      rejectDisposed(new Error("Disposed failure"));
      await Promise.resolve();
      await Promise.resolve();
      expect(slot.querySelector('[data-podium-insights-error="true"]')).toBeNull();
    } finally {
      loadSpy.mockRestore();
      podiumView.dispose?.();
    }
  });
});

describe("Solo Input Screen: Simplified Progress Card & Personal Time Controls", () => {
  let root: HTMLElement;

  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    root = document.createElement("div");
    document.body.replaceChildren(root);
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
    document.body.replaceChildren();
  });

  it("omits early-finish controls, renders only bot chips with bot-only counter, and uses singular paused copy when soloMode is true", () => {
    const room = createRoomState("SOLO1", { hostPlays: true, roundDurationSec: 30 });
    room.phase = "input";
    room.round = 1;
    room.roundRemainingMs = 30_000;
    room.roundTotalDurationMs = 30_000;
    room.players["host_SOLO1"] = makePlayer({
      id: "host_SOLO1",
      nickname: "שחקן",
      isHost: true,
      isBot: false,
    });
    room.players["bot_1"] = makePlayer({
      id: "bot_1",
      nickname: "יעל (בוט)",
      isBot: true,
      botDifficulty: "medium",
    });
    room.players["bot_2"] = makePlayer({
      id: "bot_2",
      nickname: "תומר (בוט)",
      isBot: true,
      botDifficulty: "medium",
    });
    room.players["bot_3"] = makePlayer({
      id: "bot_3",
      nickname: "דנה (בוט)",
      isBot: true,
      botDifficulty: "medium",
    });

    const onTogglePause = vi.fn();
    const onExtendTimer = vi.fn();
    const inputView = createInputScreen(
      room,
      "host",
      "host_SOLO1",
      {
        onSubmitGuess: vi.fn(),
        onFinishRoundEarly: vi.fn(),
        onKickPlayer: vi.fn(),
        onTogglePause,
        onExtendTimer,
      },
      { soloMode: true },
    );
    root.replaceChildren(inputView.element);

    // Multiplayer early-finish controls must not exist in the DOM
    expect(root.querySelector("#btn-finish-round-early")).toBeNull();
    expect(root.querySelector("#early-finish-confirm-bar")).toBeNull();
    expect(root.querySelector("#btn-confirm-finish-round-early")).toBeNull();
    expect(root.querySelector("#btn-cancel-finish-round-early")).toBeNull();

    // Personal time controls remain present with >=44px touch targets
    const pauseBtn = root.querySelector<HTMLButtonElement>("#btn-toggle-pause")!;
    const extendBtn = root.querySelector<HTMLButtonElement>("#btn-extend-timer")!;
    expect(pauseBtn).not.toBeNull();
    expect(extendBtn).not.toBeNull();
    expect(pauseBtn.className).toContain("min-h-[44px]");
    expect(extendBtn.className).toContain("min-h-[44px]");

    // Only the 3 bot chips are shown (human player chip omitted)
    const chipsContainer = root.querySelector<HTMLElement>("#submission-status-chips")!;
    expect(chipsContainer.children.length).toBe(3);
    expect(chipsContainer.textContent).toContain("יעל (בוט)");
    expect(chipsContainer.textContent).toContain("תומר (בוט)");
    expect(chipsContainer.textContent).toContain("דנה (בוט)");
    expect(chipsContainer.textContent).not.toContain("שחקן");

    // Bot-only counter starts at 0 / 3 and updates as bots submit without recreating #inp-guess
    const guessInput = root.querySelector<HTMLInputElement>("#inp-guess")!;
    const counter = root.querySelector<HTMLElement>("#submitted-counter")!;
    expect(counter.textContent).toBe("הוגשו 0 מתוך 3 בוטים");

    room.submittedPlayerIds = ["bot_1"];
    inputView.patchRoom(room);
    expect(counter.textContent).toBe("הוגשו 1 מתוך 3 בוטים");
    expect(root.querySelector<HTMLInputElement>("#inp-guess")).toBe(guessInput);

    room.submittedPlayerIds = ["bot_1", "bot_3"];
    inputView.patchRoom(room);
    expect(counter.textContent).toBe("הוגשו 2 מתוך 3 בוטים");
    expect(chipsContainer.children.length).toBe(3);
    expect(root.querySelector<HTMLInputElement>("#inp-guess")).toBe(guessInput);

    // Pausing displays singular Hebrew copy addressed directly to the solo player
    room.isPaused = true;
    inputView.patchRoom(room);
    const pausedBanner = root.querySelector<HTMLElement>("#paused-banner")!;
    expect(pausedBanner.hidden).toBe(false);
    expect(pausedBanner.textContent).toContain("הסיבוב מושהה — לחץ/י על ״המשך סיבוב״ כדי להמשיך");
    expect(pausedBanner.textContent).not.toContain("לחצו");

    pauseBtn.click();
    extendBtn.click();
    expect(onTogglePause).toHaveBeenCalledTimes(1);
    expect(onExtendTimer).toHaveBeenCalledTimes(1);

    inputView.dispose();
  });

  it("wires soloMode through mountNamesisApp Solo Quick Play: hides early-finish, supports pause/+15s, and fast-forwards bots on submit", async () => {
    vi.useFakeTimers();
    const dispose = mountNamesisApp(root);

    root.querySelector<HTMLButtonElement>("#btn-solo-quick-play")!.click();
    root.querySelector<HTMLButtonElement>("#btn-start-game")!.click();
    await vi.advanceTimersByTimeAsync(3200);

    // No early-finish controls in Solo Quick Play
    expect(root.querySelector("#btn-finish-round-early")).toBeNull();
    expect(root.querySelector("#early-finish-confirm-bar")).toBeNull();

    // Only 3 bot chips and bot-only counter
    const chipsContainer = root.querySelector<HTMLElement>("#submission-status-chips")!;
    expect(chipsContainer.children.length).toBe(3);
    expect(root.querySelector("#submitted-counter")!.textContent).toBe("הוגשו 0 מתוך 3 בוטים");

    const guessInput = root.querySelector<HTMLInputElement>("#inp-guess")!;
    const pauseBtn = root.querySelector<HTMLButtonElement>("#btn-toggle-pause")!;
    const extendBtn = root.querySelector<HTMLButtonElement>("#btn-extend-timer")!;
    const pausedBanner = root.querySelector<HTMLElement>("#paused-banner")!;

    // Extend timer by +15s and pause without recreating #inp-guess
    guessInput.value = "עתליה";
    extendBtn.click();
    expect(Number(root.querySelector("#timer-seconds")!.textContent)).toBe(45);
    expect(root.querySelector<HTMLInputElement>("#inp-guess")).toBe(guessInput);

    pauseBtn.click();
    expect(pausedBanner.hidden).toBe(false);
    expect(pausedBanner.textContent).toContain("הסיבוב מושהה — לחץ/י על ״המשך סיבוב״ כדי להמשיך");
    expect(guessInput.disabled).toBe(true);

    // Resume and submit guess -> bots fast-forward to results screen
    pauseBtn.click();
    expect(pausedBanner.hidden).toBe(true);
    expect(guessInput.disabled).toBe(false);

    guessInput.dispatchEvent(new Event("input", { bubbles: true }));
    guessInput
      .closest("form")!
      .dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));

    await vi.advanceTimersByTimeAsync(450);

    expect(root.querySelector("#btn-next-round")).not.toBeNull();
    expect(root.textContent).not.toContain("לא הוגש שם");

    // Solo Results leaderboard must not render bot kick buttons
    expect(root.querySelectorAll("[data-kick-player-id]").length).toBe(0);

    dispose();
  });

  it("hides [data-kick-player-id] in createResultsScreen when soloMode is true and keeps kick buttons for Party hosts", () => {
    const room = createRoomState("SRES1", { hostPlays: true, roundsCount: 5 });
    room.phase = "results";
    room.round = 1;
    room.players["host_SRES1"] = makePlayer({
      id: "host_SRES1",
      nickname: "שחקן",
      isHost: true,
      score: 25,
    });
    room.players["bot_1"] = makePlayer({
      id: "bot_1",
      nickname: "תומר (בוט)",
      isBot: true,
      score: 120,
    });
    room.players["bot_2"] = makePlayer({
      id: "bot_2",
      nickname: "יעל (בוט)",
      isBot: true,
      score: 70,
    });
    room.roundResults[1] = [
      {
        playerId: "bot_1",
        nickname: "תומר (בוט)",
        submittedName: "זוהר",
        canonicalName: "זוהר",
        status: "valid",
        count: 10,
        rank: 1,
        basePoints: 100,
        rarityBonus: 20,
        points: 120,
        rarityTier: "legendary",
        rarityPct: 99,
        source: "local_db",
      },
      {
        playerId: "bot_2",
        nickname: "יעל (בוט)",
        submittedName: "נועם",
        canonicalName: "נועם",
        status: "valid",
        count: 100,
        rank: 2,
        basePoints: 70,
        rarityBonus: 0,
        points: 70,
        rarityTier: "rare",
        rarityPct: 80,
        source: "local_db",
      },
      {
        playerId: "host_SRES1",
        nickname: "שחקן",
        submittedName: "דוד",
        canonicalName: "דוד",
        status: "valid",
        count: 5000,
        rank: 3,
        basePoints: 25,
        rarityBonus: 0,
        points: 25,
        rarityTier: "mainstream",
        rarityPct: 20,
        source: "local_db",
      },
    ];

    const onKickSolo = vi.fn();
    const soloView = createResultsScreen(
      room,
      "host",
      "host_SRES1",
      new Map(),
      {
        onNextRound: vi.fn(),
        onPlayCue: vi.fn(),
        onKickPlayer: onKickSolo,
      },
      { soloMode: true },
    );
    root.replaceChildren(soloView.element);

    expect(root.querySelectorAll("[data-kick-player-id]").length).toBe(0);
    expect(root.textContent).toContain("תומר (בוט)");
    expect(root.textContent).toContain("יעל (בוט)");
    soloView.dispose();

    const onKickParty = vi.fn();
    const partyView = createResultsScreen(room, "host", "host_SRES1", new Map(), {
      onNextRound: vi.fn(),
      onPlayCue: vi.fn(),
      onKickPlayer: onKickParty,
    });
    root.replaceChildren(partyView.element);

    const partyKickButtons = root.querySelectorAll<HTMLButtonElement>("[data-kick-player-id]");
    expect(partyKickButtons.length).toBe(2);
    partyKickButtons[0]!.click();
    expect(onKickParty).toHaveBeenCalledTimes(1);
    partyView.dispose();
  });

  it("omits #btn-edit-guess and mid-round chip kick buttons in Solo createInputScreen and moves focus to locked heading", () => {
    const onSubmitGuess = vi.fn();
    const room = createRoomState("SEDIT", { hostPlays: true, roundDurationSec: 30 });
    room.phase = "input";
    room.round = 1;
    room.roundRemainingMs = 25_000;
    room.roundTotalDurationMs = 30_000;
    room.players["host_SEDIT"] = makePlayer({
      id: "host_SEDIT",
      nickname: "שחקן",
      isHost: true,
    });
    room.players["bot_1"] = makePlayer({
      id: "bot_1",
      nickname: "תומר (בוט)",
      isBot: true,
    });

    const inputView = createInputScreen(
      room,
      "host",
      "host_SEDIT",
      {
        onSubmitGuess,
        onFinishRoundEarly: vi.fn(),
        onKickPlayer: vi.fn(),
      },
      { soloMode: true },
    );
    root.replaceChildren(inputView.element);

    // Mid-round bot chips in Solo mode must not expose kick buttons
    expect(root.querySelectorAll("#submission-status-chips [data-kick-player-id]").length).toBe(0);

    // Submitting a guess in Solo mode still succeeds and renders locked card without #btn-edit-guess
    const input = root.querySelector<HTMLInputElement>("#inp-guess")!;
    expect(input.disabled).toBe(false);
    input.focus();
    input.value = "עתליה";
    input.closest("form")!.dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));

    expect(onSubmitGuess).toHaveBeenCalledTimes(1);
    expect(onSubmitGuess).toHaveBeenLastCalledWith("עתליה");
    expect(root.querySelector("#btn-edit-guess")).toBeNull();
    expect(root.querySelector("#guess-card-slot button")).toBeNull();

    const lockedHeading = root.querySelector<HTMLElement>('#guess-card-slot h2[tabindex="-1"]');
    expect(lockedHeading).not.toBeNull();
    expect(document.activeElement).toBe(lockedHeading);

    inputView.dispose();
  });

  it("allows removing bots in Solo Lobby before match start while hiding kick controls during Solo input and results", () => {
    const dispose = mountNamesisApp(root);

    root.querySelector<HTMLButtonElement>("#btn-solo-quick-play")!.click();

    const lobbyKickButtonsBefore = root.querySelectorAll<HTMLButtonElement>(
      '#player-list button[data-kick-btn="true"]',
    );
    expect(lobbyKickButtonsBefore.length).toBeGreaterThan(0);

    lobbyKickButtonsBefore[0]!.click();

    const lobbyKickButtonsAfter = root.querySelectorAll<HTMLButtonElement>(
      '#player-list button[data-kick-btn="true"]',
    );
    expect(lobbyKickButtonsAfter.length).toBe(lobbyKickButtonsBefore.length - 1);

    dispose();
  });

  it("announces reconnect progress politely and offline/room-closed transitions assertively inside #overlay-host-reconnecting without duplicating initial open", () => {
    const dispose = mountNamesisApp(root);
    const modalRoot = root.querySelector<HTMLElement>("#modal-root")!;

    const overlay = createHostReconnectingOverlay(modalRoot, {
      onReturnHome: vi.fn(),
      onRetry: vi.fn(),
      initialState: { status: "reconnecting", attempt: 1, maxAttempts: 5 },
    });

    const dialog = root.querySelector<HTMLDialogElement>("#overlay-host-reconnecting")!;
    const dialogAnnouncer = dialog.querySelector<HTMLElement>(
      '[data-namesis-announcer-scope="dialog"]',
    )!;
    expect(dialogAnnouncer).not.toBeNull();

    const getRegionText = (politeness: "polite" | "assertive"): string =>
      Array.from(
        dialogAnnouncer.querySelectorAll<HTMLElement>(`[data-namesis-live-region="${politeness}"]`),
      )
        .map((n) => n.textContent ?? "")
        .join("");

    // Initial open relies on alertdialog semantics and must not duplicate into the live region
    expect(getRegionText("polite")).toBe("");
    expect(getRegionText("assertive")).toBe("");

    // Retry attempt update announces politely
    overlay.update({ status: "reconnecting", attempt: 2, maxAttempts: 5 });
    expect(getRegionText("polite")).toContain("ניסיון 2 מתוך 5");
    expect(getRegionText("assertive")).toBe("");

    // Offline transition announces assertively
    overlay.update({ status: "offline" });
    expect(getRegionText("assertive")).toContain("החיבור למארח אבד");

    // Room-closed transition announces assertively
    overlay.update({ status: "offline", reason: "room_closed" });
    expect(getRegionText("assertive")).toContain("החדר נסגר");

    overlay.close();
    dispose();
  });

  it("routes input finalizing, pause/resume/+15s, and concise submission deltas through the shared announcer without hidden or bulk-list live regions", () => {
    const dispose = mountNamesisApp(root);
    const rootAnnouncer = root.querySelector<HTMLElement>('[data-namesis-announcer-scope="root"]')!;
    const getPoliteText = (): string =>
      Array.from(rootAnnouncer.querySelectorAll<HTMLElement>('[data-namesis-live-region="polite"]'))
        .map((n) => n.textContent ?? "")
        .join("");

    const room = createRoomState("INP42", { hostPlays: true, roundDurationSec: 30 });
    room.phase = "input";
    room.round = 1;
    room.roundTotalDurationMs = 30_000;
    room.roundRemainingMs = 25_000;
    room.players["p1"] = makePlayer({ id: "p1", nickname: "נועה", isHost: true });
    room.players["p2"] = makePlayer({ id: "p2", nickname: "אדם" });

    const inputView = createInputScreen(room, "host", "p1", {
      onSubmitGuess: vi.fn(),
      onFinishRoundEarly: vi.fn(),
      onKickPlayer: vi.fn(),
      onTogglePause: vi.fn(),
      onExtendTimer: vi.fn(),
    });
    root.querySelector("#main-content")!.replaceChildren(inputView.element);

    // Retired #round-control-sr-status and removed aria-live from hidden banners & bulk chips container
    expect(inputView.element.querySelector("#round-control-sr-status")).toBeNull();
    expect(inputView.element.querySelector("#paused-banner")?.getAttribute("aria-live")).toBeNull();
    expect(
      inputView.element.querySelector("#finalizing-banner")?.getAttribute("aria-live"),
    ).toBeNull();
    expect(
      inputView.element.querySelector("#submission-status-chips")?.getAttribute("aria-live"),
    ).toBeNull();

    // Concise submission delta (does not re-read full player roster)
    room.submittedPlayerIds = ["p2"];
    inputView.patchRoom(room);
    expect(getPoliteText()).toBe("הוגשו 1 מתוך 2 שחקנים");

    // Pause and resume
    room.isPaused = true;
    inputView.patchRoom(room);
    expect(getPoliteText()).toBe("הסיבוב הושהה");

    room.isPaused = false;
    inputView.patchRoom(room);
    expect(getPoliteText()).toBe("הסיבוב חודש");

    // +15s timer extension
    room.roundTotalDurationMs = 45_000;
    inputView.patchRoom(room);
    expect(getPoliteText()).toBe("נוספו 15 שניות לסיבוב");

    // Finalizing transition announces once
    room.phase = "finalizing";
    room.isFinalizingRound = true;
    inputView.patchRoom(room);
    expect(getPoliteText()).toBe("בודק שמות במאגר הלמ״ס ומחשב נקודות...");

    inputView.dispose();
    dispose();
  });

  it("announces #winner-insights-card loading, loaded, empty, and error states via shared announcer without nested live regions", async () => {
    const dispose = mountNamesisApp(root);
    const rootAnnouncer = root.querySelector<HTMLElement>('[data-namesis-announcer-scope="root"]')!;
    const getRegionText = (politeness: "polite" | "assertive"): string =>
      Array.from(
        rootAnnouncer.querySelectorAll<HTMLElement>(`[data-namesis-live-region="${politeness}"]`),
      )
        .map((n) => n.textContent ?? "")
        .join("");

    let resolveFirst!: (val: NameInsights | null) => void;
    let resolveSecond!: (val: NameInsights | null) => void;
    let rejectThird!: (err: Error) => void;

    const loader = vi.fn((name: string) => {
      if (name === "תמר") {
        return new Promise<NameInsights | null>((res) => {
          resolveFirst = res;
        });
      }
      if (name === "זוהר") {
        return new Promise<NameInsights | null>((res) => {
          resolveSecond = res;
        });
      }
      return new Promise<NameInsights | null>((_res, rej) => {
        rejectThird = rej;
      });
    });

    const card = createNameInsightsCard({
      candidates: [
        { name: "תמר", playerNames: ["נועה"], isWinner: true },
        { name: "זוהר", playerNames: ["אדם"], isWinner: true },
        { name: "ירדן", playerNames: ["דנה"], isWinner: true },
      ],
      loader,
    });
    root.querySelector("#main-content")!.replaceChildren(card.element);

    // No aria-live on the interactive section; loading skeleton exposes role="status" and aria-busy="true" without redundant aria-label
    expect(card.element.getAttribute("aria-live")).toBeNull();
    expect(card.element.querySelector('[role="alert"], [aria-live]')).toBeNull();
    const loadingStatus = card.element.querySelector<HTMLElement>("[data-insights-skeleton]");
    expect(loadingStatus?.getAttribute("role")).toBe("status");
    expect(loadingStatus?.getAttribute("aria-busy")).toBe("true");
    expect(loadingStatus?.hasAttribute("aria-label")).toBe(false);
    expect(getRegionText("polite")).toContain("טוען נתוני למ״ס עבור תמר");

    resolveFirst({
      name: "תמר",
      total: 1200,
      gender: { male: 10, female: 1190 },
      sectors: { jewish: 1200, muslim: 0, christian: 0, druze: 0 },
      peakYear: 2018,
      peakYearCount: 80,
      decades: [],
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(getRegionText("polite")).toContain("נטענו נתוני למ״ס עבור תמר");

    // Switch to empty candidate
    const buttons = Array.from(card.element.querySelectorAll<HTMLButtonElement>("button"));
    buttons[1]!.click();
    expect(getRegionText("polite")).toContain("טוען נתוני למ״ס עבור זוהר");
    resolveSecond(null);
    await Promise.resolve();
    await Promise.resolve();
    expect(card.element.querySelector('[role="status"], [role="alert"], [aria-live]')).toBeNull();
    expect(getRegionText("polite")).toContain("אין נתוני למ״ס זמינים עבור זוהר");

    // Switch to error candidate -> assertive alert
    buttons[2]!.click();
    rejectThird(new Error("network failure"));
    await Promise.resolve();
    await Promise.resolve();
    expect(card.element.querySelector('[role="status"], [role="alert"], [aria-live]')).toBeNull();
    expect(getRegionText("assertive")).toContain("לא הצלחנו לטעון את נתוני הלמ״ס עבור ירדן");

    card.dispose();
    dispose();
  });

  it("removes aria-live from lobby #player-list and announces concise membership deltas on join and leave", () => {
    const dispose = mountNamesisApp(root);
    const rootAnnouncer = root.querySelector<HTMLElement>('[data-namesis-announcer-scope="root"]')!;
    const getPoliteText = (): string =>
      Array.from(rootAnnouncer.querySelectorAll<HTMLElement>('[data-namesis-live-region="polite"]'))
        .map((n) => n.textContent ?? "")
        .join("");

    const room = createRoomState("LOB42", { hostPlays: true });
    room.players["p1"] = makePlayer({ id: "p1", nickname: "יעל", isHost: true });

    const lobby = createLobbyScreen(room, "host", "p1", "ready", "https://namesis.app", "יעל", {
      onUpdateSettings: vi.fn(),
      onToggleHostPlays: vi.fn(),
      onHostNicknameChange: vi.fn(),
      onUpdateAvatar: vi.fn(),
      onAddBot: vi.fn(),
      onKickPlayer: vi.fn(),
      onStartGame: vi.fn(),
      onNotify: vi.fn(),
    });
    root.querySelector("#main-content")!.replaceChildren(lobby.element);

    const playerList = lobby.element.querySelector("#player-list")!;
    expect(playerList.getAttribute("aria-live")).toBeNull();
    expect(getPoliteText()).toBe("");

    // Player joins
    room.players["p2"] = makePlayer({ id: "p2", nickname: "אורי" });
    lobby.patch(room, "ready");
    expect(getPoliteText()).toBe("אורי הצטרף/ה לחדר (2 שחקנים)");

    // Player leaves
    delete room.players["p2"];
    lobby.patch(room, "ready");
    expect(getPoliteText()).toBe("אורי עזב/ה את החדר (שחקן אחד)");

    lobby.dispose();
    dispose();
  });
});

describe("Deferred session and URL persistence until JOIN_ACK", () => {
  let root: HTMLElement;

  beforeEach(() => {
    root = document.createElement("div");
    document.body.replaceChildren(root);
    localStorage.clear();
    sessionStorage.clear();
    window.history.replaceState({}, "", "/");
  });

  afterEach(() => {
    vi.useRealTimers();
    localStorage.clear();
    sessionStorage.clear();
    window.history.replaceState({}, "", "/");
  });

  const makeMockClientTransport = () => ({
    get status() {
      return "connecting" as const;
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
  });

  it("defers player session and URL persistence until JOIN_ACK accepted, keeping localStorage and URL clean on timeout", () => {
    vi.useFakeTimers();
    const clientMock = vi.mocked(createClientTransport);
    clientMock.mockClear();
    clientMock.mockImplementationOnce(() => makeMockClientTransport());

    const dispose = mountNamesisApp(root);

    const codeInput = root.querySelector<HTMLInputElement>("#inp-room")!;
    const nickInput = root.querySelector<HTMLInputElement>("#inp-nick")!;
    const joinForm = codeInput.closest("form")!;
    codeInput.value = "NOPE1";
    nickInput.value = "דני";
    joinForm.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));

    // Before JOIN_ACK, neither session nor ?room= URL is persisted
    expect(clientMock).toHaveBeenCalledTimes(1);
    expect(loadPlayerSession()).toBeNull();
    expect(window.location.search).toBe("");

    // After JOIN_TIMEOUT_MS (18,000 ms), error is shown and storage/URL remain untouched
    vi.advanceTimersByTime(18_000);
    expect(loadPlayerSession()).toBeNull();
    expect(window.location.search).toBe("");
    const errorBanner = root.querySelector<HTMLElement>("#home-error-banner");
    expect(errorBanner?.hidden).toBe(false);
    expect(errorBanner?.textContent).toContain("לא הצלחנו להתחבר לחדר");
    dispose();

    // Reloading on `/` neither auto-rejoins nor shows a phantom #resume-session-banner
    clientMock.mockClear();
    const disposeReload = mountNamesisApp(root);
    expect(clientMock).not.toHaveBeenCalled();
    expect(root.querySelector("#resume-session-banner")).toBeNull();
    disposeReload();
  });

  it("preserves an existing active SavedPlayerSession and URL when a new join fails via transport error or host rejection", () => {
    const clientMock = vi.mocked(createClientTransport);
    clientMock.mockClear();

    const activeToken = "b".repeat(64);
    const savedAt = Date.now();
    savePlayerSession({
      roomCode: "LIVE1",
      playerId: "p_live_1",
      nickname: "נועה",
      reconnectToken: activeToken,
      savedAt,
    });

    type ClientCbs = Parameters<typeof createClientTransport>[0];
    let capturedCbs: ClientCbs | null = null;
    const captureOnce = () => {
      clientMock.mockImplementationOnce((cbs) => {
        capturedCbs = cbs;
        return makeMockClientTransport();
      });
    };

    const dispose = mountNamesisApp(root);
    expect(root.querySelector("#resume-session-banner")).not.toBeNull();

    const codeInput = root.querySelector<HTMLInputElement>("#inp-room")!;
    const nickInput = root.querySelector<HTMLInputElement>("#inp-nick")!;
    const joinForm = codeInput.closest("form")!;

    // 1. Mistype another room code and fail via transport onError
    captureOnce();
    codeInput.value = "TYPO1";
    nickInput.value = "נועה";
    joinForm.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));

    expect(loadPlayerSession()?.roomCode).toBe("LIVE1");
    expect(loadPlayerSession()?.reconnectToken).toBe(activeToken);
    expect(window.location.search).toBe("");

    capturedCbs!.onError("PEER_UNAVAILABLE", "החדר לא זמין");
    expect(loadPlayerSession()?.roomCode).toBe("LIVE1");
    expect(loadPlayerSession()?.playerId).toBe("p_live_1");
    expect(loadPlayerSession()?.reconnectToken).toBe(activeToken);
    expect(window.location.search).toBe("");
    expect(root.querySelector("#resume-session-banner")).not.toBeNull();

    // 2. Mistype another room code and fail via host JOIN_ACK rejection
    captureOnce();
    codeInput.value = "TYPO2";
    joinForm.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    capturedCbs!.onJoinAck({
      type: "JOIN_ACK",
      accepted: false,
      playerId: "p_temp",
      reason: "החדר מלא",
    });

    expect(loadPlayerSession()?.roomCode).toBe("LIVE1");
    expect(loadPlayerSession()?.playerId).toBe("p_live_1");
    expect(loadPlayerSession()?.reconnectToken).toBe(activeToken);
    expect(window.location.search).toBe("");
    expect(root.querySelector("#resume-session-banner")).not.toBeNull();

    dispose();
  });

  it("clears stale session, URL, deep-link state, and #resume-session-banner on rejected rejoin and does not auto-rejoin without a valid reconnectToken", () => {
    const clientMock = vi.mocked(createClientTransport);
    clientMock.mockClear();

    type ClientCbs = Parameters<typeof createClientTransport>[0];
    let capturedCbs: ClientCbs | null = null;
    const captureOnce = () => {
      clientMock.mockImplementationOnce((cbs) => {
        capturedCbs = cbs;
        return makeMockClientTransport();
      });
    };

    // 1. Rejected rejoin from #resume-session-banner clears storage and hides the banner immediately
    const expiredToken = "c".repeat(64);
    savePlayerSession({
      roomCode: "OLD01",
      playerId: "p_old_1",
      nickname: "איתמר",
      reconnectToken: expiredToken,
      savedAt: Date.now(),
    });
    const dispose1 = mountNamesisApp(root);
    const resumeBtn = root.querySelector<HTMLButtonElement>("#btn-resume-session")!;
    expect(resumeBtn).not.toBeNull();
    captureOnce();
    resumeBtn.focus();
    resumeBtn.click();

    capturedCbs!.onJoinAck({
      type: "JOIN_ACK",
      accepted: false,
      playerId: "p_old_1",
      reason: "החדר כבר נסגר",
    });

    expect(loadPlayerSession()).toBeNull();
    expect(window.location.search).toBe("");
    expect(root.querySelector("#resume-session-banner")).toBeNull();
    expect(root.querySelector<HTMLElement>("#home-error-banner")?.textContent).toContain(
      "החדר כבר נסגר",
    );
    dispose1();

    // 2. Rejected auto-rejoin from ?room=OLD02 clears storage, URL, and stale deep-link UI
    savePlayerSession({
      roomCode: "OLD02",
      playerId: "p_old_2",
      nickname: "שירה",
      reconnectToken: expiredToken,
      savedAt: Date.now(),
    });
    window.history.replaceState({}, "", "/?room=OLD02");

    captureOnce();
    const dispose2 = mountNamesisApp(root);
    expect(clientMock).toHaveBeenCalledTimes(2);
    capturedCbs!.onJoinAck({
      type: "JOIN_ACK",
      accepted: false,
      playerId: "p_old_2",
      reason: "פג תוקף החיבור לחדר",
    });

    expect(loadPlayerSession()).toBeNull();
    expect(window.location.search).toBe("");
    expect(root.querySelector<HTMLInputElement>("#inp-room")?.closest(".hidden")).toBeNull();
    dispose2();

    // Reloading after rejected auto-rejoin opens Home cleanly without retrying
    clientMock.mockClear();
    const disposeAfterReject = mountNamesisApp(root);
    expect(clientMock).not.toHaveBeenCalled();
    expect(root.querySelector("#resume-session-banner")).toBeNull();
    disposeAfterReject();

    // 3. Unconfirmed saved session without reconnectToken must NOT trigger auto-rejoin on mount
    savePlayerSession({
      roomCode: "UNCF1",
      playerId: "p_uncf_1",
      nickname: "תמר",
      savedAt: Date.now(),
    });
    window.history.replaceState({}, "", "/?room=UNCF1");

    const dispose3 = mountNamesisApp(root);
    expect(clientMock).not.toHaveBeenCalled();
    dispose3();

    // 4. Successful JOIN_ACK persists confirmed session + ?room=CODE and auto-rejoins on reload
    clearPlayerSession();
    window.history.replaceState({}, "", "/");
    const confirmedToken = "d".repeat(64);

    const dispose4 = mountNamesisApp(root);
    const codeInput = root.querySelector<HTMLInputElement>("#inp-room")!;
    const nickInput = root.querySelector<HTMLInputElement>("#inp-nick")!;
    const joinForm = codeInput.closest("form")!;
    captureOnce();
    codeInput.value = "GOOD1";
    nickInput.value = "אור";
    joinForm.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));

    expect(loadPlayerSession()).toBeNull();
    expect(window.location.search).toBe("");

    const lobbyRoom = createRoomState("GOOD1", { hostPlays: false });
    lobbyRoom.players["p_good_1"] = makePlayer({ id: "p_good_1", nickname: "אור 2" });
    capturedCbs!.onJoinAck({
      type: "JOIN_ACK",
      accepted: true,
      playerId: "p_good_1",
      assignedNickname: "אור 2",
      reconnectToken: confirmedToken,
      room: lobbyRoom,
    });

    const persisted = loadPlayerSession();
    expect(persisted?.roomCode).toBe("GOOD1");
    expect(persisted?.playerId).toBe("p_good_1");
    expect(persisted?.nickname).toBe("אור 2");
    expect(persisted?.reconnectToken).toBe(confirmedToken);
    expect(window.location.search).toBe("?room=GOOD1");
    dispose4();

    // Refreshing the tab auto-rejoins using the confirmed reconnectToken
    clientMock.mockClear();
    captureOnce();
    const dispose5 = mountNamesisApp(root);
    expect(clientMock).toHaveBeenCalledTimes(1);
    const transportInstance = clientMock.mock.results[0]?.value as {
      connect: ReturnType<typeof vi.fn>;
    };
    expect(transportInstance.connect).toHaveBeenCalledWith(
      "GOOD1",
      "p_good_1",
      "אור 2",
      true,
      confirmedToken,
      expect.objectContaining({
        emoji: expect.any(String),
        color: expect.any(String),
      }),
    );

    dispose5();
  });
});

describe("Cancel edit action & confirmed guess state", () => {
  let root: HTMLElement;

  beforeEach(() => {
    window.history.replaceState({}, "", "/");
    localStorage.clear();
    sessionStorage.clear();
    soundPlaySpy.mockClear();
    root = document.createElement("div");
    document.body.appendChild(root);
  });

  afterEach(() => {
    root.remove();
    vi.useRealTimers();
    window.history.replaceState({}, "", "/");
    localStorage.clear();
    sessionStorage.clear();
  });

  it("shows locked-guess indicator and cancels edit back to the locked card via #btn-cancel-edit and Escape", () => {
    const onSubmitGuess = vi.fn(() => true);
    const room = createRoomState("CNCL1", { hostPlays: true, roundDurationSec: 30 });
    room.phase = "input";
    room.roundRemainingMs = 25000;
    room.players["p1"] = makePlayer({ id: "p1", nickname: "אני", isHost: true });
    room.players["p2"] = makePlayer({ id: "p2", nickname: "יעל" });

    const inputView = createInputScreen(room, "host", "p1", {
      onSubmitGuess,
      onFinishRoundEarly: vi.fn(),
      onKickPlayer: vi.fn(),
    });
    root.appendChild(inputView.element);

    // Initial first-time submission form has no cancel button or locked-guess indicator
    expect(root.querySelector("#btn-cancel-edit")).toBeNull();
    expect(root.querySelector("#locked-guess-indicator")).toBeNull();

    const firstInput = root.querySelector<HTMLInputElement>("#inp-guess")!;
    firstInput.value = "דוד";
    firstInput
      .closest("form")!
      .dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));
    expect(onSubmitGuess).toHaveBeenCalledTimes(1);

    // Open edit mode -> locked-guess indicator and #btn-cancel-edit appear
    root.querySelector<HTMLButtonElement>("#btn-edit-guess")!.click();
    const editInput = root.querySelector<HTMLInputElement>("#inp-guess")!;
    const lockedIndicator = root.querySelector<HTMLElement>("#locked-guess-indicator");
    const cancelBtn = root.querySelector<HTMLButtonElement>("#btn-cancel-edit");

    expect(lockedIndicator?.textContent).toContain("הניחוש השמור כרגע: דוד");
    expect(cancelBtn).not.toBeNull();
    expect(cancelBtn?.disabled).toBe(false);

    // Type an unsubmitted draft, then click #btn-cancel-edit -> returns to locked card with "דוד"
    editInput.value = "עתליה";
    editInput.dispatchEvent(new Event("input", { bubbles: true }));
    cancelBtn!.click();

    expect(onSubmitGuess).toHaveBeenCalledTimes(1);
    expect(root.querySelector("#inp-guess")).toBeNull();
    expect(root.textContent).toContain("דוד");
    expect(root.textContent).not.toContain("עתליה");

    // Reopen edit mode -> Escape returns to locked card with "דוד"
    root.querySelector<HTMLButtonElement>("#btn-edit-guess")!.click();
    const editInput2 = root.querySelector<HTMLInputElement>("#inp-guess")!;
    editInput2.value = "נועם";
    editInput2.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    );

    expect(onSubmitGuess).toHaveBeenCalledTimes(1);
    expect(root.querySelector("#inp-guess")).toBeNull();
    expect(root.textContent).toContain("דוד");
    expect(root.textContent).not.toContain("נועם");
  });

  it("preserves confirmedGuessText after failed and timed-out remote edit deliveries", async () => {
    vi.useFakeTimers();

    let resolveFail!: (ok: boolean) => void;
    const onSubmitGuess = vi
      .fn<(guess: string) => Promise<boolean>>()
      .mockResolvedValueOnce(true)
      .mockImplementationOnce(
        () =>
          new Promise<boolean>((resolve) => {
            resolveFail = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<boolean>(() => {
            // Never resolves -> triggers send timeout
          }),
      );

    const room = createRoomState("CNCL2", { hostPlays: false, roundDurationSec: 30 });
    room.phase = "input";
    room.round = 1;
    room.roundRemainingMs = 25000;
    room.players["p_guest"] = makePlayer({ id: "p_guest", nickname: "יעל" });

    const inputView = createInputScreen(room, "player", "p_guest", {
      onSubmitGuess,
      onFinishRoundEarly: vi.fn(),
      onKickPlayer: vi.fn(),
    });
    root.appendChild(inputView.element);

    // 1. Initial confirmed submission: "דוד"
    const initialInput = root.querySelector<HTMLInputElement>("#inp-guess")!;
    initialInput.value = "דוד";
    initialInput
      .closest("form")!
      .dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));
    await Promise.resolve();
    await Promise.resolve();
    expect(root.querySelector("#inp-guess")).toBeNull();
    expect(root.textContent).toContain("דוד");

    // 2. Open edit mode, submit "עתליה", delivery fails -> confirmed guess remains "דוד"
    root.querySelector<HTMLButtonElement>("#btn-edit-guess")!.click();
    const editInput = root.querySelector<HTMLInputElement>("#inp-guess")!;
    const cancelBtn = root.querySelector<HTMLButtonElement>("#btn-cancel-edit")!;
    const form = editInput.closest("form")!;

    editInput.value = "עתליה";
    form.dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));

    // While sending, cancel button is disabled
    expect(cancelBtn.disabled).toBe(true);

    resolveFail(false);
    await Promise.resolve();
    await Promise.resolve();

    expect(cancelBtn.disabled).toBe(false);
    expect(root.querySelector("#locked-guess-indicator")?.textContent).toContain("דוד");
    expect(root.querySelector<HTMLElement>("#submit-error-msg")?.hidden).toBe(false);

    // 3. Submit "נועם", delivery times out -> confirmed guess still remains "דוד"
    editInput.value = "נועם";
    form.dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));
    expect(cancelBtn.disabled).toBe(true);

    await vi.advanceTimersByTimeAsync(8_100);
    expect(cancelBtn.disabled).toBe(false);
    expect(root.querySelector("#locked-guess-indicator")?.textContent).toContain("דוד");
    expect(root.querySelector<HTMLElement>("#submit-error-msg")?.hidden).toBe(false);

    // 4. Cancel edit -> restores locked card showing confirmed "דוד" (not "נועם")
    cancelBtn.click();
    expect(root.querySelector("#inp-guess")).toBeNull();
    expect(root.textContent).toContain("דוד");
    expect(root.textContent).not.toContain("נועם");

    inputView.dispose();
  });

  it("shows locked-guess indicator and keeps #btn-cancel-edit enabled during host pause, but disables it on finalizing", () => {
    const onSubmitGuess = vi.fn(() => true);
    const room = createRoomState("CNCL3", { hostPlays: false, roundDurationSec: 30 });
    room.phase = "input";
    room.round = 1;
    room.roundRemainingMs = 20000;
    room.players["p1"] = makePlayer({ id: "p1", nickname: "יעל" });
    room.submittedPlayerIds = ["p1"];
    room.submissions[1] = {
      p1: { playerId: "p1", rawName: "דוד", normalizedName: "דוד", submittedAt: Date.now() },
    };

    const inputView = createInputScreen(room, "player", "p1", {
      onSubmitGuess,
      onFinishRoundEarly: vi.fn(),
      onKickPlayer: vi.fn(),
    });
    root.appendChild(inputView.element);

    // Enter edit mode
    root.querySelector<HTMLButtonElement>("#btn-edit-guess")!.click();
    const editInput = root.querySelector<HTMLInputElement>("#inp-guess")!;
    const submitBtn = root.querySelector<HTMLButtonElement>("#btn-submit-guess")!;
    const cancelBtn = root.querySelector<HTMLButtonElement>("#btn-cancel-edit")!;
    editInput.value = "עתליה";

    // Host pauses round mid-edit
    room.isPaused = true;
    inputView.patchRoom(room);

    expect(root.querySelector("#inp-guess")).toBe(editInput);
    expect(editInput.disabled).toBe(true);
    expect(submitBtn.disabled).toBe(true);
    expect(root.querySelector("#locked-guess-indicator")?.textContent).toContain(
      "הניחוש השמור כרגע: דוד",
    );
    expect(cancelBtn.disabled).toBe(false);

    // Clicking cancel while paused returns to the locked card showing "דוד" with edit disabled
    cancelBtn.click();
    expect(root.querySelector("#inp-guess")).toBeNull();
    expect(root.textContent).toContain("דוד");
    expect(root.querySelector<HTMLButtonElement>("#btn-edit-guess")?.disabled).toBe(true);

    // Unpause, reopen edit mode, then enter finalizing -> #btn-cancel-edit is disabled
    room.isPaused = false;
    inputView.patchRoom(room);
    root.querySelector<HTMLButtonElement>("#btn-edit-guess")!.click();
    const cancelBtnBeforeFinalize = root.querySelector<HTMLButtonElement>("#btn-cancel-edit")!;
    expect(cancelBtnBeforeFinalize.disabled).toBe(false);

    room.phase = "finalizing";
    room.roundRemainingMs = 0;
    inputView.patchRoom(room);
    expect(cancelBtnBeforeFinalize.disabled).toBe(true);
    cancelBtnBeforeFinalize.click();
    expect(root.querySelector("#inp-guess")).not.toBeNull();
  });

  it("app integration: plays submit audio cue on each confirmed remote guess edit in the same round", async () => {
    type ClientCbs = Parameters<typeof createClientTransport>[0];
    let capturedCallbacks: ClientCbs | null = null;

    const submitGuessMock = vi
      .fn<(round: number, guess: string) => Promise<boolean>>()
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);

    vi.mocked(createClientTransport).mockImplementationOnce((cbs) => {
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
        submitGuess: submitGuessMock,
        leave: vi.fn(),
        dispose: vi.fn(),
      };
    });

    const cleanup = mountNamesisApp(root);

    const codeInput = root.querySelector<HTMLInputElement>("#inp-room")!;
    const nickInput = root.querySelector<HTMLInputElement>("#inp-nick")!;
    codeInput.value = "AUD11";
    nickInput.value = "יעל";
    codeInput
      .closest("form")!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));

    const inputRoom = createRoomState("AUD11", { hostPlays: false, roundDurationSec: 30 });
    inputRoom.phase = "input";
    inputRoom.round = 1;
    inputRoom.roundRemainingMs = 30000;
    inputRoom.players["p_yael"] = makePlayer({ id: "p_yael", nickname: "יעל" });

    capturedCallbacks!.onJoinAck({
      type: "JOIN_ACK",
      playerId: "p_yael",
      accepted: true,
      assignedNickname: "יעל",
      room: inputRoom,
    });
    soundPlaySpy.mockClear();

    // 1. First confirmed submission -> plays submit audio once
    const firstInput = root.querySelector<HTMLInputElement>("#inp-guess")!;
    firstInput.value = "דוד";
    firstInput
      .closest("form")!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(soundPlaySpy.mock.calls.filter(([cue]) => cue === "submit")).toHaveLength(1);

    // 2. Edit and submit -> delivery fails -> does NOT play submit audio
    root.querySelector<HTMLButtonElement>("#btn-edit-guess")!.click();
    const editInput = root.querySelector<HTMLInputElement>("#inp-guess")!;
    editInput.value = "עתליה";
    editInput
      .closest("form")!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(soundPlaySpy.mock.calls.filter(([cue]) => cue === "submit")).toHaveLength(1);
    expect(root.querySelector("#locked-guess-indicator")?.textContent).toContain("דוד");

    // 3. Retry edit -> delivery succeeds -> plays submit audio a second time
    editInput
      .closest("form")!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(submitGuessMock).toHaveBeenCalledTimes(3);
    expect(root.querySelector("#inp-guess")).toBeNull();
    expect(root.textContent).toContain("עתליה");
    expect(soundPlaySpy.mock.calls.filter(([cue]) => cue === "submit")).toHaveLength(2);

    cleanup();
  });
});

describe("WCAG 2.2 SC 2.4.2 Document Title Sync", () => {
  let root: HTMLDivElement;

  beforeEach(() => {
    root = document.createElement("div");
    document.body.appendChild(root);
    window.history.replaceState({}, "", "/");
    localStorage.clear();
    sessionStorage.clear();
    document.title = "Namesis — משחק השמות הנדירים | משחק מסיבות בזמן אמת";
  });

  afterEach(() => {
    root.remove();
    vi.useRealTimers();
    window.history.replaceState({}, "", "/");
    localStorage.clear();
    sessionStorage.clear();
  });

  it("formats descriptive Hebrew titles for home and all RoundPhase values", () => {
    const homeTitle = "Namesis — משחק השמות הנדירים | משחק מסיבות בזמן אמת";

    expect(formatDocumentTitle({ screen: "home" })).toBe(homeTitle);
    expect(formatDocumentTitle({ screen: "home", phase: "lobby", round: 1, roundsCount: 5 })).toBe(
      homeTitle,
    );
    expect(formatDocumentTitle({ screen: "room", phase: null })).toBe(homeTitle);

    expect(formatDocumentTitle({ screen: "room", phase: "lobby", isSoloSession: false })).toBe(
      "לובי המשחק — Namesis",
    );
    expect(formatDocumentTitle({ screen: "room", phase: "lobby", isSoloSession: true })).toBe(
      "משחק יחיד — Namesis",
    );

    expect(
      formatDocumentTitle({ screen: "room", phase: "countdown", round: 2, roundsCount: 5 }),
    ).toBe("ספירה לאחור • סיבוב 2 מתוך 5 — Namesis");
    expect(
      formatDocumentTitle({ screen: "room", phase: "countdown", round: 0, roundsCount: 5 }),
    ).toBe("ספירה לאחור — Namesis");

    expect(formatDocumentTitle({ screen: "room", phase: "input", round: 2, roundsCount: 5 })).toBe(
      "סיבוב 2 מתוך 5 — Namesis",
    );
    expect(
      formatDocumentTitle({ screen: "room", phase: "finalizing", round: 2, roundsCount: 5 }),
    ).toBe("סיבוב 2 מתוך 5 — Namesis");
    expect(formatDocumentTitle({ screen: "room", phase: "input", round: 0, roundsCount: 5 })).toBe(
      "בחירת שם — Namesis",
    );
    expect(formatDocumentTitle({ screen: "room", phase: "input", round: 3 })).toBe(
      "סיבוב 3 — Namesis",
    );

    expect(
      formatDocumentTitle({ screen: "room", phase: "results", round: 2, roundsCount: 5 }),
    ).toBe("תוצאות סיבוב 2 מתוך 5 — Namesis");
    expect(
      formatDocumentTitle({ screen: "room", phase: "results", round: -1, roundsCount: 5 }),
    ).toBe("תוצאות הסיבוב — Namesis");

    expect(formatDocumentTitle({ screen: "room", phase: "podium", round: 5, roundsCount: 5 })).toBe(
      "פודיום המנצחים — Namesis",
    );
  });

  it("updates document.title across mountNamesisApp transitions from home through podium and back to home", async () => {
    vi.useFakeTimers();
    document.title = "stale-title";

    const dispose = mountNamesisApp(root);
    expect(document.title).toBe("Namesis — משחק השמות הנדירים | משחק מסיבות בזמן אמת");

    // Solo Quick Play -> solo lobby
    root.querySelector<HTMLButtonElement>("#btn-solo-quick-play")?.click();
    expect(document.title).toBe("משחק יחיד — Namesis");

    // Switch to party lobby
    root.querySelector<HTMLButtonElement>("#btn-switch-to-party")?.click();
    expect(document.title).toBe("לובי המשחק — Namesis");

    // Configure 3 rounds and 20s timer for a quick full-match walkthrough
    const threeRoundsInput = root.querySelector<HTMLInputElement>(
      'input[name="lobby-rounds"][value="3"]',
    );
    expect(threeRoundsInput).not.toBeNull();
    threeRoundsInput?.click();
    root.querySelector<HTMLInputElement>('input[name="lobby-timer"][value="20"]')?.click();

    root.querySelector<HTMLButtonElement>("#btn-add-3-bots")?.click();

    // Play all 3 rounds: countdown -> input -> results -> next round
    for (let r = 1; r <= 3; r++) {
      if (r === 1) {
        root.querySelector<HTMLButtonElement>("#btn-start-game")?.click();
      } else {
        root.querySelector<HTMLButtonElement>("#btn-next-round")?.click();
      }

      expect(document.title).toBe(`ספירה לאחור • סיבוב ${r} מתוך 3 — Namesis`);

      // Countdown -> Input
      await vi.advanceTimersByTimeAsync(3_500);
      expect(document.title).toBe(`סיבוב ${r} מתוך 3 — Namesis`);

      // Input -> Results
      await vi.advanceTimersByTimeAsync(21_000);
      expect(document.title).toBe(`תוצאות סיבוב ${r} מתוך 3 — Namesis`);

      // Skip reveal so #btn-next-round is enabled
      const skipBtn = root.querySelector<HTMLButtonElement>("#btn-skip-reveal");
      if (skipBtn && !skipBtn.hidden) {
        skipBtn.click();
      }
    }

    // Results (round 3) -> Podium
    root.querySelector<HTMLButtonElement>("#btn-next-round")?.click();
    expect(document.title).toBe("פודיום המנצחים — Namesis");

    // Podium -> Home (Party host confirms exit modal)
    const podiumHomeBtn = root.querySelector<HTMLButtonElement>("#btn-podium-home");
    expect(podiumHomeBtn).not.toBeNull();
    podiumHomeBtn?.click();
    expect(root.querySelector("#modal-exit-confirm")).not.toBeNull();
    root.querySelector<HTMLButtonElement>("#btn-confirm-exit")?.click();
    expect(document.title).toBe("Namesis — משחק השמות הנדירים | משחק מסיבות בזמן אמת");

    dispose();
  });
});

describe("Semantic High-Contrast Button & Placeholder Tokens (WCAG 2.2 SC 1.4.3)", () => {
  let root: HTMLElement;

  beforeEach(() => {
    document.body.innerHTML = "";
    root = document.createElement("div");
    document.body.appendChild(root);
  });

  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("applies semantic button classes and omits placeholder:text-slate-500 across updated screens and modals", () => {
    // 1. Home screen: #btn-join-room & #inp-room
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
    root.replaceChildren(home.element);

    const joinBtn = root.querySelector<HTMLButtonElement>("#btn-join-room");
    expect(joinBtn).not.toBeNull();
    expect(joinBtn?.classList.contains("btn-action-indigo")).toBe(true);
    expect(joinBtn?.className).not.toContain("hover:bg-indigo-400");

    const roomInput = root.querySelector<HTMLInputElement>("#inp-room");
    expect(roomInput).not.toBeNull();
    expect(roomInput?.className).not.toContain("placeholder:text-slate-500");

    // 2. Invite panel (via room invite modal): copyLinkBtn
    const inviteModal = openRoomInviteModal(root, {
      roomCode: "K7P2M",
      baseUrl: "https://namesis.app/",
      onNotify: vi.fn(),
    });
    const copyLinkBtn = root.querySelector<HTMLButtonElement>("#btn-modal-copy-invite");
    expect(copyLinkBtn).not.toBeNull();
    expect(copyLinkBtn?.classList.contains("btn-action-indigo")).toBe(true);
    expect(copyLinkBtn?.className).not.toContain("hover:bg-indigo-400");
    inviteModal.close();

    // 3. Exit confirmation modal: #btn-confirm-exit
    const exitModal = openExitConfirmModal(root, {
      isHost: true,
      onConfirm: vi.fn(),
    });
    const confirmExitBtn = root.querySelector<HTMLButtonElement>("#btn-confirm-exit");
    expect(confirmExitBtn).not.toBeNull();
    expect(confirmExitBtn?.classList.contains("btn-action-danger")).toBe(true);
    expect(confirmExitBtn?.className).not.toContain("hover:bg-rose-500");
    exitModal.close();

    // 4. Input screen (host): #inp-guess, #btn-extend-timer, #btn-confirm-finish-round-early, #btn-confirm-skip-round, paused #btn-toggle-pause
    const inputRoom = createRoomState("CTRL1", { hostPlays: true });
    inputRoom.phase = "input";
    inputRoom.players["p_host"] = makePlayer({
      id: "p_host",
      nickname: "מארח",
      isHost: true,
    });
    inputRoom.players["p_guest"] = makePlayer({
      id: "p_guest",
      nickname: "נועה",
    });

    const inputView = createInputScreen(inputRoom, "host", "p_host", {
      onSubmitGuess: vi.fn(),
      onFinishRoundEarly: vi.fn(),
      onTogglePause: vi.fn(),
      onExtendTimer: vi.fn(),
      onKickPlayer: vi.fn(),
    });
    root.replaceChildren(inputView.element);

    const guessInput = root.querySelector<HTMLInputElement>("#inp-guess");
    expect(guessInput).not.toBeNull();
    expect(guessInput?.className).not.toContain("placeholder:text-slate-500");

    const extendTimerBtn = root.querySelector<HTMLButtonElement>("#btn-extend-timer");
    expect(extendTimerBtn).not.toBeNull();
    expect(extendTimerBtn?.classList.contains("btn-action-indigo")).toBe(true);
    expect(extendTimerBtn?.className).not.toContain("hover:bg-indigo-400");
    expect(extendTimerBtn?.className).not.toContain("hover:bg-indigo-500");

    const confirmFinishBtn = root.querySelector<HTMLButtonElement>(
      "#btn-confirm-finish-round-early",
    );
    expect(confirmFinishBtn).not.toBeNull();
    expect(confirmFinishBtn?.classList.contains("btn-action-danger")).toBe(true);
    expect(confirmFinishBtn?.className).not.toContain("hover:bg-rose-500");

    const confirmSkipRoundBtn = root.querySelector<HTMLButtonElement>("#btn-confirm-skip-round");
    expect(confirmSkipRoundBtn).not.toBeNull();
    expect(confirmSkipRoundBtn?.classList.contains("btn-action-danger")).toBe(true);
    expect(confirmSkipRoundBtn?.className).not.toContain("hover:bg-rose-500");

    inputRoom.isPaused = true;
    inputView.patchRoom(inputRoom);

    const pauseToggleBtn = root.querySelector<HTMLButtonElement>("#btn-toggle-pause");
    expect(pauseToggleBtn).not.toBeNull();
    expect(pauseToggleBtn?.classList.contains("btn-action-emerald")).toBe(true);
    expect(pauseToggleBtn?.className).not.toContain("bg-emerald-600/90");
    expect(pauseToggleBtn?.className).not.toContain("hover:bg-emerald-500");

    // 5. Solo lobby: #inp-host-nick
    const soloRoom = createRoomState("SOLO9", { hostPlays: true });
    soloRoom.players["p_solo"] = makePlayer({
      id: "p_solo",
      nickname: "שחקן",
      isHost: true,
    });
    const soloLobby = createLobbyScreen(
      soloRoom,
      "host",
      "p_solo",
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
    root.replaceChildren(soloLobby.element);

    const soloNickInput = root.querySelector<HTMLInputElement>("#inp-host-nick");
    expect(soloNickInput).not.toBeNull();
    expect(soloNickInput?.className).not.toContain("placeholder:text-slate-500");
    soloLobby.dispose();
  });

  it("defines centralized placeholder and semantic button tokens in main.css and boot gradient stops in index.html", () => {
    const mainCss = readFileSync(resolve(process.cwd(), "src/styles/main.css"), "utf8");
    const baseLayerMatch = mainCss.match(/@layer base\s*\{([\s\S]*?)\n\}/);
    const componentsLayerMatch = mainCss.match(/@layer components\s*\{([\s\S]*?)\n\}/);
    expect(baseLayerMatch).not.toBeNull();
    expect(componentsLayerMatch).not.toBeNull();

    const baseLayer = baseLayerMatch?.[1] ?? "";
    const componentsLayer = componentsLayerMatch?.[1] ?? "";

    expect(baseLayer).toMatch(
      /input::placeholder,\s*textarea::placeholder\s*\{[^}]*color:\s*var\(--color-slate-400\);/,
    );
    expect(componentsLayer).toMatch(
      /\.btn-action-indigo\s*\{[^}]*background-color:\s*var\(--color-indigo-600\);[^}]*color:\s*#ffffff;/,
    );
    expect(componentsLayer).toMatch(
      /\.btn-action-indigo:hover:not\(:disabled\)\s*\{[^}]*background-color:\s*var\(--color-indigo-700\);/,
    );
    expect(componentsLayer).toMatch(
      /\.btn-action-emerald\s*\{[^}]*background-color:\s*var\(--color-emerald-700\);[^}]*color:\s*#ffffff;/,
    );
    expect(componentsLayer).toMatch(
      /\.btn-action-emerald:hover:not\(:disabled\)\s*\{[^}]*background-color:\s*var\(--color-emerald-800\);/,
    );
    expect(componentsLayer).toMatch(
      /\.btn-action-danger\s*\{[^}]*background-color:\s*var\(--color-rose-700\);[^}]*color:\s*#ffffff;/,
    );
    expect(componentsLayer).toMatch(
      /\.btn-action-danger:hover:not\(:disabled\)\s*\{[^}]*background-color:\s*var\(--color-rose-800\);/,
    );

    const html = readFileSync(resolve(process.cwd(), "index.html"), "utf8");
    const bootStyleMatch = html.match(/<style id="namesis-boot-styles">([\s\S]*?)<\/style>/);
    expect(bootStyleMatch).not.toBeNull();
    const bootCss = bootStyleMatch?.[1] ?? "";

    expect(bootCss).toContain("--namesis-primary-stop-start: #9a3412;");
    expect(bootCss).toContain("--namesis-primary-stop-mid: #be185d;");
    expect(bootCss).toContain("--namesis-primary-stop-end: #6d28d9;");
    expect(bootCss).toContain("--namesis-primary-hover-stop-start: #b45309;");
    expect(bootCss).toContain("--namesis-primary-hover-stop-mid: #be185d;");
    expect(bootCss).toContain("--namesis-primary-hover-stop-end: #7c3aed;");
    expect(bootCss).toMatch(/\.namesis-boot-btn\s*\{[^}]*var\(--namesis-primary-stop-start\)/);
    expect(bootCss).toMatch(
      /\.namesis-boot-btn:hover:not\(:disabled\)\s*\{[^}]*var\(--namesis-primary-hover-stop-start\)/,
    );
    expect(bootCss).toMatch(
      /\.namesis-error-banner-reload\s*\{[^}]*var\(--namesis-primary-stop-start\)/,
    );
    expect(bootCss).toMatch(
      /\.namesis-error-banner-reload:hover:not\(:disabled\)\s*\{[^}]*var\(--namesis-primary-hover-stop-start\)/,
    );
    expect(bootCss).not.toContain("#f59e0b");
    expect(bootCss).not.toContain("#ec4899");
  });

  it("forbids low-contrast placeholder, resting, hover, and switch-track regressions across all src/ui source files", () => {
    const collectUiSourceFiles = (dir: string): string[] => {
      const files: string[] = [];
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const fullPath = resolve(dir, entry.name);
        if (entry.isDirectory()) {
          files.push(...collectUiSourceFiles(fullPath));
        } else if (
          entry.isFile() &&
          entry.name.endsWith(".ts") &&
          !entry.name.endsWith(".test.ts")
        ) {
          files.push(relative(process.cwd(), fullPath).replace(/\\/g, "/"));
        }
      }
      return files.sort();
    };

    const uiFiles = collectUiSourceFiles(resolve(process.cwd(), "src/ui"));
    expect(uiFiles).toContain("src/ui/components/hostStatusBanner.ts");
    expect(uiFiles).toContain("src/ui/components/invitePanel.ts");
    expect(uiFiles).toContain("src/ui/screens/lobby.ts");

    const forbiddenTokenPatterns = [
      {
        token: "placeholder:text-slate-500",
        regex: /(?:^|[\s"'`])placeholder:text-slate-500(?:$|[\s"'`])/,
      },
      { token: "hover:bg-indigo-400", regex: /(?:^|[\s"'`])hover:bg-indigo-400(?:$|[\s"'`])/ },
      { token: "bg-rose-500", regex: /(?:^|[\s"'`])bg-rose-500(?:$|[\s"'`])/ },
      { token: "hover:bg-rose-500", regex: /(?:^|[\s"'`])hover:bg-rose-500(?:$|[\s"'`])/ },
      { token: "hover:bg-emerald-500", regex: /(?:^|[\s"'`])hover:bg-emerald-500(?:$|[\s"'`])/ },
      { token: "from-indigo-500", regex: /(?:^|[\s"'`])from-indigo-500(?:$|[\s"'`])/ },
      { token: "to-cyan-500", regex: /(?:^|[\s"'`])to-cyan-500(?:$|[\s"'`])/ },
      { token: "hover:brightness-110", regex: /(?:^|[\s"'`])hover:brightness-110(?:$|[\s"'`])/ },
    ];

    for (const relPath of uiFiles) {
      const source = readFileSync(resolve(process.cwd(), relPath), "utf8");
      for (const { token, regex } of forbiddenTokenPatterns) {
        expect(source, `${relPath} should not contain ${token}`).not.toMatch(regex);
      }

      const switchRoleCount = (source.match(/role:\s*"switch"/g) ?? []).length;
      const switchTrackCount = (source.match(/switchTrack:\s*"true"/g) ?? []).length;
      if (switchRoleCount > 0 || switchTrackCount > 0) {
        expect(source, `${relPath} switches must use .namesis-switch-track`).toContain(
          "namesis-switch-track",
        );
        const compliantSwitchTracks =
          source.match(
            /namesis-switch-track[\s\S]{0,220}?switchTrack:\s*"true"[\s\S]{0,80}?checked:/g,
          )?.length ?? 0;
        expect(
          compliantSwitchTracks,
          `${relPath} must pair every switchTrack with .namesis-switch-track and data-checked`,
        ).toBe(switchTrackCount);
      }
    }
  });
});

describe("Scoring Error Recovery in Finalizing Phase", () => {
  let root: HTMLDivElement;

  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
    document.body.innerHTML = "";
    root = document.createElement("div");
    document.body.appendChild(root);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    localStorage.clear();
    document.body.innerHTML = "";
  });

  it("renders host inline retry & skip+confirm banner and toggles back to spinner when retrying", () => {
    const room = createRoomState("ERR01", { hostPlays: true });
    room.phase = "finalizing";
    room.isFinalizingRound = false;
    room.roundRemainingMs = 0;
    room.players["host_ERR01"] = makePlayer({ id: "host_ERR01", nickname: "שחקן", isHost: true });
    room.players["b1"] = makePlayer({ id: "b1", nickname: "יעל (בוט)", isBot: true });
    room.submittedPlayerIds = ["host_ERR01", "b1"];
    room.submissions[1] = {
      host_ERR01: {
        playerId: "host_ERR01",
        rawName: "עתליה",
        normalizedName: "עתליה",
        submittedAt: 1,
      },
      b1: { playerId: "b1", rawName: "דוד", normalizedName: "דוד", submittedAt: 2 },
    };
    room.scoringError = {
      kind: "db_load_failed",
      message: "שגיאה בטעינת מאגר השמות",
      occurredAt: Date.now(),
    };

    const onRetryScoring = vi.fn();
    const onSkipRound = vi.fn();
    const view = createInputScreen(room, "host", "host_ERR01", {
      onSubmitGuess: vi.fn(),
      onFinishRoundEarly: vi.fn(),
      onKickPlayer: vi.fn(),
      onRetryScoring,
      onSkipRound,
    });
    root.replaceChildren(view.element);

    const spinner = root.querySelector<HTMLElement>("#finalizing-banner")!;
    const errorBanner = root.querySelector<HTMLElement>("#scoring-error-banner")!;
    const retryBtn = root.querySelector<HTMLButtonElement>("#btn-retry-scoring")!;
    const skipBtn = root.querySelector<HTMLButtonElement>("#btn-skip-round")!;
    const confirmBar = root.querySelector<HTMLElement>("#skip-round-confirm-bar")!;
    const confirmSkipBtn = root.querySelector<HTMLButtonElement>("#btn-confirm-skip-round")!;
    const cancelSkipBtn = root.querySelector<HTMLButtonElement>("#btn-cancel-skip-round")!;

    expect(spinner.hidden).toBe(true);
    expect(errorBanner.hidden).toBe(false);
    expect(errorBanner.getAttribute("role")).toBeNull();
    expect(errorBanner.getAttribute("aria-live")).toBeNull();
    expect(confirmBar.getAttribute("role")).toBeNull();
    expect(confirmBar.getAttribute("aria-live")).toBeNull();
    expect(errorBanner.textContent).toContain("לא הצלחנו לחשב את תוצאות הסיבוב");
    expect(errorBanner.textContent).toContain("כל 2 הניחושים שמורים ולא אבדו");
    expect(retryBtn.textContent).toContain("נסה לחשב שוב");
    expect(skipBtn.textContent).toContain("דלג על הסיבוב (0 נק׳)");
    expect(confirmBar.hidden).toBe(true);

    const activeAnnouncer = getActiveAnnouncerElement();
    expect(activeAnnouncer).not.toBeNull();
    const assertiveText = Array.from(
      activeAnnouncer!.querySelectorAll<HTMLElement>('[data-namesis-live-region="assertive"]'),
    )
      .map((n) => n.textContent ?? "")
      .join("");
    expect(assertiveText).toContain("לא הצלחנו לחשב את תוצאות הסיבוב");

    // Locked submission card stays intact and edit button stays disabled
    expect(root.querySelector<HTMLButtonElement>("#btn-edit-guess")?.disabled).toBe(true);

    // Clicking skip opens inline confirmation and announces prompt politely; Escape cancels it
    skipBtn.focus();
    skipBtn.click();
    expect(confirmBar.hidden).toBe(false);
    expect(skipBtn.hidden).toBe(true);
    expect(onSkipRound).not.toHaveBeenCalled();
    const politeText = Array.from(
      activeAnnouncer!.querySelectorAll<HTMLElement>('[data-namesis-live-region="polite"]'),
    )
      .map((n) => n.textContent ?? "")
      .join("");
    expect(politeText).toContain("דילוג על הסיבוב יעביר את כולם למסך התוצאות");

    confirmBar.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(confirmBar.hidden).toBe(true);
    expect(skipBtn.hidden).toBe(false);

    // Re-open skip confirmation and confirm
    skipBtn.click();
    expect(confirmBar.hidden).toBe(false);
    cancelSkipBtn.click();
    expect(confirmBar.hidden).toBe(true);

    skipBtn.click();
    confirmSkipBtn.click();
    expect(onSkipRound).toHaveBeenCalledTimes(1);

    // Clicking retry invokes callback and patching room with cleared scoringError restores spinner
    retryBtn.click();
    expect(onRetryScoring).toHaveBeenCalledTimes(1);

    room.scoringError = null;
    room.isFinalizingRound = true;
    view.patchRoom(room);
    expect(errorBanner.hidden).toBe(true);
    expect(spinner.hidden).toBe(false);

    view.dispose();
  });

  it("renders calm waiting banner for guests with no host recovery buttons", () => {
    const room = createRoomState("ERR02", { hostPlays: false });
    room.phase = "finalizing";
    room.isFinalizingRound = false;
    room.roundRemainingMs = 0;
    room.players["p1"] = makePlayer({ id: "p1", nickname: "נועה" });
    room.players["p2"] = makePlayer({ id: "p2", nickname: "איתמר" });
    room.submittedPlayerIds = ["p1", "p2"];
    room.submissions[1] = {
      p1: { playerId: "p1", rawName: "עתליה", normalizedName: "עתליה", submittedAt: 1 },
    };
    room.scoringError = {
      kind: "scoring_failed",
      message: "שגיאה בחישוב תוצאות הסיבוב",
      occurredAt: Date.now(),
    };

    const view = createInputScreen(room, "player", "p1", {
      onSubmitGuess: vi.fn(),
      onFinishRoundEarly: vi.fn(),
      onKickPlayer: vi.fn(),
    });
    root.replaceChildren(view.element);

    const spinner = root.querySelector<HTMLElement>("#finalizing-banner")!;
    const errorBanner = root.querySelector<HTMLElement>("#scoring-error-banner")!;

    expect(spinner.hidden).toBe(true);
    expect(errorBanner.hidden).toBe(false);
    expect(errorBanner.getAttribute("role")).toBeNull();
    expect(errorBanner.getAttribute("aria-live")).toBeNull();
    expect(errorBanner.textContent).toContain(
      "שגיאה בחישוב התוצאות. המארח מנסה שוב, והניחושים שלכם שמורים.",
    );
    const guestAnnouncer = getActiveAnnouncerElement();
    expect(guestAnnouncer).not.toBeNull();
    const guestPoliteText = Array.from(
      guestAnnouncer!.querySelectorAll<HTMLElement>('[data-namesis-live-region="polite"]'),
    )
      .map((n) => n.textContent ?? "")
      .join("");
    expect(guestPoliteText).toContain(
      "שגיאה בחישוב התוצאות. המארח מנסה שוב, והניחושים שלכם שמורים.",
    );
    expect(root.querySelector("#btn-retry-scoring")).toBeNull();
    expect(root.querySelector("#btn-skip-round")).toBeNull();
    // Guest's own locked submission remains visible and non-editable
    expect(root.textContent).toContain("עתליה");
    expect(root.querySelector<HTMLButtonElement>("#btn-edit-guess")?.disabled).toBe(true);

    view.dispose();
  });

  it("renders explicit skipped-round notice on Results screen instead of 'nobody scored'", () => {
    const room = createRoomState("SKP01", { hostPlays: true, roundsCount: 5 });
    room.phase = "results";
    room.round = 1;
    room.players["p1"] = makePlayer({ id: "p1", nickname: "דני", isHost: true, score: 120 });
    room.roundResults[1] = [];
    room.skippedRounds = [1];

    const view = createResultsScreen(room, "host", "p1", new Map(), {
      onNextRound: vi.fn(),
      onPlayCue: vi.fn(),
    });
    root.replaceChildren(view.element);

    const notice = root.querySelector<HTMLElement>("#skipped-round-notice");
    expect(notice).not.toBeNull();
    expect(notice?.textContent).toContain("הסיבוב דולג על ידי המארח (0 נק׳)");
    expect(root.textContent).not.toContain("אף אחד לא קלע");
    view.dispose();
  });

  it("holds room in finalizing when loadDefaultNameDatabase rejects, then scores preserved guesses on retry", async () => {
    const getLoadedMock = vi.mocked(getLoadedNamesDb);
    const loadDbMock = vi.mocked(loadDefaultNameDatabase);
    const origGetLoaded = getLoadedMock.getMockImplementation();
    const origLoadDb = loadDbMock.getMockImplementation();
    const actualDb = createNameDatabase(NAMES_DB, { preNormalized: true });

    // Force ensureHostDb() to call loadDefaultNameDatabase() and fail on first attempts
    getLoadedMock.mockReturnValue(null);
    let failDb = true;
    loadDbMock.mockImplementation(async () => {
      if (failDb) {
        throw new Error("Network offline");
      }
      return actualDb;
    });

    const dispose = mountNamesisApp(root);
    try {
      // Start solo game (host + bots), submit a real guess, then finish round
      root.querySelector<HTMLButtonElement>("#btn-solo-quick-play")!.click();
      root.querySelector<HTMLButtonElement>("#btn-start-game")!.click();
      vi.advanceTimersByTime(3100);

      const guessInput = root.querySelector<HTMLInputElement>("#inp-guess")!;
      guessInput.value = "עתליה";
      guessInput.dispatchEvent(new Event("input", { bubbles: true }));
      guessInput.form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      await vi.advanceTimersByTimeAsync(100);

      // Let the solo round timer expire while DB load rejects
      await vi.advanceTimersByTimeAsync(31_000);

      // Room must stay on InputView in finalizing with scoring-error banner (NOT results!)
      expect(root.querySelector("#btn-next-round")).toBeNull();
      const errorBanner = root.querySelector<HTMLElement>("#scoring-error-banner")!;
      expect(errorBanner.hidden).toBe(false);
      expect(errorBanner.textContent).toContain("שגיאה בטעינת מאגר השמות");

      // Connectivity returns -> click retry -> transitions to real results with preserved guess scored
      failDb = false;
      root.querySelector<HTMLButtonElement>("#btn-retry-scoring")!.click();
      await vi.advanceTimersByTimeAsync(100);

      expect(root.querySelector("#btn-next-round")).not.toBeNull();
      expect(root.textContent).toContain("עתליה");
      expect(root.textContent).not.toContain("אף אחד לא קלע");
    } finally {
      dispose();
      if (origGetLoaded) getLoadedMock.mockImplementation(origGetLoaded);
      if (origLoadDb) loadDbMock.mockImplementation(origLoadDb);
    }
  });

  it("shows inline retry banner when scoreRound throws and supports both retry and confirmed skip", async () => {
    const scoreRoundMock = vi.mocked(scoreRound);
    const originalImpl = scoreRoundMock.getMockImplementation();

    // Case 1: scoreRound throws once, then succeeds on retry
    let shouldThrow = true;
    scoreRoundMock.mockImplementation(async (...args) => {
      if (shouldThrow) {
        throw new Error("Scoring boom");
      }
      return originalImpl ? originalImpl(...args) : [];
    });

    const dispose = mountNamesisApp(root);
    try {
      root.querySelector<HTMLButtonElement>("#btn-solo-quick-play")!.click();
      root.querySelector<HTMLButtonElement>("#btn-start-game")!.click();
      vi.advanceTimersByTime(3100);

      const guessInput = root.querySelector<HTMLInputElement>("#inp-guess")!;
      guessInput.value = "עתליה";
      guessInput.dispatchEvent(new Event("input", { bubbles: true }));
      guessInput.form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      await vi.advanceTimersByTimeAsync(31_000);

      const errorBanner = root.querySelector<HTMLElement>("#scoring-error-banner")!;
      expect(errorBanner.hidden).toBe(false);
      expect(errorBanner.textContent).toContain("שגיאה בחישוב תוצאות הסיבוב");
      expect(root.querySelector("#btn-next-round")).toBeNull();

      // Retry succeeds -> transitions to results
      shouldThrow = false;
      root.querySelector<HTMLButtonElement>("#btn-retry-scoring")!.click();
      await vi.advanceTimersByTimeAsync(100);
      expect(root.querySelector("#btn-next-round")).not.toBeNull();
      expect(root.textContent).toContain("עתליה");

      // Complete reveal animation so #btn-next-round is unlocked
      root.querySelector<HTMLButtonElement>("#btn-skip-reveal")?.click();

      // Case 2: Next round fails persistently on timer expiry -> host skips with confirmation
      shouldThrow = true;
      root.querySelector<HTMLButtonElement>("#btn-next-round")!.click();
      await vi.advanceTimersByTimeAsync(3100);
      await vi.advanceTimersByTimeAsync(31_000);

      expect(root.querySelector<HTMLElement>("#scoring-error-banner")?.hidden).toBe(false);
      root.querySelector<HTMLButtonElement>("#btn-skip-round")!.click();
      root.querySelector<HTMLButtonElement>("#btn-confirm-skip-round")!.click();
      await vi.advanceTimersByTimeAsync(50);

      // Advances cleanly to results with explicit skipped-round notice
      expect(root.querySelector("#skipped-round-notice")).not.toBeNull();
      expect(root.querySelector("#btn-next-round")).not.toBeNull();
      expect(root.textContent).not.toContain("אף אחד לא קלע");
    } finally {
      dispose();
      if (originalImpl) scoreRoundMock.mockImplementation(originalImpl);
    }
  });

  it("safely re-enters finalizeRound when resuming a host session saved in finalizing", async () => {
    const savedRoom = createRoomState("RES99", { hostPlays: true });
    savedRoom.phase = "finalizing";
    savedRoom.isFinalizingRound = false;
    savedRoom.round = 1;
    savedRoom.scoringError = {
      kind: "db_load_failed",
      message: "שגיאה בטעינת מאגר השמות",
      occurredAt: Date.now(),
    };
    savedRoom.players["host_RES99"] = makePlayer({
      id: "host_RES99",
      nickname: "דני",
      isHost: true,
    });
    savedRoom.players["bot_1"] = makePlayer({
      id: "bot_1",
      nickname: "יעל (בוט)",
      isBot: true,
    });
    savedRoom.submittedPlayerIds = ["host_RES99", "bot_1"];
    savedRoom.submissions[1] = {
      host_RES99: {
        playerId: "host_RES99",
        rawName: "עתליה",
        normalizedName: "עתליה",
        submittedAt: 10,
      },
      bot_1: {
        playerId: "bot_1",
        rawName: "דוד",
        normalizedName: "דוד",
        submittedAt: 20,
      },
    };
    saveHostSession({
      roomCode: "RES99",
      relayHostToken: "tok_res99",
      hostNickname: "דני",
      localPlayerId: "host_RES99",
      room: savedRoom,
      savedAt: Date.now(),
    });

    const dispose = mountNamesisApp(root);
    root.querySelector<HTMLButtonElement>("#btn-resume-host-session")!.click();
    await vi.advanceTimersByTimeAsync(100);

    // Re-entered finalizeRound, scored preserved submissions, and transitioned to results
    expect(root.querySelector("#btn-next-round")).not.toBeNull();
    expect(root.textContent).toContain("עתליה");
    expect(root.textContent).toContain("דוד");

    dispose();
  });
});

describe("Podium clean base URL sharing", () => {
  beforeEach(() => {
    window.history.replaceState({}, "", "/");
    localStorage.clear();
    sessionStorage.clear();
  });

  afterEach(() => {
    vi.useRealTimers();
    window.history.replaceState({}, "", "/");
    localStorage.clear();
    sessionStorage.clear();
  });

  it("sanitizes ?room= and #hash from shareUrl in createPodiumScreen for both party and solo modes while preserving subpaths and fallback", async () => {
    const root = document.createElement("div");
    const origShare = navigator.share;
    const sharedTexts: string[] = [];
    Object.defineProperty(navigator, "share", {
      value: vi.fn(async (data: { text?: string }) => {
        sharedTexts.push(data.text ?? "");
      }),
      configurable: true,
      writable: true,
    });

    try {
      const room = createRoomState("SHR99", { hostPlays: true });
      room.phase = "podium";
      room.players["p1"] = makePlayer({ id: "p1", nickname: "יעל", isHost: true, score: 340 });

      const flushAsync = () => new Promise((resolve) => setTimeout(resolve, 0));

      // 1. Party podium with subpath + ?room= + #hash
      const partyPodium = createPodiumScreen(
        room,
        "host",
        "p1",
        "https://example.com/namesis/?room=SHR99#podium",
        {
          onPlayAgain: vi.fn(),
          onReturnHome: vi.fn(),
          onNotify: vi.fn(),
          onPlayCue: vi.fn(),
        },
      );
      root.replaceChildren(partyPodium.element);
      root.querySelector<HTMLButtonElement>("#btn-share-summary")!.click();
      await flushAsync();

      expect(sharedTexts[0]).toContain("🏆 Namesis — סיכום משחק!");
      expect(sharedTexts[0]).not.toContain("?room=");
      expect(sharedTexts[0]!.trim().split("\n").pop()).toBe("https://example.com/namesis");

      // 2. Solo podium with ?room=
      const soloPodium = createPodiumScreen(
        room,
        "host",
        "p1",
        "https://namesis.app/?room=SHR99",
        {
          onPlayAgain: vi.fn(),
          onReturnHome: vi.fn(),
          onNotify: vi.fn(),
          onPlayCue: vi.fn(),
        },
        { soloMode: true },
      );
      root.replaceChildren(soloPodium.element);
      root.querySelector<HTMLButtonElement>("#btn-share-summary")!.click();
      await flushAsync();

      expect(sharedTexts[1]).toContain("🏆 Namesis — אתגר סולו!");
      expect(sharedTexts[1]).not.toContain("?room=");
      expect(sharedTexts[1]!.trim().split("\n").pop()).toBe("https://namesis.app/");

      // 3. Invalid / non-http(s) shareUrl falls back cleanly
      const fallbackPodium = createPodiumScreen(room, "host", "p1", "file:///index.html", {
        onPlayAgain: vi.fn(),
        onReturnHome: vi.fn(),
        onNotify: vi.fn(),
        onPlayCue: vi.fn(),
      });
      root.replaceChildren(fallbackPodium.element);
      root.querySelector<HTMLButtonElement>("#btn-share-summary")!.click();
      await flushAsync();

      expect(sharedTexts[2]).not.toContain("file://");
      expect(sharedTexts[2]).not.toContain("?room=");
      expect(sharedTexts[2]!.trim().split("\n").pop()).toBe(`${CANONICAL_ORIGIN}/`);
    } finally {
      Object.defineProperty(navigator, "share", {
        value: origShare,
        configurable: true,
        writable: true,
      });
    }
  });

  it("preserves ?room= on lobby invites while sharing clean base URL from party podium in mountNamesisApp", async () => {
    vi.useFakeTimers();
    const root = document.createElement("div");
    document.body.appendChild(root);
    const origShare = navigator.share;
    const shareSpy = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "share", {
      value: shareSpy,
      configurable: true,
      writable: true,
    });

    const dispose = mountNamesisApp(root);
    try {
      // Create a party room
      root.querySelector<HTMLButtonElement>("#btn-create-room")!.click();
      expect(root.querySelector("#btn-share-invite")).not.toBeNull();

      // Active lobby invite must still contain ?room=<CODE>
      root.querySelector<HTMLButtonElement>("#btn-share-invite")!.click();
      await vi.advanceTimersByTimeAsync(10);
      expect(shareSpy).toHaveBeenCalledTimes(1);
      const lobbyShare = (shareSpy.mock.calls[0] as unknown[] | undefined)?.[0] as
        | { url?: string; text?: string }
        | undefined;
      expect(lobbyShare?.url).toBeTruthy();
      expect(lobbyShare?.url).toContain("?room=");
      expect(extractRoomCodeFromUrl(lobbyShare?.url ?? "")).not.toBeNull();

      // Configure 3 rounds (20s timer) with bots and play through to Party Podium
      root.querySelector<HTMLButtonElement>("#btn-add-3-bots")!.click();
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

      expect(root.querySelector("#podium-grid")).not.toBeNull();

      // Party podium share must omit ?room= and share clean base URL
      root.querySelector<HTMLButtonElement>("#btn-share-summary")!.click();
      await vi.advanceTimersByTimeAsync(10);
      expect(shareSpy).toHaveBeenCalledTimes(2);
      const podiumShare = (shareSpy.mock.calls[1] as unknown[] | undefined)?.[0] as
        | { title?: string; text?: string }
        | undefined;
      expect(podiumShare?.text).toContain("🏆 Namesis — סיכום משחק!");
      expect(podiumShare?.text).not.toContain("?room=");
      const lastLine = (podiumShare?.text ?? "").trim().split("\n").pop() ?? "";
      expect(lastLine).toMatch(/^https?:\/\//);
      expect(extractRoomCodeFromUrl(lastLine)).toBeNull();
    } finally {
      dispose();
      root.remove();
      Object.defineProperty(navigator, "share", {
        value: origShare,
        configurable: true,
        writable: true,
      });
    }
  });
});

describe("RTL bidi isolation, Hebrew singular counts, and mobile nickname placeholder", () => {
  let root: HTMLElement;

  beforeEach(() => {
    root = document.createElement("div");
    document.body.replaceChildren(root);
    localStorage.clear();
    sessionStorage.clear();
    window.history.replaceState({}, "", "/");
  });

  afterEach(() => {
    root.remove();
    localStorage.clear();
    sessionStorage.clear();
  });

  it("formats singular and plural Hebrew counts accurately via formatHebrewCount", () => {
    expect(formatHebrewCount(1, "שחקן אחד", "שחקנים")).toBe("שחקן אחד");
    expect(formatHebrewCount(0, "שחקן אחד", "שחקנים")).toBe("0 שחקנים");
    expect(formatHebrewCount(2, "שחקן אחד", "שחקנים")).toBe("2 שחקנים");
    expect(formatHebrewCount(1000, "שחקן אחד", "שחקנים")).toBe("1,000 שחקנים");
    expect(formatHebrewCount(1, "התנגשות אחת", "התנגשויות")).toBe("התנגשות אחת");
    expect(formatHebrewCount(0, "בוט אחד", "בוטים")).toBe("0 בוטים");
    expect(formatHebrewCount(1, "בוט אחד", "בוטים")).toBe("בוט אחד");
    expect(formatHebrewCount(Number.NaN, "ניצחון אחד", "ניצחונות")).toBe("0 ניצחונות");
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

describe("Accessible Recovery Banner & Action Button Primitives", () => {
  let root: HTMLDivElement;

  beforeEach(() => {
    document.body.innerHTML = "";
    root = document.createElement("div");
    document.body.appendChild(root);
  });

  afterEach(() => {
    document.body.innerHTML = "";
  });

  const readAnnouncerChannel = (politeness: "polite" | "assertive"): string => {
    const announcer = getActiveAnnouncerElement();
    if (!announcer) return "";
    return Array.from(
      announcer.querySelectorAll<HTMLElement>(`[data-namesis-live-region="${politeness}"]`),
    )
      .map((n) => n.textContent ?? "")
      .join("");
  };

  it("enforces .btn-action-danger, min-h-[44px], and announcer routing in recoveryBanner.ts primitives", () => {
    const cleanupAnnouncer = mountAnnouncerScope(root, "root");
    const focusTarget = document.createElement("button");
    focusTarget.textContent = "עוגן";
    root.appendChild(focusTarget);
    focusTarget.focus();

    const dangerBtn = createRecoveryActionButton({
      id: "btn-test-danger",
      label: "התחבר מחדש",
      variant: "danger",
    });
    const neutralBtn = createRecoveryActionButton({
      id: "btn-test-neutral",
      label: "הזן קוד אחר",
      variant: "neutral",
      size: "sm",
    });
    const amberBtn = createRecoveryActionButton({
      id: "btn-test-amber",
      label: "פתח חדר חדש",
      variant: "amber",
      size: "sm",
    });

    for (const btn of [dangerBtn, neutralBtn, amberBtn]) {
      expect(btn.className).toContain("min-h-[44px]");
      expect(btn.className).not.toMatch(/(?:^|\s)(?:hover:)?bg-rose-500(?:\s|$)/);
    }
    expect(dangerBtn.className).toContain("btn-action-danger");

    const banner = createRecoveryBanner({
      id: "test-recovery-banner",
      politeness: "assertive",
      children: [dangerBtn, neutralBtn, amberBtn],
    });
    root.appendChild(banner.element);

    expect(banner.element.hidden).toBe(true);
    expect(banner.element.getAttribute("role")).toBeNull();
    expect(banner.element.getAttribute("aria-live")).toBeNull();
    expect(banner.element.getAttribute("aria-atomic")).toBeNull();

    banner.setVisible(true);
    banner.announce("החיבור לרשת נותק");
    expect(readAnnouncerChannel("assertive")).toBe("החיבור לרשת נותק");
    expect(document.activeElement).toBe(focusTarget);

    banner.setVisible(false);
    banner.setVisible(true);
    banner.announce("החיבור לרשת נותק");
    expect(readAnnouncerChannel("assertive")).toBe("החיבור לרשת נותק");

    cleanupAnnouncer();
  });

  it("renders 44px home join-error recovery pills and routes errors assertively without container role/aria-live", () => {
    const cleanupAnnouncer = mountAnnouncerScope(root, "root");
    const home = createHomeScreen(
      {
        initialRoomCode: "CK6S6",
        initialNickname: "נועה",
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
    root.appendChild(home.element);

    const joinBtn = root.querySelector<HTMLButtonElement>("#btn-join-room")!;
    joinBtn.focus();

    const banner = root.querySelector<HTMLElement>("#home-error-banner")!;
    expect(banner.getAttribute("role")).toBeNull();
    expect(banner.getAttribute("aria-live")).toBeNull();
    expect(banner.hidden).toBe(true);

    home.updateJoinStatus(false, "לא הצלחנו למצוא את החדר CK6S6.", "form");

    expect(banner.hidden).toBe(false);
    expect(readAnnouncerChannel("assertive")).toBe("לא הצלחנו למצוא את החדר CK6S6.");
    expect(document.activeElement).toBe(joinBtn);

    const retryBtn = root.querySelector<HTMLButtonElement>("#btn-home-retry-join")!;
    const changeCodeBtn = root.querySelector<HTMLButtonElement>("#btn-home-change-code")!;
    const createRoomBtn = root.querySelector<HTMLButtonElement>("#btn-home-create-from-error")!;

    expect(retryBtn.className).toContain("btn-action-danger");
    for (const btn of [retryBtn, changeCodeBtn, createRoomBtn]) {
      expect(btn.className).toContain("min-h-[44px]");
      expect(btn.className).not.toMatch(/(?:^|\s)(?:hover:)?bg-rose-500(?:\s|$)/);
    }

    cleanupAnnouncer();
  });

  it("separates #btn-lobby-reconnect from #peer-status-badge and announces peer status transitions politely", () => {
    const cleanupAnnouncer = mountAnnouncerScope(root, "root");
    const onReconnect = vi.fn();
    const room = createRoomState("LOB99", { hostPlays: false });
    const lobby = createLobbyScreen(
      room,
      "host",
      "host_LOB99",
      "ready",
      "https://namesis.app",
      "דני",
      {
        onUpdateSettings: vi.fn(),
        onToggleHostPlays: vi.fn(),
        onHostNicknameChange: vi.fn(),
        onUpdateAvatar: vi.fn(),
        onAddBot: vi.fn(),
        onKickPlayer: vi.fn(),
        onStartGame: vi.fn(),
        onNotify: vi.fn(),
        onReconnect,
      },
    );
    root.appendChild(lobby.element);

    const badge = root.querySelector<HTMLElement>("#peer-status-badge")!;
    expect(badge.getAttribute("role")).toBeNull();
    expect(badge.getAttribute("aria-live")).toBeNull();
    expect(root.querySelector("#btn-lobby-reconnect")).toBeNull();

    const copyBtn = root.querySelector<HTMLButtonElement>("#btn-copy-invite")!;
    copyBtn.focus();

    lobby.patch(room, "error");
    const reconnectBtn = root.querySelector<HTMLButtonElement>("#btn-lobby-reconnect")!;
    expect(reconnectBtn).not.toBeNull();
    expect(badge.contains(reconnectBtn)).toBe(false);
    expect(reconnectBtn.className).toContain("btn-action-danger");
    expect(reconnectBtn.className).toContain("min-h-[44px]");
    expect(readAnnouncerChannel("polite")).toContain("חיבור רשת לא זמין");
    expect(document.activeElement).toBe(copyBtn);

    reconnectBtn.click();
    expect(onReconnect).toHaveBeenCalledTimes(1);

    lobby.patch(room, "reconnecting");
    expect(root.querySelector("#btn-lobby-reconnect")).toBeNull();
    expect(readAnnouncerChannel("polite")).toContain("מנסה להתחבר מחדש");

    lobby.dispose();
    cleanupAnnouncer();
  });
});

describe("WCAG 2.2 SC 2.4.11 Dynamic scroll-padding-bottom for #lobby-start-bar", () => {
  const originalResizeObserver = globalThis.ResizeObserver;

  beforeEach(() => {
    window.history.replaceState({}, "", "/");
    localStorage.clear();
    sessionStorage.clear();
    document.documentElement.style.removeProperty("--namesis-scroll-padding-bottom");
  });

  afterEach(() => {
    vi.useRealTimers();
    if (originalResizeObserver === undefined) {
      delete (globalThis as { ResizeObserver?: typeof ResizeObserver }).ResizeObserver;
    } else {
      globalThis.ResizeObserver = originalResizeObserver;
    }
    document.documentElement.style.removeProperty("--namesis-scroll-padding-bottom");
    window.history.replaceState({}, "", "/");
    localStorage.clear();
    sessionStorage.clear();
  });

  const makeLobbyCallbacks = () => ({
    onUpdateSettings: vi.fn(),
    onToggleHostPlays: vi.fn(),
    onHostNicknameChange: vi.fn(),
    onAddBot: vi.fn(),
    onKickPlayer: vi.fn(),
    onStartGame: vi.fn(),
    onNotify: vi.fn(),
  });

  it("defines scroll-padding-bottom backed by --namesis-scroll-padding-bottom (default 0px) on html", () => {
    const mainCss = readFileSync(resolve(process.cwd(), "src/styles/main.css"), "utf8");
    const htmlRuleMatch = mainCss.match(/html\s*\{[\s\S]*?\}/);
    expect(htmlRuleMatch).not.toBeNull();
    expect(htmlRuleMatch![0]).toContain(
      "scroll-padding-bottom: var(--namesis-scroll-padding-bottom, 0px);",
    );
  });

  it("syncs --namesis-scroll-padding-bottom on host lobby mount, startHelper height changes, ResizeObserver updates, and clears on dispose", () => {
    const observedElements: Element[] = [];
    let resizeCallback: ResizeObserverCallback | null = null;
    const disconnectSpy = vi.fn();

    class MockResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        resizeCallback = cb;
      }
      observe(target: Element): void {
        observedElements.push(target);
      }
      unobserve(): void {}
      disconnect(): void {
        disconnectSpy();
      }
    }
    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;

    const room = createRoomState("SCR43", { hostPlays: true });
    room.players["host-1"] = makePlayer({ id: "host-1", nickname: "מארח", isHost: true });

    const view = createLobbyScreen(
      room,
      "host",
      "host-1",
      "ready",
      "https://namesis.app/",
      "מארח",
      makeLobbyCallbacks(),
    );
    document.body.appendChild(view.element);

    try {
      const startBar = view.element.querySelector<HTMLElement>("#lobby-start-bar")!;
      expect(startBar).not.toBeNull();
      expect(observedElements).toContain(startBar);

      // Wrapper uses dynamic padding tied to --namesis-scroll-padding-bottom instead of static pb-28
      expect(view.element.className).toContain(
        "pb-[calc(var(--namesis-scroll-padding-bottom,7.5rem)_+_1rem)]",
      );
      expect(view.element.className).not.toContain("pb-28");

      // In JSDOM / pre-paint (height 0), falls back to static safe-area calc
      expect(
        document.documentElement.style.getPropertyValue("--namesis-scroll-padding-bottom"),
      ).toBe("calc(7.5rem + env(safe-area-inset-bottom, 0px))");

      // Simulate measured bar height with startHelper visible (104.2px -> ceil + 16 = 121px)
      let currentHeight = 104.2;
      vi.spyOn(startBar, "getBoundingClientRect").mockImplementation(() => ({
        x: 0,
        y: 560,
        width: 375,
        height: currentHeight,
        top: 560,
        right: 375,
        bottom: 560 + currentHeight,
        left: 0,
        toJSON: () => ({}),
      }));

      // Trigger ResizeObserver update
      expect(resizeCallback).not.toBeNull();
      resizeCallback!([], {} as ResizeObserver);
      expect(
        document.documentElement.style.getPropertyValue("--namesis-scroll-padding-bottom"),
      ).toBe("121px");

      // Adding a second player hides startHelper and shrinks #lobby-start-bar; ResizeObserver syncs the new height
      currentHeight = 82.6;
      const twoPlayerRoom: RoomState = {
        ...room,
        players: {
          ...room.players,
          "bot-1": makePlayer({ id: "bot-1", nickname: "בוט", isBot: true }),
        },
      };
      view.patch(twoPlayerRoom, "ready");
      resizeCallback!([], {} as ResizeObserver);
      expect(
        document.documentElement.style.getPropertyValue("--namesis-scroll-padding-bottom"),
      ).toBe("99px");

      // Falls back to offsetHeight when getBoundingClientRect().height is 0
      currentHeight = 0;
      Object.defineProperty(startBar, "offsetHeight", {
        configurable: true,
        value: 92,
      });
      resizeCallback!([], {} as ResizeObserver);
      expect(
        document.documentElement.style.getPropertyValue("--namesis-scroll-padding-bottom"),
      ).toBe("108px");

      // Dispose disconnects observer and removes the root custom property
      view.dispose();
      expect(disconnectSpy).toHaveBeenCalledTimes(1);
      expect(
        document.documentElement.style.getPropertyValue("--namesis-scroll-padding-bottom"),
      ).toBe("");
    } finally {
      view.element.remove();
    }
  });

  it("sets dynamic wrapper padding on solo host lobby and leaves --namesis-scroll-padding-bottom unset on guest lobbies", () => {
    const room = createRoomState("GST43", { hostPlays: true });
    room.players["host-1"] = makePlayer({ id: "host-1", nickname: "מארח", isHost: true });
    room.players["guest-1"] = makePlayer({ id: "guest-1", nickname: "אורח", isHost: false });

    // Guest lobby has no #lobby-start-bar and does not touch --namesis-scroll-padding-bottom
    const guestView = createLobbyScreen(
      room,
      "player",
      "guest-1",
      "ready",
      "https://namesis.app/",
      "מארח",
      makeLobbyCallbacks(),
    );
    expect(guestView.element.querySelector("#lobby-start-bar")).toBeNull();
    expect(guestView.element.className).toContain("pb-10");
    expect(document.documentElement.style.getPropertyValue("--namesis-scroll-padding-bottom")).toBe(
      "",
    );
    guestView.dispose();
    expect(document.documentElement.style.getPropertyValue("--namesis-scroll-padding-bottom")).toBe(
      "",
    );

    // Solo host lobby renders #lobby-start-bar, replaces pb-28, and cleans up on dispose
    const soloView = createLobbyScreen(
      room,
      "host",
      "host-1",
      "ready",
      "https://namesis.app/",
      "מארח",
      makeLobbyCallbacks(),
      { soloMode: true },
    );
    expect(soloView.element.querySelector("#lobby-start-bar")).not.toBeNull();
    expect(soloView.element.className).toContain(
      "pb-[calc(var(--namesis-scroll-padding-bottom,7.5rem)_+_1rem)]",
    );
    expect(soloView.element.className).not.toContain("pb-28");
    expect(document.documentElement.style.getPropertyValue("--namesis-scroll-padding-bottom")).toBe(
      "calc(7.5rem + env(safe-area-inset-bottom, 0px))",
    );
    soloView.dispose();
    expect(document.documentElement.style.getPropertyValue("--namesis-scroll-padding-bottom")).toBe(
      "",
    );
  });

  it("clears --namesis-scroll-padding-bottom when leaving host lobby in mountNamesisApp", () => {
    const root = document.createElement("div");
    document.body.appendChild(root);
    const dispose = mountNamesisApp(root);

    try {
      // Home screen leaves root scroll padding unset
      expect(
        document.documentElement.style.getPropertyValue("--namesis-scroll-padding-bottom"),
      ).toBe("");

      // Entering solo host lobby sets root scroll padding
      root.querySelector<HTMLButtonElement>("#btn-solo-quick-play")!.click();
      expect(root.querySelector("#lobby-start-bar")).not.toBeNull();
      expect(
        document.documentElement.style.getPropertyValue("--namesis-scroll-padding-bottom"),
      ).not.toBe("");

      // Exiting back to Home disposes lobby and resets root scroll padding
      root.querySelector<HTMLButtonElement>("#btn-exit-room")!.click();
      expect(root.querySelector("#lobby-start-bar")).toBeNull();
      expect(
        document.documentElement.style.getPropertyValue("--namesis-scroll-padding-bottom"),
      ).toBe("");
    } finally {
      dispose();
      root.remove();
    }
  });
});

describe("Read-Only Spectator Mode", () => {
  let root: HTMLDivElement;

  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    window.history.replaceState({}, "", "/");
    root = document.createElement("div");
    document.body.appendChild(root);
  });

  afterEach(() => {
    root.remove();
    vi.restoreAllMocks();
  });

  it("renders full-room spectator recovery banner, spectator pill, dimmed join button, and secondary spectate CTA on Home", () => {
    const onJoinRoom = vi.fn();
    const home = createHomeScreen(
      {
        initialRoomCode: "K7P2M",
        initialNickname: "אליס",
        isDeepLinked: true,
        isJoining: false,
        errorMessage: "",
      },
      {
        onCreateHostRoom: vi.fn(),
        onSoloQuickPlay: vi.fn(),
        onJoinRoom,
        onClearDeepLink: vi.fn(),
      },
    );
    root.appendChild(home.element);

    // Secondary watch-only button is available before errors and submits with asSpectator: true
    const secondarySpectateBtn = root.querySelector<HTMLButtonElement>("#btn-join-spectator")!;
    expect(secondarySpectateBtn).not.toBeNull();
    secondarySpectateBtn.click();
    expect(onJoinRoom).toHaveBeenLastCalledWith("K7P2M", "אליס", expect.any(Object), {
      asSpectator: true,
    });

    // Simulate full-room rejection with canSpectate: true & spectatorCount: 4
    home.updateJoinStatus(false, "החדר מלא (מקסימום 24 שחקנים)", "form", {
      canSpectate: true,
      spectatorCount: 4,
    });

    const bannerSpectateBtn = root.querySelector<HTMLButtonElement>("#btn-home-join-spectator")!;
    const retryBtn = root.querySelector<HTMLButtonElement>("#btn-home-retry-join")!;
    const joinBtn = root.querySelector<HTMLButtonElement>("#btn-join-room")!;
    const specPill = root.querySelector<HTMLElement>("#home-spectator-pill")!;

    expect(bannerSpectateBtn.hidden).toBe(false);
    expect(bannerSpectateBtn.classList.contains("from-indigo-600")).toBe(true);
    expect(bannerSpectateBtn.classList.contains("to-cyan-700")).toBe(true);
    expect(bannerSpectateBtn.classList.contains("hover:from-indigo-700")).toBe(true);
    expect(bannerSpectateBtn.classList.contains("hover:to-cyan-800")).toBe(true);
    expect(bannerSpectateBtn.classList.contains("from-indigo-500")).toBe(false);
    expect(bannerSpectateBtn.classList.contains("to-cyan-500")).toBe(false);
    expect(bannerSpectateBtn.classList.contains("hover:brightness-110")).toBe(false);
    expect(retryBtn.hidden).toBe(true);
    expect(joinBtn.disabled).toBe(true);
    expect(specPill.hidden).toBe(false);
    expect(specPill.textContent).toContain("צופים: 4");

    bannerSpectateBtn.click();
    expect(onJoinRoom).toHaveBeenCalledTimes(2);
    expect(onJoinRoom).toHaveBeenLastCalledWith("K7P2M", "אליס", expect.any(Object), {
      asSpectator: true,
    });
  });

  it("renders local shadow play-along form for spectators and mid-round joiners with zero transport calls, live validation, lock/edit, and pause/timer disabling", () => {
    const room = createRoomState("WATCH", { hostPlays: true, roundDurationSec: 30 });
    room.phase = "input";
    room.round = 2;
    room.constraint = "starts_alef";
    room.roundRemainingMs = 24000;
    room.players = {
      host_WATCH: makePlayer({ id: "host_WATCH", nickname: "מארח", isHost: true }),
      p_1: makePlayer({ id: "p_1", nickname: "יעל" }),
    };
    room.spectators = {
      spec_1: { id: "spec_1", nickname: "צופה", connected: true, joinedAt: 100 },
    };
    room.submittedPlayerIds = ["p_1"];

    const onSubmitGuess = vi.fn(() => false);
    const inputView = createInputScreen(room, "spectator", "spec_1", {
      onSubmitGuess,
      onFinishRoundEarly: vi.fn(),
      onKickPlayer: vi.fn(),
    });
    root.appendChild(inputView.element);

    const watchCard = root.querySelector<HTMLElement>("#spectator-watch-card");
    expect(watchCard).not.toBeNull();
    expect(watchCard?.dataset["shadowPlayAlong"]).toBe("true");
    // Must not render scored player input or submit button
    expect(root.querySelector("#inp-guess")).toBeNull();
    expect(root.querySelector("#btn-submit-guess")).toBeNull();
    expect(root.querySelector("#timer-seconds")).not.toBeNull();

    const shadowInput = root.querySelector<HTMLInputElement>("#inp-shadow-guess")!;
    const lockBtn = root.querySelector<HTMLButtonElement>("#btn-lock-shadow-guess")!;
    const feedback = root.querySelector<HTMLElement>("#shadow-live-feedback")!;
    expect(shadowInput).not.toBeNull();
    expect(lockBtn).not.toBeNull();

    // Live spoiler-free rule validation: non-alef name shows warning/blocked state
    shadowInput.value = "דניאל";
    shadowInput.dispatchEvent(new Event("input", { bubbles: true }));
    expect(feedback.hidden).toBe(false);
    expect(lockBtn.getAttribute("aria-disabled")).toBe("true");

    // Valid rule name enables lock button
    shadowInput.value = "אבישג";
    shadowInput.dispatchEvent(new Event("input", { bubbles: true }));
    expect(lockBtn.getAttribute("aria-disabled")).toBeNull();

    // Locking saves locally and NEVER invokes onSubmitGuess / network transport
    watchCard?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    expect(onSubmitGuess).not.toHaveBeenCalled();
    expect(root.querySelector<HTMLElement>("#shadow-locked-guess-value")?.textContent).toBe(
      "אבישג",
    );

    // Edit locked shadow guess
    const editBtn = root.querySelector<HTMLButtonElement>("#btn-edit-shadow-guess")!;
    expect(editBtn).not.toBeNull();
    editBtn.click();
    const editInput = root.querySelector<HTMLInputElement>("#inp-shadow-guess")!;
    expect(editInput.value).toBe("אבישג");
    editInput.value = "אוריאל";
    editInput.dispatchEvent(new Event("input", { bubbles: true }));
    root
      .querySelector<HTMLFormElement>("#spectator-watch-card")
      ?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    expect(onSubmitGuess).not.toHaveBeenCalled();
    expect(root.querySelector<HTMLElement>("#shadow-locked-guess-value")?.textContent).toBe(
      "אוריאל",
    );

    // Disables edit/input when paused, at 0s, or finalizing
    inputView.patchRoom({ ...room, isPaused: true });
    expect(root.querySelector<HTMLButtonElement>("#btn-edit-shadow-guess")?.disabled).toBe(true);
    inputView.patchRoom({ ...room, isPaused: false });
    expect(root.querySelector<HTMLButtonElement>("#btn-edit-shadow-guess")?.disabled).toBe(false);
    inputView.updateTimer(0, 30_000);
    expect(root.querySelector<HTMLButtonElement>("#btn-edit-shadow-guess")?.disabled).toBe(true);
    inputView.updateTimer(10_000, 30_000);
    inputView.patchRoom({ ...room, phase: "finalizing", isFinalizingRound: true });
    expect(root.querySelector<HTMLButtonElement>("#btn-edit-shadow-guess")?.disabled).toBe(true);

    inputView.dispose();
    root.replaceChildren();

    // Mid-round joiner also gets shadow play-along practice form with zero transport calls
    const midRoundRoom = createRoomState("MIDR1", { hostPlays: true, roundDurationSec: 30 });
    midRoundRoom.phase = "input";
    midRoundRoom.round = 1;
    midRoundRoom.roundRemainingMs = 20000;
    midRoundRoom.players = {
      host_MIDR1: makePlayer({ id: "host_MIDR1", nickname: "מארח", isHost: true }),
      p_mid: makePlayer({ id: "p_mid", nickname: "מאחר", joinedMidRound: true }),
    };
    const midSubmitSpy = vi.fn(() => false);
    const midView = createInputScreen(midRoundRoom, "player", "p_mid", {
      onSubmitGuess: midSubmitSpy,
      onFinishRoundEarly: vi.fn(),
      onKickPlayer: vi.fn(),
    });
    root.appendChild(midView.element);
    expect(root.querySelector("#mid-round-shadow-card")).not.toBeNull();
    const midShadowInput = root.querySelector<HTMLInputElement>("#inp-shadow-guess")!;
    midShadowInput.value = "תמר";
    midShadowInput.dispatchEvent(new Event("input", { bubbles: true }));
    root
      .querySelector<HTMLFormElement>("#mid-round-shadow-card")
      ?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    expect(midSubmitSpy).not.toHaveBeenCalled();
    expect(root.querySelector<HTMLElement>("#shadow-locked-guess-value")?.textContent).toBe("תמר");
    midView.dispose();
  });

  it("renders local shadow comparison card on Results when spectator locked a shadow guess, and omits it when none was locked", async () => {
    const room = createRoomState("SHDR1", { hostPlays: true, roundDurationSec: 30 });
    room.phase = "results";
    room.round = 1;
    room.constraint = "none";
    room.players = {
      host_SHDR1: makePlayer({ id: "host_SHDR1", nickname: "מארח", isHost: true, score: 100 }),
      p_1: makePlayer({ id: "p_1", nickname: "יעל", score: 70 }),
    };
    room.spectators = {
      spec_1: { id: "spec_1", nickname: "צופה", connected: true, joinedAt: 100 },
    };
    room.roundResults[1] = [
      {
        playerId: "host_SHDR1",
        nickname: "מארח",
        submittedName: "דניאל",
        canonicalName: "דניאל",
        count: 45000,
        status: "valid",
        rank: 1,
        basePoints: 100,
        rarityBonus: 0,
        points: 100,
        rarityTier: "mainstream",
        rarityPct: 20,
        source: "local_db",
      },
      {
        playerId: "p_1",
        nickname: "יעל",
        submittedName: "נועה",
        canonicalName: "נועה",
        count: 55000,
        status: "valid",
        rank: 2,
        basePoints: 70,
        rarityBonus: 0,
        points: 70,
        rarityTier: "mainstream",
        rarityPct: 15,
        source: "local_db",
      },
    ];

    // 1. Without a locked shadow guess -> standard Results screen with no shadow card
    sessionStorage.clear();
    const emptyResView = createResultsScreen(room, "spectator", "spec_1", new Map(), {
      onNextRound: vi.fn(),
      onPlayCue: vi.fn(),
    });
    root.appendChild(emptyResView.element);
    expect(root.querySelector("#shadow-results-card")).toBeNull();
    emptyResView.dispose();
    root.replaceChildren();

    // 2. Lock a shadow guess via input screen, then mount Results screen
    const inputRoom = { ...room, phase: "input" as const, roundRemainingMs: 15000 };
    const inputView = createInputScreen(inputRoom, "spectator", "spec_1", {
      onSubmitGuess: vi.fn(() => false),
      onFinishRoundEarly: vi.fn(),
      onKickPlayer: vi.fn(),
    });
    root.appendChild(inputView.element);
    const shadowInp = root.querySelector<HTMLInputElement>("#inp-shadow-guess")!;
    shadowInp.value = "דניאל";
    shadowInp.dispatchEvent(new Event("input", { bubbles: true }));
    root
      .querySelector<HTMLFormElement>("#spectator-watch-card")
      ?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    inputView.dispose();
    root.replaceChildren();

    const resultsView = createResultsScreen(room, "spectator", "spec_1", new Map(), {
      onNextRound: vi.fn(),
      onPlayCue: vi.fn(),
    });
    root.appendChild(resultsView.element);

    // Wait for async local evaluation to populate `#shadow-results-card`
    await vi.waitFor(() => {
      const card = root.querySelector<HTMLElement>("#shadow-results-card");
      expect(card).not.toBeNull();
      expect(card?.dataset["shadowStatus"]).toBe("duplicate");
    });

    // Duplicate collision notice names the active player who picked דניאל
    const dupNotice = root.querySelector<HTMLElement>("#shadow-duplicate-notice");
    expect(dupNotice?.textContent).toContain("מארח");
    // Official roundResults and leaderboard scores remain untouched
    expect(room.roundResults[1]).toHaveLength(2);
    expect(room.players["host_SHDR1"]?.score).toBe(100);

    resultsView.dispose();
  });

  it("enforces allowSpectators toggle, kick blocklist, locked-room spectating, and updates persistent header spectator badge", async () => {
    type HostCbs = Parameters<typeof createHostTransport>[0];
    let capturedHostCallbacks: HostCbs | null = null;
    vi.mocked(createHostTransport).mockImplementationOnce((callbacks) => {
      capturedHostCallbacks = callbacks;
      return {
        roomCode: "SPEC9",
        status: "ready" as const,
        relayHostToken: "mock_relay_token",
        relayPlayerSenders: {},
        playerReconnectTokens: {},
        start: vi.fn(() => {
          callbacks.onPeerStatusChange("ready", "SPEC9");
        }),
        broadcast: vi.fn(),
        kickPeer: vi.fn(),
        reconnect: vi.fn(),
        dispose: vi.fn(),
      };
    });

    const dispose = mountNamesisApp(root);
    try {
      // Host creates a room
      root.querySelector<HTMLButtonElement>("#btn-create-room")!.click();
      expect(capturedHostCallbacks).not.toBeNull();

      const toggleBtn = root.querySelector<HTMLButtonElement>("#btn-toggle-allow-spectators")!;
      expect(toggleBtn).not.toBeNull();
      expect(toggleBtn.getAttribute("aria-checked")).toBe("true");

      // Persistent header spectator pill is hidden when count is 0 and has no live-region attributes
      const headerPill = root.querySelector<HTMLElement>("#header-spectator-pill")!;
      expect(headerPill.hidden).toBe(true);
      expect(headerPill.getAttribute("role")).toBeNull();
      expect(headerPill.getAttribute("aria-live")).toBeNull();
      expect(headerPill.getAttribute("aria-atomic")).toBeNull();

      const getPoliteAnnouncement = (): string =>
        Array.from(root.querySelectorAll<HTMLElement>('[data-namesis-live-region="polite"]'))
          .map((node) => node.textContent)
          .join("");
      const clearPoliteSlots = (): void => {
        for (const node of root.querySelectorAll<HTMLElement>(
          '[data-namesis-live-region="polite"]',
        )) {
          node.textContent = "";
        }
      };

      // Spectator joins -> accepted with role: "spectator", header pill shows "צופים: 1" and announces once
      clearPoliteSlots();
      const specJoin = capturedHostCallbacks!.onClientJoin(
        "spec_1",
        "צופה א",
        false,
        undefined,
        true,
      );
      expect(specJoin).toMatchObject({ accepted: true, role: "spectator" });
      expect(headerPill.hidden).toBe(false);
      expect(headerPill.textContent).toContain("צופים: 1");
      expect(getPoliteAnnouncement()).toContain("צופה אחד מחובר בחדר");

      // Unrelated header/room updates with the same spectator count do not repeat the spectator announcement
      clearPoliteSlots();
      toggleBtn.click();
      expect(toggleBtn.getAttribute("aria-checked")).toBe("false");
      expect(getPoliteAnnouncement()).not.toContain("צופ");
      const blockedByToggle = capturedHostCallbacks!.onClientJoin(
        "spec_2",
        "צופה ב",
        false,
        undefined,
        true,
      );
      expect(blockedByToggle).toMatchObject({ accepted: false, canSpectate: false });
      expect(getPoliteAnnouncement()).not.toContain("צופ");

      // Re-enable spectators
      toggleBtn.click();
      expect(toggleBtn.getAttribute("aria-checked")).toBe("true");

      // Join a regular player, then kick them -> kicked player cannot rejoin even as spectator
      const playerJoin = capturedHostCallbacks!.onClientJoin("p_kick", "שחקן", false);
      expect(playerJoin).toMatchObject({ accepted: true, role: "player" });

      const kickBtn = Array.from(
        root.querySelectorAll<HTMLButtonElement>('[data-kick-btn="true"]'),
      ).find((btn) => (btn.getAttribute("aria-label") ?? "").includes("שחקן"));
      expect(kickBtn).toBeDefined();
      kickBtn!.click();
      const confirmKickBtn = root.querySelector<HTMLButtonElement>(
        '[data-confirm-kick-player-id="p_kick"]',
      );
      expect(confirmKickBtn).not.toBeNull();
      confirmKickBtn?.click();

      const kickedSpecAttempt = capturedHostCallbacks!.onClientJoin(
        "p_kick",
        "שחקן",
        false,
        undefined,
        true,
      );
      expect(kickedSpecAttempt).toMatchObject({ accepted: false, canSpectate: false });

      // Spectator leaves -> header pill hides again and announces transition to 0
      clearPoliteSlots();
      capturedHostCallbacks!.onClientLeave("spec_1");
      expect(headerPill.hidden).toBe(true);
      expect(getPoliteAnnouncement()).toContain("אין צופים מחוברים בחדר");

      // Lock the room -> regular join gets canSpectate: true, spectator join succeeds
      root.querySelector<HTMLButtonElement>("#btn-lobby-room-lock")!.click();

      const lockedPlayerAttempt = capturedHostCallbacks!.onClientJoin("p_late", "מאחר", false);
      expect(lockedPlayerAttempt).toMatchObject({ accepted: false, canSpectate: true });

      clearPoliteSlots();
      const lockedSpecAttempt = capturedHostCallbacks!.onClientJoin(
        "p_late",
        "מאחר",
        false,
        undefined,
        true,
      );
      expect(lockedSpecAttempt).toMatchObject({ accepted: true, role: "spectator" });
      expect(headerPill.hidden).toBe(false);
      expect(headerPill.textContent).toContain("צופים: 1");
      expect(getPoliteAnnouncement()).toContain("צופה אחד מחובר בחדר");

      // Leaving the room resets spectator tracker without emitting a spectator count announcement
      clearPoliteSlots();
      root.querySelector<HTMLButtonElement>("#btn-exit-room")!.click();
      root.querySelector<HTMLButtonElement>("#btn-confirm-exit")?.click();
      expect(headerPill.hidden).toBe(true);
      expect(getPoliteAnnouncement()).not.toContain("צופ");
    } finally {
      dispose();
    }
  });
});

describe("Ephemeral Emoji Reaction Tray & Overlay", () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    window.history.replaceState({}, "", "/");
    localStorage.clear();
    sessionStorage.clear();
  });

  afterEach(() => {
    container.remove();
    vi.restoreAllMocks();
    vi.useRealTimers();
    window.history.replaceState({}, "", "/");
    localStorage.clear();
    sessionStorage.clear();
  });

  it("renders a 6-emoji RTL reaction tray with >= 44px touch targets on both results and podium screens", () => {
    const room = createRoomState("RCTUI", { hostPlays: true });
    room.phase = "results";
    room.round = 1;
    room.players["p1"] = makePlayer({ id: "p1", nickname: "יעל", score: 100 });
    room.roundResults[1] = [
      {
        playerId: "p1",
        nickname: "יעל",
        submittedName: "אגם",
        canonicalName: "אגם",
        status: "valid",
        count: 420,
        rank: 1,
        basePoints: 100,
        rarityBonus: 0,
        points: 100,
        rarityTier: "rare",
        rarityPct: 80,
        source: "local_db",
      },
    ];

    const onResultsReact = vi.fn();
    const resultsView = createResultsScreen(room, "player", "p1", new Map(), {
      onNextRound: vi.fn(),
      onPlayCue: vi.fn(),
      onSendReaction: onResultsReact,
    });
    container.appendChild(resultsView.element);

    // Skip reveal so post-reveal section with reaction tray is visible
    resultsView.element.querySelector<HTMLButtonElement>("#btn-skip-reveal")?.click();
    const resultsTray = resultsView.element.querySelector<HTMLElement>("#results-reaction-tray");
    expect(resultsTray).not.toBeNull();
    const resultsButtons = Array.from(resultsTray!.querySelectorAll<HTMLButtonElement>("button"));
    expect(resultsButtons).toHaveLength(REACTION_EMOJIS.length);
    for (const [idx, btn] of resultsButtons.entries()) {
      expect(btn.textContent?.trim()).toBe(REACTION_EMOJIS[idx]);
      expect(btn.className).toContain("min-w-[44px]");
      expect(btn.className).toContain("min-h-[44px]");
      expect(btn.getAttribute("aria-label")).toBeTruthy();
    }
    assertButtonAriaLabelsMatchVisibleText(resultsView.element, "results-reactions");

    resultsButtons[0]!.click();
    expect(onResultsReact).toHaveBeenCalledWith("🔥");
    expect(resultsButtons[0]!.getAttribute("aria-pressed")).toBe("true");
    resultsView.dispose();
    container.replaceChildren();

    // Podium screen
    room.phase = "podium";
    const onPodiumReact = vi.fn();
    const podiumView = createPodiumScreen(room, "player", "p1", "https://namesis.app", {
      onPlayAgain: vi.fn(),
      onReturnHome: vi.fn(),
      onNotify: vi.fn(),
      onPlayCue: vi.fn(),
      onSendReaction: onPodiumReact,
    });
    container.appendChild(podiumView.element);

    const podiumTray = podiumView.element.querySelector<HTMLElement>("#podium-reaction-tray");
    expect(podiumTray).not.toBeNull();
    const podiumButtons = Array.from(podiumTray!.querySelectorAll<HTMLButtonElement>("button"));
    expect(podiumButtons).toHaveLength(REACTION_EMOJIS.length);
    assertButtonAriaLabelsMatchVisibleText(podiumView.element, "podium-reactions");
    podiumButtons[4]!.click();
    expect(onPodiumReact).toHaveBeenCalledWith("💎");
    podiumView.dispose?.();
  });

  it("caps floating reaction overlay DOM nodes at 12 and uses pointer-events-none", () => {
    vi.useFakeTimers();
    const origMatchMedia = window.matchMedia;
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));

    try {
      const overlay = createReactionOverlay();
      container.appendChild(overlay.element);
      expect(overlay.element.className).toContain("pointer-events-none");

      for (let i = 0; i < 20; i += 1) {
        overlay.pushBurst({
          playerId: `p_${i}`,
          nickname: `שחקן ${i}`,
          avatarEmoji: "🦊",
          avatarColor: "orange",
          emoji: REACTION_EMOJIS[i % REACTION_EMOJIS.length]!,
          sentAt: Date.now() + i,
        });
      }

      const nodes = overlay.element.querySelectorAll('[data-reaction-node="true"]');
      expect(nodes.length).toBe(MAX_CONCURRENT_REACTION_NODES);
      expect(nodes.length).toBe(12);
      // Oldest 8 were evicted; newest burst (p_19) is present
      expect(overlay.element.querySelector('[data-reaction-player-id="p_0"]')).toBeNull();
      expect(overlay.element.querySelector('[data-reaction-player-id="p_19"]')).not.toBeNull();

      // Auto-cleans after lifetime expires
      vi.advanceTimersByTime(3_000);
      expect(overlay.element.querySelectorAll('[data-reaction-node="true"]').length).toBe(0);

      overlay.dispose();
    } finally {
      window.matchMedia = origMatchMedia;
    }
  });

  it("switches to a static live chip strip under prefers-reduced-motion: reduce", () => {
    vi.useFakeTimers();
    const origMatchMedia = window.matchMedia;
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: query.includes("prefers-reduced-motion"),
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));

    try {
      const overlay = createReactionOverlay();
      container.appendChild(overlay.element);

      overlay.pushBurst({
        playerId: "p_rm_1",
        nickname: "דנה",
        avatarEmoji: "🦉",
        avatarColor: "sky",
        emoji: "🤯",
        sentAt: Date.now(),
      });

      const floatingLayer = overlay.element.querySelector('[data-reaction-layer="floating"]');
      const reducedStrip = overlay.element.querySelector<HTMLElement>(
        '[data-reaction-mode="reduced-motion"]',
      );
      expect(floatingLayer?.childElementCount).toBe(0);
      expect(reducedStrip).not.toBeNull();
      expect(reducedStrip!.getAttribute("role")).toBeNull();
      expect(reducedStrip!.getAttribute("aria-live")).toBeNull();
      expect(reducedStrip!.getAttribute("aria-atomic")).toBeNull();
      expect(reducedStrip!.hidden).toBe(false);
      expect(reducedStrip!.className).toContain("pointer-events-none");
      expect(reducedStrip!.textContent).toContain("🤯");
      expect(reducedStrip!.textContent).toContain("דנה");
      const srLabel = reducedStrip!.querySelector<HTMLElement>(".sr-only");
      expect(srLabel?.textContent).toBe(REACTION_LABELS["🤯"]);

      vi.advanceTimersByTime(3_000);
      expect(reducedStrip!.childElementCount).toBe(0);
      expect(reducedStrip!.hidden).toBe(true);

      overlay.dispose();
    } finally {
      window.matchMedia = origMatchMedia;
    }
  });

  it("exposes sr-only REACTION_LABELS and throttles polite announcements under both default and reduced motion", () => {
    vi.useFakeTimers();
    const origMatchMedia = window.matchMedia;
    let reducedMotion = false;
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: reducedMotion && query.includes("prefers-reduced-motion"),
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));

    const unmountAnnouncer = mountAnnouncerScope(container, "root");
    const getPoliteText = (): string =>
      Array.from(container.querySelectorAll<HTMLElement>('[data-namesis-live-region="polite"]'))
        .map((node) => node.textContent)
        .join("");

    try {
      const overlay = createReactionOverlay();
      container.appendChild(overlay.element);

      // Default motion: announces immediately and renders sr-only label alongside aria-hidden emoji
      overlay.pushBurst({
        playerId: "p_def_1",
        nickname: "נועה",
        avatarEmoji: "🦊",
        avatarColor: "amber",
        emoji: "🔥",
        sentAt: Date.now(),
      });
      const bubble = overlay.element.querySelector<HTMLElement>('[data-reaction-node="true"]')!;
      expect(bubble.querySelector('[aria-hidden="true"]')?.textContent).toBe("🔥");
      expect(bubble.querySelector(".sr-only")?.textContent).toBe(REACTION_LABELS["🔥"]);
      expect(getPoliteText()).toBe(`נועה: ${REACTION_LABELS["🔥"]}`);

      // Rapid bursts within throttle window do not immediately overwrite the polite slot
      overlay.pushBurst({
        playerId: "p_def_2",
        nickname: "דני",
        avatarEmoji: "🦉",
        avatarColor: "sky",
        emoji: "😂",
        sentAt: Date.now(),
      });
      overlay.pushBurst({
        playerId: "p_def_3",
        nickname: "מאיה",
        avatarEmoji: "🐙",
        avatarColor: "violet",
        emoji: "💎",
        sentAt: Date.now(),
      });
      expect(getPoliteText()).toBe(`נועה: ${REACTION_LABELS["🔥"]}`);

      // Once throttle window elapses, queued bursts coalesce into one summary announcement
      vi.advanceTimersByTime(REACTION_ANNOUNCE_THROTTLE_MS);
      expect(getPoliteText()).toBe(`2 תגובות חדשות (מאיה: ${REACTION_LABELS["💎"]})`);

      // Reduced motion also routes through announcePolite() after the throttle window
      vi.advanceTimersByTime(REACTION_ANNOUNCE_THROTTLE_MS);
      reducedMotion = true;
      overlay.pushBurst({
        playerId: "p_rm_2",
        nickname: "אורי",
        avatarEmoji: "🦁",
        avatarColor: "emerald",
        emoji: "👏",
        sentAt: Date.now(),
      });
      expect(getPoliteText()).toBe(`אורי: ${REACTION_LABELS["👏"]}`);

      overlay.dispose();
    } finally {
      unmountAnnouncer();
      window.matchMedia = origMatchMedia;
    }
  });
});

describe("WCAG 2.2 SC 4.1.3 Dynamic Banners & Avatar Randomizer Announcer Routing", () => {
  let root: HTMLDivElement;
  let unmountAnnouncer: () => void;

  const getAnnouncerText = (politeness: "polite" | "assertive"): string => {
    const announcer = getActiveAnnouncerElement();
    if (!announcer) return "";
    return Array.from(
      announcer.querySelectorAll<HTMLElement>(`[data-namesis-live-region="${politeness}"]`),
    )
      .map((n) => n.textContent ?? "")
      .join("");
  };

  beforeEach(() => {
    vi.useFakeTimers();
    document.body.innerHTML = "";
    root = document.createElement("div");
    document.body.appendChild(root);
    unmountAnnouncer = mountAnnouncerScope(root, "root");
  });

  afterEach(() => {
    unmountAnnouncer();
    vi.useRealTimers();
    document.body.innerHTML = "";
  });

  it("strips live-region attributes from #early-finish-confirm-bar and announces warning politely when opened", () => {
    const room = createRoomState("EFAN1", { hostPlays: true, roundDurationSec: 30 });
    room.phase = "input";
    room.round = 1;
    room.roundRemainingMs = 29000;
    room.players["host_1"] = makePlayer({ id: "host_1", nickname: "מארח", isHost: true });
    room.players["p_2"] = makePlayer({ id: "p_2", nickname: "יעל" });
    room.submittedPlayerIds = ["host_1"];

    const inputView = createInputScreen(room, "host", "host_1", {
      onSubmitGuess: vi.fn(),
      onFinishRoundEarly: vi.fn(),
      onKickPlayer: vi.fn(),
    });
    root.appendChild(inputView.element);

    const earlyBtn = root.querySelector<HTMLButtonElement>("#btn-finish-round-early")!;
    const confirmBar = root.querySelector<HTMLElement>("#early-finish-confirm-bar")!;
    expect(confirmBar.getAttribute("role")).toBeNull();
    expect(confirmBar.getAttribute("aria-live")).toBeNull();

    earlyBtn.click();
    expect(confirmBar.hidden).toBe(false);
    expect(getAnnouncerText("polite")).toContain("שחקן 1 טרם הגיש ויקבל 0 נק׳");
    inputView.dispose();
  });

  it("debounces polite #live-constraint-feedback announcements and routes #submit-error-msg assertively", () => {
    const room = createRoomState("LIVEA", { hostPlays: true, roundDurationSec: 30 });
    room.phase = "input";
    room.round = 1;
    room.constraint = "starts_alef";
    room.roundRemainingMs = 30000;
    room.players["p1"] = makePlayer({ id: "p1", nickname: "אני", isHost: true });

    const inputView = createInputScreen(room, "host", "p1", {
      onSubmitGuess: vi.fn(() => true),
      onFinishRoundEarly: vi.fn(),
      onKickPlayer: vi.fn(),
    });
    root.appendChild(inputView.element);

    const inputEl = root.querySelector<HTMLInputElement>("#inp-guess")!;
    const liveFeedbackEl = root.querySelector<HTMLElement>("#live-constraint-feedback")!;
    const submitErrorEl = root.querySelector<HTMLElement>("#submit-error-msg")!;
    const form = inputEl.closest("form")!;

    expect(liveFeedbackEl.getAttribute("aria-live")).toBeNull();
    expect(liveFeedbackEl.getAttribute("role")).toBeNull();
    expect(submitErrorEl.getAttribute("role")).toBeNull();
    expect(submitErrorEl.getAttribute("aria-live")).toBeNull();
    expect(inputEl.getAttribute("aria-describedby")).toBe("live-constraint-feedback");

    // Rapid typing should debounce and not announce immediately
    inputEl.value = "א";
    inputEl.dispatchEvent(new Event("input", { bubbles: true }));
    expect(getAnnouncerText("polite")).toBe("");

    // Switching to a valid name before debounce elapses only announces the final message
    inputEl.value = "אדם";
    inputEl.dispatchEvent(new Event("input", { bubbles: true }));
    vi.advanceTimersByTime(260);
    expect(getAnnouncerText("polite")).toBe(liveFeedbackEl.textContent);

    // Clearing input cancels pending timer and resets deduplication
    inputEl.value = "";
    inputEl.dispatchEvent(new Event("input", { bubbles: true }));

    // Submitting empty form triggers assertive error announcement without role/aria-live on #submit-error-msg
    form.dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));
    expect(submitErrorEl.hidden).toBe(false);
    expect(inputEl.getAttribute("aria-invalid")).toBe("true");
    expect(inputEl.getAttribute("aria-describedby")).toContain("submit-error-msg");
    expect(getAnnouncerText("assertive")).toBe(submitErrorEl.textContent);

    inputView.dispose();
  });

  it("strips live-region attributes from locked submission card and #locked-guess-indicator, and announces cancelEdit politely", () => {
    const room = createRoomState("LCKA1", { hostPlays: true, roundDurationSec: 30 });
    room.phase = "input";
    room.round = 1;
    room.roundRemainingMs = 25000;
    room.players["p1"] = makePlayer({ id: "p1", nickname: "אני", isHost: true });

    const inputView = createInputScreen(room, "host", "p1", {
      onSubmitGuess: vi.fn(() => true),
      onFinishRoundEarly: vi.fn(),
      onKickPlayer: vi.fn(),
    });
    root.appendChild(inputView.element);

    const inputEl = root.querySelector<HTMLInputElement>("#inp-guess")!;
    inputEl.value = "דוד";
    inputEl
      .closest("form")!
      .dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));

    const lockedSection = root.querySelector<HTMLElement>("#guess-card-slot > section")!;
    expect(lockedSection.getAttribute("role")).toBeNull();
    expect(lockedSection.getAttribute("aria-live")).toBeNull();

    // Enter edit mode -> #locked-guess-indicator carries no live attributes
    root.querySelector<HTMLButtonElement>("#btn-edit-guess")!.click();
    const lockedIndicator = root.querySelector<HTMLElement>("#locked-guess-indicator")!;
    expect(lockedIndicator.getAttribute("role")).toBeNull();
    expect(lockedIndicator.getAttribute("aria-live")).toBeNull();

    // Cancel edit -> returns to locked card and announces politely
    root.querySelector<HTMLButtonElement>("#btn-cancel-edit")!.click();
    expect(getAnnouncerText("polite")).toContain("דוד");
    inputView.dispose();
  });

  it("strips live-region attributes from #duplicate-callout-banner and #skipped-round-notice and announces politely on mount", () => {
    // 1. Duplicate callout banner
    const dupRoom = createRoomState("DUPA1", { hostPlays: true, roundsCount: 3 });
    dupRoom.phase = "results";
    dupRoom.round = 1;
    dupRoom.players["p1"] = makePlayer({ id: "p1", nickname: "יעל", isHost: true });
    dupRoom.players["p2"] = makePlayer({ id: "p2", nickname: "תומר" });
    dupRoom.roundResults[1] = [
      {
        playerId: "p1",
        nickname: "יעל",
        submittedName: "נועה",
        canonicalName: "נועה",
        status: "duplicate",
        count: 68000,
        rank: null,
        basePoints: 0,
        rarityBonus: 0,
        points: 0,
        rarityTier: "mainstream",
        rarityPct: 12,
        source: "local_db",
      },
      {
        playerId: "p2",
        nickname: "תומר",
        submittedName: "נועה",
        canonicalName: "נועה",
        status: "duplicate",
        count: 68000,
        rank: null,
        basePoints: 0,
        rarityBonus: 0,
        points: 0,
        rarityTier: "mainstream",
        rarityPct: 12,
        source: "local_db",
      },
    ];

    const dupView = createResultsScreen(dupRoom, "host", "p1", new Map(), {
      onNextRound: vi.fn(),
      onPlayCue: vi.fn(),
    });
    root.appendChild(dupView.element);

    const dupBanner = root.querySelector<HTMLElement>("#duplicate-callout-banner")!;
    expect(dupBanner).not.toBeNull();
    expect(dupBanner.getAttribute("role")).toBeNull();
    expect(dupBanner.getAttribute("aria-live")).toBeNull();
    expect(getAnnouncerText("polite")).toContain("נועה");
    dupView.dispose();

    // 2. Skipped-round notice
    const skipRoom = createRoomState("SKPA1", { hostPlays: true, roundsCount: 3 });
    skipRoom.phase = "results";
    skipRoom.round = 1;
    skipRoom.players["p1"] = makePlayer({ id: "p1", nickname: "יעל", isHost: true });
    skipRoom.roundResults[1] = [];
    skipRoom.skippedRounds = [1];

    const skipView = createResultsScreen(skipRoom, "host", "p1", new Map(), {
      onNextRound: vi.fn(),
      onPlayCue: vi.fn(),
    });
    root.appendChild(skipView.element);

    const skipNotice = root.querySelector<HTMLElement>("#skipped-round-notice")!;
    expect(skipNotice).not.toBeNull();
    expect(skipNotice.getAttribute("role")).toBeNull();
    expect(skipNotice.getAttribute("aria-live")).toBeNull();
    expect(getAnnouncerText("polite")).toContain("הסיבוב דולג על ידי המארח (0 נק׳)");
    skipView.dispose();
  });

  it("announces randomized avatar emoji and ring color in Hebrew via announcePolite across AvatarPicker, Home, and Solo Lobby without moving focus", () => {
    expect(describeAvatar({ emoji: "🦁", color: "amber" })).toBe("אריה, צבע מסגרת ענבר");

    // 1. Standalone AvatarPicker randomize button
    let pickerSelected = { emoji: "🦁" as const, color: "amber" as const };
    const picker = createAvatarPicker({
      id: "test-avatar-picker",
      value: pickerSelected,
      onChange: (next) => {
        pickerSelected = next as typeof pickerSelected;
      },
    });
    root.appendChild(picker.element);
    const pickerRandomBtn = picker.element.querySelector<HTMLButtonElement>(
      '[data-avatar-randomize="true"]',
    )!;
    pickerRandomBtn.focus();
    pickerRandomBtn.click();
    expect(document.activeElement).toBe(pickerRandomBtn);
    expect(getAnnouncerText("polite")).toContain(AVATAR_EMOJI_LABELS[pickerSelected.emoji]);
    expect(getAnnouncerText("polite")).toContain(AVATAR_COLOR_STYLES[pickerSelected.color].label);

    // 2. Home screen #btn-home-avatar-random
    let homeAvatar = { emoji: "🐼" as const, color: "sky" as const };
    const home = createHomeScreen(
      {
        initialRoomCode: "",
        initialNickname: "",
        initialAvatar: homeAvatar,
        isJoining: false,
        errorMessage: "",
        isDeepLinked: false,
      },
      {
        onCreateHostRoom: vi.fn(),
        onSoloQuickPlay: vi.fn(),
        onJoinRoom: vi.fn(),
        onAvatarChange: (next) => {
          homeAvatar = next as typeof homeAvatar;
        },
        onClearDeepLink: vi.fn(),
      },
    );
    root.appendChild(home.element);
    const homeRandomBtn = root.querySelector<HTMLButtonElement>("#btn-home-avatar-random")!;
    homeRandomBtn.focus();
    homeRandomBtn.click();
    expect(document.activeElement).toBe(homeRandomBtn);
    expect(getAnnouncerText("polite")).toContain(AVATAR_EMOJI_LABELS[homeAvatar.emoji]);
    expect(getAnnouncerText("polite")).toContain(AVATAR_COLOR_STYLES[homeAvatar.color].label);
    home.dispose?.();

    // 3. Solo lobby #btn-solo-avatar-random
    const soloRoom = createRoomState("SOLA1", { hostPlays: true });
    soloRoom.players["host_SOLA1"] = makePlayer({
      id: "host_SOLA1",
      nickname: "דני",
      isHost: true,
      avatarEmoji: "🦊",
      avatarColor: "teal",
    });
    let soloAvatar = { emoji: "🦊" as const, color: "teal" as const };
    const soloLobby = createLobbyScreen(
      soloRoom,
      "host",
      "host_SOLA1",
      "ready",
      "https://namesis.app",
      "דני",
      {
        onUpdateSettings: vi.fn(),
        onToggleHostPlays: vi.fn(),
        onHostNicknameChange: vi.fn(),
        onUpdateAvatar: (next) => {
          soloAvatar = next as typeof soloAvatar;
        },
        onAddBot: vi.fn(),
        onKickPlayer: vi.fn(),
        onStartGame: vi.fn(),
        onNotify: vi.fn(),
      },
      { soloMode: true },
    );
    root.appendChild(soloLobby.element);
    const soloRandomBtn = root.querySelector<HTMLButtonElement>("#btn-solo-avatar-random")!;
    soloRandomBtn.focus();
    soloRandomBtn.click();
    expect(document.activeElement).toBe(soloRandomBtn);
    expect(getAnnouncerText("polite")).toContain(AVATAR_EMOJI_LABELS[soloAvatar.emoji]);
    expect(getAnnouncerText("polite")).toContain(AVATAR_COLOR_STYLES[soloAvatar.color].label);
    soloLobby.dispose();

    // 4. Multiplayer lobby #btn-lobby-avatar-random
    const mpRoom = createRoomState("MPA11", { hostPlays: true });
    mpRoom.players["host_MPA11"] = makePlayer({
      id: "host_MPA11",
      nickname: "דני",
      isHost: true,
      avatarEmoji: "🐸",
      avatarColor: "emerald",
    });
    let mpAvatar = { emoji: "🐸" as const, color: "emerald" as const };
    const mpLobby = createLobbyScreen(
      mpRoom,
      "host",
      "host_MPA11",
      "ready",
      "https://namesis.app",
      "דני",
      {
        onUpdateSettings: vi.fn(),
        onToggleHostPlays: vi.fn(),
        onHostNicknameChange: vi.fn(),
        onUpdateAvatar: (next) => {
          mpAvatar = next as typeof mpAvatar;
        },
        onAddBot: vi.fn(),
        onKickPlayer: vi.fn(),
        onStartGame: vi.fn(),
        onNotify: vi.fn(),
      },
    );
    root.replaceChildren(mpLobby.element);
    const mpRandomBtn = root.querySelector<HTMLButtonElement>("#btn-lobby-avatar-random")!;
    mpRandomBtn.focus();
    mpRandomBtn.click();
    expect(document.activeElement).toBe(mpRandomBtn);
    expect(getAnnouncerText("polite")).toContain(AVATAR_EMOJI_LABELS[mpAvatar.emoji]);
    expect(getAnnouncerText("polite")).toContain(AVATAR_COLOR_STYLES[mpAvatar.color].label);
    mpLobby.dispose();
  });
});

describe("Status overlay landmarks and heading hierarchy (WCAG 2.2 SC 1.3.1)", () => {
  let root: HTMLDivElement;

  beforeEach(() => {
    window.history.replaceState({}, "", "/");
    localStorage.clear();
    sessionStorage.clear();
    root = document.createElement("div");
    document.body.innerHTML = "";
    document.body.appendChild(root);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    localStorage.clear();
    sessionStorage.clear();
    window.history.replaceState({}, "", "/");
    document.body.innerHTML = "";
  });

  it("wraps #host-disconnect-banner in a labeled region landmark with <p> title and no <h2> before screen <h1>", () => {
    type HostCallbacksArg = Parameters<typeof createHostTransport>[0];
    let capturedHostCbs: HostCallbacksArg | null = null;
    let activeCode = "";
    vi.mocked(createHostTransport).mockImplementationOnce((callbacks) => {
      capturedHostCbs = callbacks;
      return {
        get status() {
          return "ready" as const;
        },
        get roomCode() {
          return activeCode;
        },
        get relayHostToken() {
          return "tok_landmark_test";
        },
        get relayPlayerSenders() {
          return {};
        },
        get playerReconnectTokens() {
          return {};
        },
        start(code: string) {
          activeCode = code;
          callbacks.onPeerStatusChange("ready", code);
        },
        reconnect: vi.fn(),
        broadcast: vi.fn(),
        kickPeer: vi.fn(),
        dispose: vi.fn(),
      };
    });

    const dispose = mountNamesisApp(root);
    try {
      root.querySelector<HTMLButtonElement>("#btn-create-room")!.click();
      expect(capturedHostCbs).not.toBeNull();

      const bannerWrap = root.querySelector<HTMLElement>("#host-status-banner-wrap")!;
      const bannerEl = root.querySelector<HTMLElement>("#host-disconnect-banner")!;
      const titleEl = root.querySelector<HTMLElement>("#host-disconnect-banner-title")!;

      expect(bannerWrap.getAttribute("role")).toBe("region");
      expect(bannerWrap.getAttribute("aria-label")).toBe("סטטוס חיבור המארח");
      expect(bannerWrap.hidden).toBe(true);

      expect(bannerEl.tagName).toBe("DIV");
      expect(bannerEl.getAttribute("role")).toBeNull();
      expect(bannerEl.getAttribute("aria-live")).toBeNull();
      expect(bannerEl.getAttribute("aria-atomic")).toBeNull();
      expect(titleEl.tagName).toBe("P");

      // Show banner on host disconnect and verify heading order has no <h2> before screen <h1>
      capturedHostCbs!.onPeerStatusChange("offline", activeCode);
      expect(bannerWrap.hidden).toBe(false);
      expect(bannerWrap.contains(titleEl)).toBe(true);

      const headings = Array.from(root.querySelectorAll("h1, h2, h3, h4, h5, h6"));
      expect(headings.length).toBeGreaterThan(0);
      expect(headings[0]?.tagName).toBe("H1");
      expect(bannerWrap.querySelector("h1, h2, h3, h4, h5, h6")).toBeNull();
    } finally {
      dispose();
    }
  });

  it("mounts #toast-banner inside labeled #toast-region, unhides before showPopover, re-hides when idle, and stays non-inert in modals", async () => {
    vi.useFakeTimers();

    const writeTextMock = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: writeTextMock },
    });

    const dispose = mountNamesisApp(root);
    try {
      const toastRegion = root.querySelector<HTMLElement>("#toast-region")!;
      const toastBanner = root.querySelector<HTMLElement>("#toast-banner")!;
      const modalRoot = root.querySelector<HTMLElement>("#modal-root")!;

      expect(toastRegion).not.toBeNull();
      expect(toastRegion.getAttribute("role")).toBe("region");
      expect(toastRegion.getAttribute("aria-label")).toBe("התראות מערכת");
      expect(toastRegion.hidden).toBe(true);
      expect(toastRegion.nextElementSibling).toBe(modalRoot);
      expect(toastBanner.parentElement).toBe(toastRegion);
      expect(toastBanner.getAttribute("role")).toBeNull();
      expect(toastBanner.getAttribute("aria-live")).toBeNull();
      expect(toastBanner.getAttribute("aria-atomic")).toBeNull();

      let hiddenDuringShowPopover: boolean | null = null;
      const showPopoverSpy = vi.fn(() => {
        hiddenDuringShowPopover = Boolean(toastRegion.hidden);
      });
      const hidePopoverSpy = vi.fn();
      Object.defineProperty(toastBanner, "showPopover", {
        configurable: true,
        value: showPopoverSpy,
      });
      Object.defineProperty(toastBanner, "hidePopover", {
        configurable: true,
        value: hidePopoverSpy,
      });

      const muteBtn = root.querySelector<HTMLButtonElement>("#btn-mute")!;
      muteBtn.click();
      expect(showPopoverSpy).toHaveBeenCalledTimes(1);
      expect(hiddenDuringShowPopover).toBe(false);
      expect(toastRegion.hidden).toBe(false);

      // Re-triggering during 200ms fade-out cancels hide timer and keeps #toast-region visible
      vi.advanceTimersByTime(3200);
      expect(toastBanner.classList.contains("opacity-0")).toBe(true);
      expect(toastRegion.hidden).toBe(false);
      vi.advanceTimersByTime(100);
      muteBtn.click();
      vi.advanceTimersByTime(150);
      expect(toastRegion.hidden).toBe(false);

      // Letting the second toast complete fade-out re-hides #toast-region
      vi.advanceTimersByTime(3050);
      expect(toastBanner.classList.contains("opacity-0")).toBe(true);
      vi.advanceTimersByTime(200);
      expect(toastRegion.hidden).toBe(true);

      // Modals keep #toast-region and #toast-banner non-inert, mount toast in dialog, and restore to #toast-region on close
      root.querySelector<HTMLButtonElement>("#btn-create-room")!.click();
      root.querySelector<HTMLButtonElement>("#btn-add-3-bots")!.click();
      root.querySelector<HTMLButtonElement>("#btn-start-game")!.click();
      root.querySelector<HTMLButtonElement>("#btn-room-invite")!.click();
      const dialog = root.querySelector<HTMLDialogElement>("#modal-room-invite")!;
      expect(toastRegion.hasAttribute("inert")).toBe(false);
      expect(toastBanner.hasAttribute("inert")).toBe(false);

      dialog.querySelector<HTMLButtonElement>("#btn-modal-copy-code")!.click();
      await Promise.resolve();
      await Promise.resolve();
      expect(toastBanner.parentElement).toBe(dialog);
      expect(toastRegion.hidden).toBe(true);

      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      expect(toastBanner.parentElement).toBe(toastRegion);
      expect(toastRegion.hidden).toBe(false);

      vi.advanceTimersByTime(3400);
      expect(toastRegion.hidden).toBe(true);
    } finally {
      dispose();
    }

    // Fallback path without Popover API toggles #toast-region.hidden cleanly
    const disposeFallback = mountNamesisApp(root);
    try {
      const fallbackRegion = root.querySelector<HTMLElement>("#toast-region")!;
      const fallbackToast = root.querySelector<HTMLElement>("#toast-banner")!;
      expect(typeof fallbackToast.showPopover).not.toBe("function");
      expect(fallbackRegion.hidden).toBe(true);

      root.querySelector<HTMLButtonElement>("#btn-mute")!.click();
      expect(fallbackRegion.hidden).toBe(false);
      expect(fallbackToast.classList.contains("opacity-100")).toBe(true);

      vi.advanceTimersByTime(3200);
      expect(fallbackToast.classList.contains("opacity-0")).toBe(true);
      vi.advanceTimersByTime(200);
      expect(fallbackRegion.hidden).toBe(true);
    } finally {
      disposeFallback();
    }
  });
});

describe("Guest Inline Nickname Editing in Lobby", () => {
  let root: HTMLDivElement;

  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
    sessionStorage.clear();
    window.history.replaceState({}, "", "/");
    document.body.innerHTML = "";
    root = document.createElement("div");
    document.body.appendChild(root);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    localStorage.clear();
    sessionStorage.clear();
    window.history.replaceState({}, "", "/");
    document.body.innerHTML = "";
  });

  it("toggles inline #inp-guest-nick edit UI, handles Enter/Escape/validation, and preserves focus & draft across SYNC_ROOM patches", () => {
    const room = createRoomState("EDIT1", { hostPlays: true });
    room.players = {
      host_EDIT1: makePlayer({ id: "host_EDIT1", nickname: "מארח", isHost: true }),
      p_guest: makePlayer({ id: "p_guest", nickname: "נועה 2" }),
    };

    const onUpdateNickname = vi.fn();
    const lobby = createLobbyScreen(room, "player", "p_guest", "ready", "https://example.com", "", {
      onUpdateSettings: vi.fn(),
      onToggleHostPlays: vi.fn(),
      onHostNicknameChange: vi.fn(),
      onUpdateAvatar: vi.fn(),
      onUpdateNickname,
      onAddBot: vi.fn(),
      onKickPlayer: vi.fn(),
      onStartGame: vi.fn(),
      onNotify: vi.fn(),
    });
    root.appendChild(lobby.element);

    // Non-host guest sees #btn-edit-guest-nickname beside #btn-lobby-avatar-random
    const editBtn = root.querySelector<HTMLButtonElement>("#btn-edit-guest-nickname");
    const avatarBtn = root.querySelector<HTMLButtonElement>("#btn-lobby-avatar-random");
    expect(editBtn).not.toBeNull();
    expect(avatarBtn).not.toBeNull();
    expect(editBtn?.textContent).toContain("שנה כינוי");
    expect(root.querySelector("#inp-guest-nick")).toBeNull();

    // Open inline edit mode
    editBtn!.click();
    const input = root.querySelector<HTMLInputElement>("#inp-guest-nick");
    const saveBtn = root.querySelector<HTMLButtonElement>("#btn-save-guest-nickname");
    const cancelBtn = root.querySelector<HTMLButtonElement>("#btn-cancel-guest-nickname");
    expect(input).not.toBeNull();
    expect(input?.getAttribute("lang")).toBe("he");
    expect(input?.getAttribute("maxlength")).toBe("18");
    expect(input?.value).toBe("נועה 2");
    expect(document.activeElement).toBe(input);
    expect(saveBtn?.textContent).toBe("שמור");
    expect(cancelBtn?.textContent).toBe("ביטול");
    expect(saveBtn?.className).toContain("min-h-[44px]");
    expect(cancelBtn?.className).toContain("min-h-[44px]");

    // Type a draft, set cursor position, then simulate another player joining (SYNC_ROOM patch)
    input!.value = "נועה החדשה";
    input!.dispatchEvent(new Event("input", { bubbles: true }));
    input!.setSelectionRange(4, 4);

    const updatedRoom: RoomState = {
      ...room,
      version: room.version + 1,
      updatedAt: room.updatedAt + 100,
      players: {
        ...room.players,
        p_other: makePlayer({ id: "p_other", nickname: "איתי" }),
      },
    };
    lobby.patch(updatedRoom, "ready");

    const preservedInput = root.querySelector<HTMLInputElement>("#inp-guest-nick");
    expect(preservedInput).not.toBeNull();
    expect(preservedInput?.value).toBe("נועה החדשה");
    expect(document.activeElement).toBe(preservedInput);
    expect(preservedInput?.selectionStart).toBe(4);
    expect(preservedInput?.selectionEnd).toBe(4);

    // Reject < 2 trimmed characters
    preservedInput!.value = " א ";
    preservedInput!.dispatchEvent(new Event("input", { bubbles: true }));
    root.querySelector<HTMLButtonElement>("#btn-save-guest-nickname")!.click();
    expect(onUpdateNickname).not.toHaveBeenCalled();
    const errorEl = root.querySelector<HTMLElement>("#guest-nick-error");
    expect(errorEl?.hidden).toBe(false);
    expect(document.activeElement?.id).toBe("inp-guest-nick");

    // Escape cancels without calling onUpdateNickname
    root
      .querySelector<HTMLInputElement>("#inp-guest-nick")!
      .dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(onUpdateNickname).not.toHaveBeenCalled();
    expect(root.querySelector("#inp-guest-nick")).toBeNull();
    expect(root.querySelector("#btn-edit-guest-nickname")).not.toBeNull();

    // Reopen and press Enter to save trimmed nickname
    root.querySelector<HTMLButtonElement>("#btn-edit-guest-nickname")!.click();
    const input2 = root.querySelector<HTMLInputElement>("#inp-guest-nick")!;
    input2.value = "  דנה  ";
    input2.dispatchEvent(new Event("input", { bubbles: true }));
    input2.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));

    expect(onUpdateNickname).toHaveBeenCalledTimes(1);
    expect(onUpdateNickname).toHaveBeenCalledWith("דנה");
    expect(root.querySelector("#inp-guest-nick")).toBeNull();

    lobby.dispose();
  });

  it("does not render #btn-edit-guest-nickname for host or spectator rows", () => {
    const room = createRoomState("HOST1", { hostPlays: true });
    room.players = {
      host_HOST1: makePlayer({ id: "host_HOST1", nickname: "מארח", isHost: true }),
    };

    const hostLobby = createLobbyScreen(
      room,
      "host",
      "host_HOST1",
      "ready",
      "https://example.com",
      "מארח",
      {
        onUpdateSettings: vi.fn(),
        onToggleHostPlays: vi.fn(),
        onHostNicknameChange: vi.fn(),
        onUpdateAvatar: vi.fn(),
        onUpdateNickname: vi.fn(),
        onAddBot: vi.fn(),
        onKickPlayer: vi.fn(),
        onStartGame: vi.fn(),
        onNotify: vi.fn(),
      },
    );
    root.appendChild(hostLobby.element);
    expect(root.querySelector("#btn-edit-guest-nickname")).toBeNull();
    expect(root.querySelector("#inp-host-nick")).not.toBeNull();
    hostLobby.dispose();
  });

  it("disambiguates colliding guest nicknames on host and syncs disambiguated nickname into guest player session", async () => {
    type HostCbs = Parameters<typeof createHostTransport>[0];
    let capturedHostCallbacks: HostCbs | null = null;
    const hostBroadcast = vi.fn();

    vi.mocked(createHostTransport).mockImplementationOnce((callbacks) => {
      capturedHostCallbacks = callbacks;
      return {
        roomCode: "NCK88",
        status: "ready" as const,
        relayHostToken: "mock_relay_token",
        relayPlayerSenders: {},
        playerReconnectTokens: {},
        start: vi.fn(() => {
          callbacks.onPeerStatusChange("ready", "NCK88");
        }),
        broadcast: hostBroadcast,
        kickPeer: vi.fn(),
        reconnect: vi.fn(),
        dispose: vi.fn(),
      };
    });

    const hostRoot = document.createElement("div");
    root.appendChild(hostRoot);
    const disposeHost = mountNamesisApp(hostRoot);
    try {
      hostRoot.querySelector<HTMLButtonElement>("#btn-create-room")!.click();
      expect(capturedHostCallbacks).not.toBeNull();

      capturedHostCallbacks!.onClientJoin("p_1", "נועה", false);
      capturedHostCallbacks!.onClientJoin("p_2", "דנה", false);

      // Guest p_2 tries to rename to "נועה" (taken by p_1) -> host disambiguates to "נועה 2"
      hostBroadcast.mockClear();
      capturedHostCallbacks!.onClientUpdateNickname?.("p_2", "  נועה  ");

      expect(hostBroadcast).toHaveBeenCalledTimes(1);
      const broadcastedRoom = hostBroadcast.mock.calls[0]![0] as RoomState;
      expect(broadcastedRoom.players["p_2"]?.nickname).toBe("נועה 2");
      expect(hostRoot.querySelector("#player-list")?.textContent).toContain("נועה 2");
    } finally {
      disposeHost();
    }

    // Now verify guest-side inline edit + session persistence + SYNC_ROOM disambiguation sync
    type ClientCbs = Parameters<typeof createClientTransport>[0];
    let capturedClientCallbacks: ClientCbs | null = null;
    const mockUpdateNickname = vi.fn(() => true);

    vi.mocked(createClientTransport).mockImplementationOnce((callbacks) => {
      capturedClientCallbacks = callbacks;
      return {
        status: "ready" as const,
        isLocalTab: false,
        reconnectState: { state: "idle", attempt: 0, maxAttempts: 3, reason: null },
        connect: vi.fn((code, playerId, nickname) => {
          const initialRoom = createRoomState(code, { hostPlays: true });
          initialRoom.players = {
            [`host_${code}`]: makePlayer({ id: `host_${code}`, nickname: "מארח", isHost: true }),
            p_other: makePlayer({ id: "p_other", nickname: "נועה" }),
            [playerId]: makePlayer({ id: playerId, nickname }),
          };
          callbacks.onStatusChange("ready");
          callbacks.onJoinAck({
            type: "JOIN_ACK",
            playerId,
            accepted: true,
            role: "player",
            assignedNickname: nickname,
            reconnectToken: "a".repeat(64),
            room: initialRoom,
          });
        }),
        reconnect: vi.fn(() => true),
        updateAvatar: vi.fn(() => true),
        updateNickname: mockUpdateNickname,
        submitGuess: vi.fn(async () => true),
        leave: vi.fn(),
        dispose: vi.fn(),
      };
    });

    const guestRoot = document.createElement("div");
    root.appendChild(guestRoot);
    const disposeGuest = mountNamesisApp(guestRoot);
    try {
      const roomInput = guestRoot.querySelector<HTMLInputElement>("#inp-room")!;
      const nickInput = guestRoot.querySelector<HTMLInputElement>("#inp-nick")!;
      roomInput.value = "NCK88";
      roomInput.dispatchEvent(new Event("input", { bubbles: true }));
      nickInput.value = "דנה";
      nickInput.dispatchEvent(new Event("input", { bubbles: true }));
      guestRoot.querySelector<HTMLButtonElement>("#btn-join-room")!.click();

      expect(capturedClientCallbacks).not.toBeNull();
      const editBtn = guestRoot.querySelector<HTMLButtonElement>("#btn-edit-guest-nickname");
      expect(editBtn).not.toBeNull();
      editBtn!.click();

      const inlineInput = guestRoot.querySelector<HTMLInputElement>("#inp-guest-nick")!;
      inlineInput.value = "נועה";
      inlineInput.dispatchEvent(new Event("input", { bubbles: true }));
      guestRoot.querySelector<HTMLButtonElement>("#btn-save-guest-nickname")!.click();

      expect(mockUpdateNickname).toHaveBeenCalledTimes(1);
      expect(mockUpdateNickname).toHaveBeenCalledWith("נועה");

      const sessionAfterLocalSave = loadPlayerSession();
      expect(sessionAfterLocalSave?.nickname).toBe("נועה");
      const guestId = sessionAfterLocalSave!.playerId;

      // Host broadcasts SYNC_ROOM with disambiguated nickname "נועה 2"
      const syncedRoom = createRoomState("NCK88", { hostPlays: true });
      syncedRoom.version = 10;
      syncedRoom.updatedAt = Date.now() + 500;
      syncedRoom.players = {
        host_NCK88: makePlayer({ id: "host_NCK88", nickname: "מארח", isHost: true }),
        p_other: makePlayer({ id: "p_other", nickname: "נועה" }),
        [guestId]: makePlayer({ id: guestId, nickname: "נועה 2" }),
      };
      capturedClientCallbacks!.onRoomSync(syncedRoom, Date.now());

      expect(guestRoot.querySelector("#player-list")?.textContent).toContain("נועה 2");
      expect(loadPlayerSession()?.nickname).toBe("נועה 2");
    } finally {
      disposeGuest();
    }
  });
});

describe("Shared kickPlayerButton & roundBadges helpers", () => {
  it("createKickPlayerButton builds a 44px X button with base classes, dataset, aria-label, and click handler", () => {
    const onClick = vi.fn();
    const btn = createKickPlayerButton({
      nickname: "נועה",
      dataset: { kickBtn: "true" },
      onClick,
    });

    expect(btn.tagName).toBe("BUTTON");
    expect(btn.getAttribute("type")).toBe("button");
    expect(btn.getAttribute("aria-label")).toBe("הסרת שחקן נועה");
    expect(btn.hasAttribute("title")).toBe(false);
    expect(btn.dataset.kickBtn).toBe("true");
    expect(btn.className).toContain("min-h-[44px]");
    expect(btn.className).toContain("min-w-[44px]");
    expect(btn.className).not.toContain("-my-1.5");
    expect(btn.querySelector("svg")).not.toBeNull();

    btn.click();
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it("createKickPlayerButton applies optional extraClassName, title, and kickPlayerId dataset", () => {
    const onClick = vi.fn();
    const btn = createKickPlayerButton({
      nickname: "דניאל",
      dataset: { kickPlayerId: "p_42" },
      extraClassName: "-my-1.5 -me-1.5",
      title: "הסרת שחקן מהחדר",
      onClick,
    });

    expect(btn.getAttribute("aria-label")).toBe("הסרת שחקן דניאל");
    expect(btn.getAttribute("title")).toBe("הסרת שחקן מהחדר");
    expect(btn.dataset.kickPlayerId).toBe("p_42");
    expect(btn.className).toContain("min-h-[44px]");
    expect(btn.className).toContain("-my-1.5");
    expect(btn.className).toContain("-me-1.5");

    btn.click();
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it("getStandingsKickSignature is order-independent and changes when armedPlayerId or player fields change", () => {
    const p1 = makePlayer({ id: "p1", nickname: "נועה", score: 120, isHost: true });
    const p2 = makePlayer({ id: "p2", nickname: "דניאל", score: 90, connected: true });

    const sigA = getStandingsKickSignature([p1, p2], null);
    const sigB = getStandingsKickSignature([p2, p1], null);
    expect(sigA).toBe(sigB);

    expect(getStandingsKickSignature([p1, p2], "p2")).not.toBe(sigA);
    expect(getStandingsKickSignature([p1, { ...p2, score: 95 }], null)).not.toBe(sigA);
    expect(getStandingsKickSignature([p1, { ...p2, connected: false }], null)).not.toBe(sigA);
    expect(getStandingsKickSignature([p1, { ...p2, ready: true }], null)).not.toBe(sigA);
  });

  it("reconcileStandingsKickRender skips unchanged signatures, bypasses skip for focus targets, and disarms disconnected players", () => {
    const container = document.createElement("ul");
    const onStateChange = vi.fn();
    const controller = createKickConfirmationController({
      enabled: false,
      container,
      getArmedRow: () => null,
      onStateChange,
    });

    const host = makePlayer({ id: "host", nickname: "מארח", isHost: true });
    const guest = makePlayer({ id: "p2", nickname: "דניאל", connected: true });

    // Initial render
    const first = reconcileStandingsKickRender({
      players: [host, guest],
      controller,
      lastSignature: null,
    });
    expect(first.shouldRender).toBe(true);

    // Identical state -> skip render
    const second = reconcileStandingsKickRender({
      players: [host, guest],
      controller,
      lastSignature: first.signature,
    });
    expect(second.shouldRender).toBe(false);
    expect(second.signature).toBe(first.signature);

    // Focus target override bypasses skip even when signature matches
    expect(
      reconcileStandingsKickRender({
        players: [host, guest],
        controller,
        lastSignature: first.signature,
        focusConfirmForId: "p2",
      }).shouldRender,
    ).toBe(true);
    expect(
      reconcileStandingsKickRender({
        players: [host, guest],
        controller,
        lastSignature: first.signature,
        focusKickForId: "p2",
      }).shouldRender,
    ).toBe(true);

    // Arm guest, then disconnect -> reconcile disarms immediately and forces re-render
    controller.arm("p2");
    const armed = reconcileStandingsKickRender({
      players: [host, guest],
      controller,
      lastSignature: first.signature,
    });
    expect(armed.shouldRender).toBe(true);
    expect(controller.getArmedPlayerId()).toBe("p2");

    const disconnected = reconcileStandingsKickRender({
      players: [host, { ...guest, connected: false }],
      controller,
      lastSignature: armed.signature,
    });
    expect(controller.getArmedPlayerId()).toBeNull();
    expect(disconnected.shouldRender).toBe(true);

    controller.dispose();
  });

  it("createStandingsKickControls enforces host guard and applies shared standings preset options", () => {
    const container = document.createElement("ul");
    const controller = createKickConfirmationController({
      enabled: false,
      container,
      getArmedRow: () => null,
      onStateChange: vi.fn(),
    });
    const onKick = vi.fn();

    const host = makePlayer({ id: "host", nickname: "מארח", isHost: true });
    const guest = makePlayer({ id: "p2", nickname: "דניאל", connected: true });

    // Non-host viewer cannot kick anyone
    expect(
      createStandingsKickControls({
        player: guest,
        canHostKick: false,
        controller,
        onKick,
      }),
    ).toEqual({ isArmed: false, controls: null });

    // Host cannot kick themselves
    expect(
      createStandingsKickControls({
        player: host,
        canHostKick: true,
        controller,
        onKick,
      }),
    ).toEqual({ isArmed: false, controls: null });

    // Unarmed guest button gets shared standings classes and localized title
    const unarmed = createStandingsKickControls({
      player: guest,
      canHostKick: true,
      controller,
      onKick,
    });
    expect(unarmed.isArmed).toBe(false);
    expect(unarmed.controls).not.toBeNull();
    expect(unarmed.controls?.className).toContain("-my-1.5");
    expect(unarmed.controls?.className).toContain("-me-1.5");
    expect(unarmed.controls?.getAttribute("title")).toBe(t("results.kickPlayerTitle"));

    // Armed guest renders confirm/cancel group with shared armed group classes
    controller.arm("p2");
    const armed = createStandingsKickControls({
      player: guest,
      canHostKick: true,
      controller,
      onKick,
    });
    expect(armed.isArmed).toBe(true);
    expect(armed.controls?.dataset.kickConfirmGroup).toBe("p2");
    expect(armed.controls?.className).toContain("-my-1.5");
    expect(armed.controls?.className).toContain("-me-1");

    controller.dispose();
  });

  it("requires two-tap confirmation across Lobby, Results, and Podium with Cancel, Escape, outside-tap, and timeout disarmament", () => {
    vi.useFakeTimers();
    const root = document.createElement("div");
    document.body.appendChild(root);
    try {
      // 1. Lobby: connected human requires 2 taps, bot kicks in 1 tap, Cancel/Escape/timeout disarm cleanly
      const onKickLobby = vi.fn();
      const lobbyRoom = createRoomState("TWO01", { hostPlays: true });
      lobbyRoom.players["host_TWO01"] = makePlayer({
        id: "host_TWO01",
        nickname: "מארח",
        isHost: true,
      });
      lobbyRoom.players["p_noa"] = makePlayer({ id: "p_noa", nickname: "נועה", connected: true });
      lobbyRoom.players["bot_1"] = makePlayer({
        id: "bot_1",
        nickname: "בוט",
        isBot: true,
        connected: true,
      });

      const lobbyView = createLobbyScreen(
        lobbyRoom,
        "host",
        "host_TWO01",
        "ready",
        "https://namesis.app/",
        "מארח",
        {
          onUpdateSettings: vi.fn(),
          onToggleHostPlays: vi.fn(),
          onHostNicknameChange: vi.fn(),
          onAddBot: vi.fn(),
          onKickPlayer: onKickLobby,
          onStartGame: vi.fn(),
          onNotify: vi.fn(),
        },
      );
      root.replaceChildren(lobbyView.element);

      // Bot kicks in a single tap
      root.querySelector<HTMLButtonElement>('[data-kick-player-id="bot_1"]')!.click();
      expect(onKickLobby).toHaveBeenCalledTimes(1);
      expect(onKickLobby).toHaveBeenCalledWith("bot_1");
      onKickLobby.mockClear();

      // Connected human arms on first tap
      const lobbyKickNoa = root.querySelector<HTMLButtonElement>('[data-kick-player-id="p_noa"]')!;
      lobbyKickNoa.click();
      expect(onKickLobby).not.toHaveBeenCalled();
      const lobbyConfirmNoa = root.querySelector<HTMLButtonElement>(
        '[data-confirm-kick-player-id="p_noa"]',
      )!;
      const lobbyCancelNoa = root.querySelector<HTMLButtonElement>(
        '[data-cancel-kick-player-id="p_noa"]',
      )!;
      expect(lobbyConfirmNoa.textContent).toBe("אשר הסרה");
      expect(lobbyCancelNoa.textContent).toBe("ביטול");
      expect(lobbyConfirmNoa.className).toContain("min-h-[44px]");
      expect(lobbyCancelNoa.className).toContain("min-h-[44px]");
      expect(document.activeElement).toBe(lobbyConfirmNoa);

      // Cancel button disarms and restores focus
      lobbyCancelNoa.click();
      expect(onKickLobby).not.toHaveBeenCalled();
      expect(root.querySelector('[data-confirm-kick-player-id="p_noa"]')).toBeNull();
      expect(document.activeElement).toBe(
        root.querySelector<HTMLButtonElement>('[data-kick-player-id="p_noa"]'),
      );

      // Escape key disarms and restores focus
      root.querySelector<HTMLButtonElement>('[data-kick-player-id="p_noa"]')!.click();
      const armedConfirm = root.querySelector<HTMLButtonElement>(
        '[data-confirm-kick-player-id="p_noa"]',
      )!;
      armedConfirm.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
      expect(onKickLobby).not.toHaveBeenCalled();
      expect(root.querySelector('[data-confirm-kick-player-id="p_noa"]')).toBeNull();
      expect(document.activeElement).toBe(
        root.querySelector<HTMLButtonElement>('[data-kick-player-id="p_noa"]'),
      );

      // Armed confirmation persists indefinitely without auto-disarming (WCAG 2.2 SC 2.2.1)
      root.querySelector<HTMLButtonElement>('[data-kick-player-id="p_noa"]')!.click();
      expect(root.querySelector('[data-confirm-kick-player-id="p_noa"]')).not.toBeNull();
      vi.advanceTimersByTime(30_000);
      expect(onKickLobby).not.toHaveBeenCalled();
      expect(root.querySelector('[data-confirm-kick-player-id="p_noa"]')).not.toBeNull();
      root.querySelector<HTMLButtonElement>('[data-cancel-kick-player-id="p_noa"]')!.click();
      expect(root.querySelector('[data-confirm-kick-player-id="p_noa"]')).toBeNull();

      lobbyView.dispose();

      // 2. Results: Escape and timeout disarm cleanly
      const onKickResults = vi.fn();
      const resRoom = createRoomState("TWO02", { hostPlays: true, roundsCount: 3 });
      resRoom.phase = "results";
      resRoom.round = 1;
      resRoom.roundResults[1] = [];
      resRoom.players["host_TWO02"] = makePlayer({
        id: "host_TWO02",
        nickname: "מארח",
        isHost: true,
        score: 100,
      });
      resRoom.players["p_dan"] = makePlayer({ id: "p_dan", nickname: "דניאל", score: 70 });

      const resView = createResultsScreen(resRoom, "host", "host_TWO02", new Map(), {
        onNextRound: vi.fn(),
        onPlayCue: vi.fn(),
        onKickPlayer: onKickResults,
      });
      root.replaceChildren(resView.element);

      root.querySelector<HTMLButtonElement>('[data-kick-player-id="p_dan"]')!.click();
      expect(onKickResults).not.toHaveBeenCalled();
      expect(root.querySelector('[data-confirm-kick-player-id="p_dan"]')).not.toBeNull();
      root
        .querySelector<HTMLButtonElement>('[data-confirm-kick-player-id="p_dan"]')!
        .dispatchEvent(
          new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
        );
      expect(root.querySelector('[data-confirm-kick-player-id="p_dan"]')).toBeNull();
      expect(onKickResults).not.toHaveBeenCalled();
      resView.dispose();

      // 3. Podium: outside pointerdown disarms without kicking
      const onKickPodium = vi.fn();
      resRoom.phase = "podium";
      const podView = createPodiumScreen(
        resRoom,
        "host",
        "host_TWO02",
        "https://namesis.app/?room=TWO02",
        {
          onPlayAgain: vi.fn(),
          onReturnHome: vi.fn(),
          onNotify: vi.fn(),
          onPlayCue: vi.fn(),
          onKickPlayer: onKickPodium,
        },
      );
      root.replaceChildren(podView.element);

      root.querySelector<HTMLButtonElement>('[data-kick-player-id="p_dan"]')!.click();
      expect(onKickPodium).not.toHaveBeenCalled();
      expect(root.querySelector('[data-confirm-kick-player-id="p_dan"]')).not.toBeNull();
      document.body.dispatchEvent(new Event("pointerdown", { bubbles: true }));
      expect(root.querySelector('[data-confirm-kick-player-id="p_dan"]')).toBeNull();
      expect(onKickPodium).not.toHaveBeenCalled();
      podView.dispose?.();
    } finally {
      root.remove();
      vi.useRealTimers();
    }
  });

  it("supports instant toast unblock, Lobby blocked-players banner unblock/clear-all/expiry, and Room Lock unlock toast notice", () => {
    vi.useFakeTimers();
    const root = document.createElement("div");
    document.body.appendChild(root);
    try {
      window.history.replaceState({}, "", "/");
      localStorage.clear();
      sessionStorage.clear();
      const hostTransportMock = vi.mocked(createHostTransport);
      hostTransportMock.mockClear();

      const dispose = mountNamesisApp(root);
      root.querySelector<HTMLButtonElement>("#btn-create-room")!.click();
      const hostCallbacks = hostTransportMock.mock.calls[0]![0];

      // Join 3 human players
      expect(hostCallbacks.onClientJoin("p_tomer", "תומר", false).accepted).toBe(true);
      expect(hostCallbacks.onClientJoin("p_maya", "מאיה", false).accepted).toBe(true);
      expect(hostCallbacks.onClientJoin("p_amit", "עמית", false).accepted).toBe(true);

      // 1. Kick "תומר" (2-tap) -> toast shows "בטל חסימה" & Lobby banner lists "תומר"
      root.querySelector<HTMLButtonElement>('[data-kick-player-id="p_tomer"]')!.click();
      root.querySelector<HTMLButtonElement>('[data-confirm-kick-player-id="p_tomer"]')!.click();

      const toastActionBtn = root.querySelector<HTMLButtonElement>(
        '#toast-banner button[data-toast-action="true"]',
      )!;
      expect(toastActionBtn).not.toBeNull();
      expect(toastActionBtn.textContent).toBe("בטל חסימה");
      expect(toastActionBtn.className).toContain("min-h-[44px]");

      const banner = root.querySelector<HTMLElement>("#lobby-blocked-players-banner")!;
      expect(banner.hidden).toBe(false);
      expect(banner.textContent).toContain("תומר");

      // While blocked, neither original playerId nor same nickname can rejoin
      expect(hostCallbacks.onClientJoin("p_tomer", "אחר", false).accepted).toBe(false);
      expect(hostCallbacks.onClientJoin("p_tomer_new", "תומר", false).accepted).toBe(false);

      // Tap toast "בטל חסימה" -> removes both playerId and nickname blocks and hides banner
      toastActionBtn.click();
      expect(banner.hidden).toBe(true);
      expect(root.querySelector("#toast-banner")?.textContent).toContain("שוחרר/ה מחסימה");
      expect(hostCallbacks.onClientJoin("p_tomer_new", "תומר", false).accepted).toBe(true);

      // 2. Kick "מאיה" and "עמית" -> banner shows both with per-player unblock & "בטל הכל"
      root.querySelector<HTMLButtonElement>('[data-kick-player-id="p_maya"]')!.click();
      root.querySelector<HTMLButtonElement>('[data-confirm-kick-player-id="p_maya"]')!.click();
      root.querySelector<HTMLButtonElement>('[data-kick-player-id="p_amit"]')!.click();
      root.querySelector<HTMLButtonElement>('[data-confirm-kick-player-id="p_amit"]')!.click();

      expect(banner.hidden).toBe(false);
      expect(banner.textContent).toContain("שחקנים חסומים זמנית (2)");
      const clearAllBtn = banner.querySelector<HTMLButtonElement>("#btn-unblock-all-players")!;
      expect(clearAllBtn).not.toBeNull();
      expect(clearAllBtn.className).toContain("min-h-[44px]");

      // Per-player unblock on "מאיה" leaves "עמית" blocked
      banner.querySelector<HTMLButtonElement>('[data-unblock-player-id="p_maya"]')!.click();
      expect(banner.hidden).toBe(false);
      expect(banner.textContent).not.toContain("מאיה");
      expect(banner.textContent).toContain("עמית");
      expect(hostCallbacks.onClientJoin("p_maya_new", "מאיה", false).accepted).toBe(true);
      expect(hostCallbacks.onClientJoin("p_amit_new", "עמית", false).accepted).toBe(false);

      // Re-kick "מאיה" and tap clear-all "בטל הכל" -> unblocks both at once
      root.querySelector<HTMLButtonElement>('[data-kick-player-id="p_maya_new"]')!.click();
      root.querySelector<HTMLButtonElement>('[data-confirm-kick-player-id="p_maya_new"]')!.click();
      expect(banner.textContent).toContain("שחקנים חסומים זמנית (2)");
      banner.querySelector<HTMLButtonElement>("#btn-unblock-all-players")!.click();
      expect(banner.hidden).toBe(true);
      expect(hostCallbacks.onClientJoin("p_maya_new", "מאיה", false).accepted).toBe(true);
      expect(hostCallbacks.onClientJoin("p_amit_new", "עמית", false).accepted).toBe(true);

      // 3. Locking and unlocking room clears active block and notes it in the toast
      root.querySelector<HTMLButtonElement>('[data-kick-player-id="p_amit_new"]')!.click();
      root.querySelector<HTMLButtonElement>('[data-confirm-kick-player-id="p_amit_new"]')!.click();
      const lockBtn = root.querySelector<HTMLButtonElement>("#btn-lobby-room-lock")!;
      lockBtn.click(); // Lock
      lockBtn.click(); // Unlock -> clears "עמית" block
      expect(root.querySelector("#toast-banner")?.textContent).toContain(
        "וכל החסימות הזמניות בוטלו",
      );
      expect(banner.hidden).toBe(true);
      expect(hostCallbacks.onClientJoin("p_amit_after_lock", "עמית", false).accepted).toBe(true);

      // 4. Banner auto-hides when block TTL expires
      root.querySelector<HTMLButtonElement>('[data-kick-player-id="p_amit_after_lock"]')!.click();
      root
        .querySelector<HTMLButtonElement>('[data-confirm-kick-player-id="p_amit_after_lock"]')!
        .click();
      expect(banner.hidden).toBe(false);
      vi.advanceTimersByTime(5 * 60 * 1000 + 200);
      expect(banner.hidden).toBe(true);

      dispose();
    } finally {
      root.remove();
      window.history.replaceState({}, "", "/");
      localStorage.clear();
      sessionStorage.clear();
      vi.useRealTimers();
    }
  });

  it("RARITY_TIER_META and getRarityTierBadge expose all 5 tiers and support legendary border override", () => {
    expect(Object.keys(RARITY_TIER_META)).toEqual([
      "legendary",
      "very_rare",
      "rare",
      "familiar",
      "mainstream",
    ]);
    expect(RARITY_TIER_META.legendary.label).toBe("אגדי 💎");
    expect(RARITY_TIER_META.legendary.badgeClass).toContain("border-violet-400/55");
    expect(RARITY_TIER_META.legendary.barClass).toContain("from-amber-300");

    const defaultLegendary = getRarityTierBadge("legendary");
    expect(defaultLegendary).toEqual({
      text: "אגדי 💎",
      className: "border-violet-400/55 bg-violet-500/20 text-violet-200",
    });

    const podiumLegendary = getRarityTierBadge("legendary", {
      legendaryBorderClass: "border-violet-400/50",
    });
    expect(podiumLegendary).toEqual({
      text: "אגדי 💎",
      className: "border-violet-400/50 bg-violet-500/20 text-violet-200",
    });

    const nonLegendary = getRarityTierBadge("rare", {
      legendaryBorderClass: "border-violet-400/50",
    });
    expect(nonLegendary).toEqual({
      text: "נדיר 🌟",
      className: RARITY_TIER_META.rare.badgeClass,
    });
  });

  it("getNonValidStatusBadge returns exact labels/classes and supports duplicate customization", () => {
    expect(getNonValidStatusBadge("invalid_constraint")).toEqual({
      text: "לא עמד באילוץ",
      className: "border-amber-400/40 bg-amber-500/15 text-amber-200",
    });
    expect(getNonValidStatusBadge("not_found")).toEqual({
      text: "לא נמצא במאגר",
      className: "border-rose-400/40 bg-rose-500/15 text-rose-200",
    });
    expect(getNonValidStatusBadge("no_submission")).toEqual({
      text: "לא הוגש שם",
      className: "border-slate-600/60 bg-slate-800/80 text-slate-300",
    });
    expect(getNonValidStatusBadge("duplicate")).toEqual({
      text: "💥 כפילות",
      className: "border-pink-400/45 bg-pink-500/15 text-pink-200",
    });
    expect(
      getNonValidStatusBadge("duplicate", {
        duplicate: {
          text: "כפילות 💥",
          className: "border-rose-400/45 bg-rose-500/20 text-rose-200",
        },
      }),
    ).toEqual({
      text: "כפילות 💥",
      className: "border-rose-400/45 bg-rose-500/20 text-rose-200",
    });
  });
});

describe("room sync DOM memoization & layout read guards", () => {
  const buildPlayer = (index: number): Player => ({
    id: `p_${String(index).padStart(2, "0")}`,
    nickname: `שחקן ${index}`,
    isHost: index === 1,
    isBot: index > 1 && index % 2 === 0,
    avatarEmoji: AVATAR_EMOJIS[index % AVATAR_EMOJIS.length],
    avatarColor: AVATAR_COLORS[index % AVATAR_COLORS.length],
    connected: true,
    score: (25 - index) * 25,
    streak: index % 3,
    bestRarityCount: index * 10,
    firstPlaceCount: index === 1 ? 2 : 0,
    validRounds: 1,
    joinedMidRound: false,
  });

  const buildManyPlayerRoom = (count: number, phase: RoomState["phase"]): RoomState => {
    const room = createRoomState("MEMO1", {
      roundsCount: 5,
      roundDurationSec: 30,
      constraintMode: "classic",
      hostPlays: true,
    });
    room.phase = phase;
    room.round = 1;
    room.roundTotalDurationMs = 30_000;
    room.players = {};
    for (let i = 1; i <= count; i++) {
      const player = buildPlayer(i);
      room.players[player.id] = player;
    }
    if (phase === "results" || phase === "podium") {
      room.roundResults[1] = Object.values(room.players).map(
        (p, idx): RoundResult => ({
          playerId: p.id,
          nickname: p.nickname,
          submittedName: "עתליה",
          canonicalName: "עתליה",
          status: "valid",
          count: 100 + idx * 10,
          rank: idx + 1,
          basePoints: Math.max(25, 100 - idx * 10),
          points: Math.max(25, 100 - idx * 10),
          rarityBonus: 0,
          rarityPct: Math.max(10, 95 - idx * 3),
          rarityTier: "very_rare",
          source: "local_db",
        }),
      );
    }
    return room;
  };

  afterEach(() => {
    document.body.innerHTML = "";
    document.documentElement.style.removeProperty("--namesis-scroll-padding-bottom");
    vi.restoreAllMocks();
  });

  it("Host Lobby skips getBoundingClientRect and identical CSS writes on unchanged patches (without ResizeObserver) and updates on canStart changes", () => {
    const origRO = globalThis.ResizeObserver;
    // Ensure ResizeObserver is absent to test jsdom fallback path
    Reflect.deleteProperty(globalThis, "ResizeObserver");

    try {
      const root = document.createElement("div");
      document.body.appendChild(root);

      const room = buildManyPlayerRoom(1, "lobby");
      const lobby = createLobbyScreen(
        room,
        "host",
        "p_01",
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
      root.appendChild(lobby.element);

      const stickyBar = root.querySelector<HTMLElement>("#lobby-start-bar");
      expect(stickyBar).not.toBeNull();

      let mockedHeight = 110;
      const rectSpy = vi.spyOn(stickyBar!, "getBoundingClientRect").mockImplementation(
        () =>
          ({
            height: mockedHeight,
            width: 800,
            top: 0,
            left: 0,
            right: 800,
            bottom: mockedHeight,
            x: 0,
            y: 0,
            toJSON: () => ({}),
          }) as DOMRect,
      );
      const setPropertySpy = vi.spyOn(document.documentElement.style, "setProperty");

      // 20 unchanged host lobby patches -> 0 layout reads and 0 CSS writes
      for (let i = 0; i < 20; i++) {
        lobby.patch(structuredClone(room), "ready");
      }
      expect(rectSpy).toHaveBeenCalledTimes(0);
      expect(setPropertySpy).toHaveBeenCalledTimes(0);

      // Toggling canStart from false -> true triggers exactly 1 layout read and 1 CSS write
      const twoPlayerRoom = buildManyPlayerRoom(2, "lobby");
      mockedHeight = 84;
      lobby.patch(twoPlayerRoom, "ready");
      expect(rectSpy).toHaveBeenCalledTimes(1);
      expect(setPropertySpy).toHaveBeenCalledTimes(1);
      expect(
        document.documentElement.style.getPropertyValue("--namesis-scroll-padding-bottom"),
      ).toBe("100px");

      // Toggling canStart back to false with unchanged bar height reads once but skips redundant CSS write
      lobby.patch(structuredClone(room), "ready");
      expect(rectSpy).toHaveBeenCalledTimes(2);
      expect(setPropertySpy).toHaveBeenCalledTimes(1);

      lobby.dispose();
    } finally {
      if (origRO !== undefined) {
        globalThis.ResizeObserver = origRO;
      }
    }
  });

  it("Host Lobby skips syncScrollPaddingBottom in patch() when ResizeObserver is active and deduplicates observer CSS writes", () => {
    const origRO = globalThis.ResizeObserver;
    const observerCallbacks: ResizeObserverCallback[] = [];
    const observeSpy = vi.fn();
    const disconnectSpy = vi.fn();

    class MockResizeObserver implements ResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        observerCallbacks.push(cb);
      }
      observe = observeSpy;
      unobserve = vi.fn();
      disconnect = disconnectSpy;
    }

    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;

    try {
      const root = document.createElement("div");
      document.body.appendChild(root);

      const room = buildManyPlayerRoom(1, "lobby");
      const lobby = createLobbyScreen(
        room,
        "host",
        "p_01",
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
      root.appendChild(lobby.element);

      const stickyBar = root.querySelector<HTMLElement>("#lobby-start-bar")!;
      expect(observeSpy).toHaveBeenCalledWith(stickyBar);

      let mockedHeight = 96;
      const rectSpy = vi.spyOn(stickyBar, "getBoundingClientRect").mockImplementation(
        () =>
          ({
            height: mockedHeight,
            width: 800,
            top: 0,
            left: 0,
            right: 800,
            bottom: mockedHeight,
            x: 0,
            y: 0,
            toJSON: () => ({}),
          }) as DOMRect,
      );
      const setPropertySpy = vi.spyOn(document.documentElement.style, "setProperty");

      // Both unchanged and canStart-toggling patches skip synchronous layout reads when ResizeObserver is active
      for (let i = 0; i < 10; i++) {
        lobby.patch(structuredClone(room), "ready");
      }
      lobby.patch(buildManyPlayerRoom(2, "lobby"), "ready");
      expect(rectSpy).toHaveBeenCalledTimes(0);
      expect(setPropertySpy).toHaveBeenCalledTimes(0);

      // ResizeObserver callback writes once and skips duplicate identical values
      const triggerResize = (): void => {
        for (const cb of observerCallbacks) {
          cb([], {} as ResizeObserver);
        }
      };
      triggerResize();
      expect(setPropertySpy).toHaveBeenCalledTimes(1);
      expect(
        document.documentElement.style.getPropertyValue("--namesis-scroll-padding-bottom"),
      ).toBe("112px");

      triggerResize();
      expect(setPropertySpy).toHaveBeenCalledTimes(1);

      mockedHeight = 120;
      triggerResize();
      expect(setPropertySpy).toHaveBeenCalledTimes(2);
      expect(
        document.documentElement.style.getPropertyValue("--namesis-scroll-padding-bottom"),
      ).toBe("136px");

      lobby.dispose();
      expect(disconnectSpy).toHaveBeenCalledTimes(1);
    } finally {
      if (origRO !== undefined) {
        globalThis.ResizeObserver = origRO;
      } else {
        Reflect.deleteProperty(globalThis, "ResizeObserver");
      }
    }
  });

  it("Guest Lobby preserves playerSettingsSummary DOM nodes on unchanged patches and updates immediately when settings change", () => {
    const root = document.createElement("div");
    document.body.appendChild(root);

    const room = buildManyPlayerRoom(3, "lobby");
    const lobby = createLobbyScreen(
      room,
      "player",
      "p_02",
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
    );
    root.appendChild(lobby.element);

    const initialBadge = root.querySelector<HTMLElement>("#guest-mode-badge");
    expect(initialBadge).not.toBeNull();
    const summaryContainer = initialBadge!.parentElement!;
    const initialChildren = Array.from(summaryContainer.children);

    // Unchanged settings patches (even with player list mutations) preserve exact DOM nodes
    for (let i = 0; i < 5; i++) {
      const next = structuredClone(room);
      next.players[`p_extra_${i}`] = buildPlayer(10 + i);
      lobby.patch(next, "ready");
    }
    expect(Array.from(summaryContainer.children)).toEqual(initialChildren);
    expect(root.querySelector("#guest-mode-badge")).toBe(initialBadge);

    // Changing roundsCount updates immediately
    const updatedRounds = structuredClone(room);
    updatedRounds.settings.roundsCount = 7;
    lobby.patch(updatedRounds, "ready");
    expect(summaryContainer.textContent).toContain("7 סיבובים");
    expect(root.querySelector("#guest-mode-badge")).not.toBe(initialBadge);

    // Switching to custom mode and changing customConstraintPool updates immediately
    const ilAllIds = getAllActiveConstraintIds("IL");
    const customRoom = structuredClone(updatedRounds);
    customRoom.settings.constraintMode = "custom";
    customRoom.settings.customConstraintPool = [...ilAllIds.slice(0, 2)];
    lobby.patch(customRoom, "ready");
    const customBadge = root.querySelector<HTMLElement>("#guest-mode-badge");
    expect(customBadge?.dataset.customRuleCount).toBe("2");

    // Identical custom pool patch preserves node
    lobby.patch(structuredClone(customRoom), "ready");
    expect(root.querySelector("#guest-mode-badge")).toBe(customBadge);

    // Adding a rule to custom pool updates immediately
    const customRoom2 = structuredClone(customRoom);
    customRoom2.settings.customConstraintPool = [...ilAllIds.slice(0, 3)];
    lobby.patch(customRoom2, "ready");
    expect(root.querySelector<HTMLElement>("#guest-mode-badge")?.dataset.customRuleCount).toBe("3");

    lobby.dispose();
  });

  it("Results renderLeaderboard preserves DOM nodes on unchanged patches and key-order shifts, and updates on player mutations", () => {
    const root = document.createElement("div");
    document.body.appendChild(root);

    const room = buildManyPlayerRoom(24, "results");
    const resultsView = createResultsScreen(room, "host", "p_01", new Map(), {
      onNextRound: vi.fn(),
      onPlayCue: vi.fn(),
      onKickPlayer: vi.fn(),
    });
    root.appendChild(resultsView.element);

    const leaderboardOl = root.querySelector<HTMLOListElement>("#leaderboard-card ol")!;
    const initialRows = Array.from(leaderboardOl.children);
    expect(initialRows.length).toBe(24);

    // Unchanged patch + reversed JSON key order in room.players -> 0 torn-down DOM nodes
    const reorderedRoom = structuredClone(room);
    reorderedRoom.isLocked = true;
    reorderedRoom.players = Object.fromEntries(Object.entries(room.players).reverse());

    const replaceSpy = vi.spyOn(leaderboardOl, "replaceChildren");
    resultsView.patch(structuredClone(room));
    resultsView.patch(reorderedRoom);
    expect(replaceSpy).toHaveBeenCalledTimes(0);
    expect(Array.from(leaderboardOl.children)).toEqual(initialRows);

    // Avatar update triggers immediate rebuild
    const avatarUpdated = structuredClone(room);
    const nextResultsEmoji = AVATAR_EMOJIS.find(
      (emoji) => emoji !== avatarUpdated.players["p_03"]!.avatarEmoji,
    )!;
    avatarUpdated.players["p_03"]!.avatarEmoji = nextResultsEmoji;
    resultsView.patch(avatarUpdated);
    expect(replaceSpy).toHaveBeenCalledTimes(1);
    expect(
      leaderboardOl.querySelector('[data-leaderboard-player-id="p_03"]')?.textContent,
    ).toContain(nextResultsEmoji);

    // Player kick triggers immediate rebuild
    const kickedRoom = structuredClone(avatarUpdated);
    delete kickedRoom.players["p_03"];
    resultsView.patch(kickedRoom);
    expect(replaceSpy).toHaveBeenCalledTimes(2);
    expect(leaderboardOl.children.length).toBe(23);
    expect(leaderboardOl.querySelector('[data-leaderboard-player-id="p_03"]')).toBeNull();

    resultsView.dispose();
  });

  it("Podium renderStandings preserves DOM nodes on unchanged patches and key-order shifts, and updates on player mutations", () => {
    const root = document.createElement("div");
    document.body.appendChild(root);

    const room = buildManyPlayerRoom(24, "podium");
    const podiumView = createPodiumScreen(room, "host", "p_01", "https://namesis.app/?room=MEMO1", {
      onPlayAgain: vi.fn(),
      onReturnHome: vi.fn(),
      onNotify: vi.fn(),
      onPlayCue: vi.fn(),
      onKickPlayer: vi.fn(),
    });
    root.appendChild(podiumView.element);

    const standingsOl = root.querySelector<HTMLOListElement>("#podium-standings-card ol")!;
    const initialRows = Array.from(standingsOl.children);
    expect(initialRows.length).toBe(24);

    const reorderedRoom = structuredClone(room);
    reorderedRoom.isLocked = true;
    reorderedRoom.players = Object.fromEntries(Object.entries(room.players).reverse());

    const replaceSpy = vi.spyOn(standingsOl, "replaceChildren");
    podiumView.patch(structuredClone(room));
    podiumView.patch(reorderedRoom);
    expect(replaceSpy).toHaveBeenCalledTimes(0);
    expect(Array.from(standingsOl.children)).toEqual(initialRows);

    // Avatar update triggers immediate rebuild
    const avatarUpdated = structuredClone(room);
    const nextPodiumEmoji = AVATAR_EMOJIS.find(
      (emoji) => emoji !== avatarUpdated.players["p_05"]!.avatarEmoji,
    )!;
    avatarUpdated.players["p_05"]!.avatarEmoji = nextPodiumEmoji;
    podiumView.patch(avatarUpdated);
    expect(replaceSpy).toHaveBeenCalledTimes(1);
    expect(
      standingsOl.querySelector('[data-podium-standing-player-id="p_05"]')?.textContent,
    ).toContain(nextPodiumEmoji);

    // Player kick triggers immediate rebuild
    const kickedRoom = structuredClone(avatarUpdated);
    delete kickedRoom.players["p_04"];
    podiumView.patch(kickedRoom);
    expect(replaceSpy).toHaveBeenCalledTimes(2);
    expect(standingsOl.children.length).toBe(23);
    expect(standingsOl.querySelector('[data-podium-standing-player-id="p_04"]')).toBeNull();

    podiumView.dispose?.();
  });

  it("Input pauseToggleBtn preserves SVG/span children across 24 submissions and updates on pause/finalizing changes", () => {
    const root = document.createElement("div");
    document.body.appendChild(root);

    const room = buildManyPlayerRoom(24, "input");
    const inputView = createInputScreen(room, "host", "p_01", {
      onSubmitGuess: vi.fn(),
      onFinishRoundEarly: vi.fn(),
      onKickPlayer: vi.fn(),
      onTogglePause: vi.fn(),
    });
    root.appendChild(inputView.element);

    const pauseBtn = root.querySelector<HTMLButtonElement>("#btn-toggle-pause")!;
    const initialChildren = Array.from(pauseBtn.children);
    expect(initialChildren.length).toBe(2);
    const replaceSpy = vi.spyOn(pauseBtn, "replaceChildren");

    // 24 incremental player submissions -> 0 pauseToggleBtn rebuilds
    const workingRoom = structuredClone(room);
    for (let i = 1; i <= 24; i++) {
      workingRoom.submittedPlayerIds = [
        ...workingRoom.submittedPlayerIds,
        `p_${String(i).padStart(2, "0")}`,
      ];
      inputView.patchRoom(structuredClone(workingRoom));
    }
    expect(replaceSpy).toHaveBeenCalledTimes(0);
    expect(Array.from(pauseBtn.children)).toEqual(initialChildren);
    expect(pauseBtn.disabled).toBe(false);

    // Finalizing disables the button without rebuilding its children
    const finalizingRoom = structuredClone(workingRoom);
    finalizingRoom.isFinalizingRound = true;
    inputView.patchRoom(finalizingRoom);
    expect(pauseBtn.disabled).toBe(true);
    expect(replaceSpy).toHaveBeenCalledTimes(0);

    // Toggling isPaused updates action label and children immediately without setting aria-pressed
    const pausedRoom = structuredClone(workingRoom);
    pausedRoom.isPaused = true;
    inputView.patchRoom(pausedRoom);
    expect(pauseBtn.disabled).toBe(false);
    expect(pauseBtn.getAttribute("aria-pressed")).toBeNull();
    expect(pauseBtn.textContent).toContain("המשך סיבוב");
    expect(replaceSpy).toHaveBeenCalledTimes(1);

    // Unchanged paused patch preserves children
    const pausedChildren = Array.from(pauseBtn.children);
    inputView.patchRoom(structuredClone(pausedRoom));
    expect(replaceSpy).toHaveBeenCalledTimes(1);
    expect(Array.from(pauseBtn.children)).toEqual(pausedChildren);

    // Resuming updates back to pause icon & label without setting aria-pressed
    const resumedRoom = structuredClone(workingRoom);
    resumedRoom.isPaused = false;
    inputView.patchRoom(resumedRoom);
    expect(pauseBtn.getAttribute("aria-pressed")).toBeNull();
    expect(pauseBtn.textContent).toContain("השהה סיבוב");
    expect(replaceSpy).toHaveBeenCalledTimes(2);

    inputView.dispose?.();
  });

  it("App headerLockBtn populates on first visible render, preserves children on unrelated syncs, and updates on lock toggle", async () => {
    const root = document.createElement("div");
    document.body.appendChild(root);

    const dispose = mountNamesisApp(root);
    try {
      // Open a multiplayer host room from Home
      const hostBtn = Array.from(root.querySelectorAll<HTMLButtonElement>("button")).find((b) =>
        b.textContent?.includes("יצירת משחק חדש"),
      );
      expect(hostBtn).toBeDefined();
      hostBtn!.click();

      // Wait for async lobby screen chunk to mount
      await vi.waitFor(() => {
        expect(root.querySelector("#btn-start-game")).not.toBeNull();
      });

      const lockBtn = root.querySelector<HTMLButtonElement>("#btn-header-room-lock")!;
      // Hidden during lobby phase (inline #btn-lobby-room-lock is used instead)
      expect(lockBtn.hidden).toBe(true);

      // Add bots and start match -> headerLockBtn becomes visible and populates on first visible render
      const addBotBtn = Array.from(root.querySelectorAll<HTMLButtonElement>("button")).find((b) =>
        b.textContent?.includes("הוסף בוט"),
      );
      expect(addBotBtn).toBeDefined();
      addBotBtn!.click();
      addBotBtn!.click();
      root.querySelector<HTMLButtonElement>("#btn-start-game")!.click();

      expect(lockBtn.hidden).toBe(false);
      expect(lockBtn.children.length).toBe(2);
      expect(lockBtn.dataset.roomLocked).toBe("false");
      expect(lockBtn.textContent).toContain("נעילת חדר");

      const initialChildren = Array.from(lockBtn.children);
      const replaceSpy = vi.spyOn(lockBtn, "replaceChildren");

      // Trigger unrelated room syncs (e.g., toggling mute or opening/closing help modal) -> 0 headerLockBtn rebuilds
      root.querySelector<HTMLButtonElement>("#btn-mute")?.click();
      root.querySelector<HTMLButtonElement>("#btn-how-to-play")?.click();
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));

      expect(replaceSpy).toHaveBeenCalledTimes(0);
      expect(Array.from(lockBtn.children)).toEqual(initialChildren);

      // Toggling lock updates aria-pressed immediately while keeping fixed label
      lockBtn.click();
      expect(replaceSpy).toHaveBeenCalledTimes(1);
      expect(lockBtn.dataset.roomLocked).toBe("true");
      expect(lockBtn.getAttribute("aria-pressed")).toBe("true");
      expect(lockBtn.textContent).toContain("נעילת חדר");

      // Another unrelated sync while locked -> still 0 extra rebuilds
      const lockedChildren = Array.from(lockBtn.children);
      root.querySelector<HTMLButtonElement>("#btn-mute")?.click();
      expect(replaceSpy).toHaveBeenCalledTimes(1);
      expect(Array.from(lockBtn.children)).toEqual(lockedChildren);

      // Unlocking updates aria-pressed immediately while keeping fixed label
      lockBtn.click();
      expect(replaceSpy).toHaveBeenCalledTimes(2);
      expect(lockBtn.dataset.roomLocked).toBe("false");
      expect(lockBtn.getAttribute("aria-pressed")).toBe("false");
      expect(lockBtn.textContent).toContain("נעילת חדר");
    } finally {
      dispose();
    }
  });
});

describe("Per-country calibration UI integration (IL & US)", () => {
  it("podium triggers hasBigBlunder at 5,000 for IL and at 50,000 for US", () => {
    const makeCalibratedPodiumRoom = (country: "IL" | "US", mostCommonCount: number): RoomState => {
      const room = createRoomState("CAL01", { country });
      room.phase = "podium";
      room.players = {
        p1: makePlayer({ id: "p1", nickname: "Alex", score: 200 }),
        p2: makePlayer({ id: "p2", nickname: "Sam", score: 150 }),
      };
      room.mostCommonOverall = {
        name: "Noah",
        count: mostCommonCount,
        playerId: "p2",
        nickname: "Sam",
        round: 1,
      };
      room.totalDuplicateCollisions = 2;
      return room;
    };

    const noopCallbacks = {
      onPlayAgain: vi.fn(),
      onReturnHome: vi.fn(),
      onNotify: vi.fn(),
      onPlayCue: vi.fn(),
    };

    // IL at 5,000 -> triggers big blunder
    const ilAt5k = createPodiumScreen(
      makeCalibratedPodiumRoom("IL", 5_000),
      "host",
      null,
      "https://namesis.app/",
      noopCallbacks,
    );
    expect(ilAt5k.element.textContent).toContain("השם הכי נפוץ 😅");
    expect(ilAt5k.element.textContent).not.toContain("טלפתיה במשחק 💥");

    // US at 5,000 (and 49,999) -> below US threshold (50,000), falls back to duplicate telepathy
    const usAt5k = createPodiumScreen(
      makeCalibratedPodiumRoom("US", 5_000),
      "host",
      null,
      "https://namesis.app/",
      noopCallbacks,
    );
    expect(usAt5k.element.textContent).toContain("טלפתיה במשחק 💥");
    expect(usAt5k.element.textContent).not.toContain("השם הכי נפוץ 😅");

    const usAt49999 = createPodiumScreen(
      makeCalibratedPodiumRoom("US", 49_999),
      "host",
      null,
      "https://namesis.app/",
      noopCallbacks,
    );
    expect(usAt49999.element.textContent).toContain("טלפתיה במשחק 💥");

    // US at 50,000 -> triggers big blunder
    const usAt50k = createPodiumScreen(
      makeCalibratedPodiumRoom("US", 50_000),
      "host",
      null,
      "https://namesis.app/",
      noopCallbacks,
    );
    expect(usAt50k.element.textContent).toContain("השם הכי נפוץ 😅");
    expect(usAt50k.element.textContent).not.toContain("טלפתיה במשחק 💥");
  });

  it("displays calibration.ultraRareThreshold in results banner and How-To-Play modal", () => {
    const usRoom = createRoomState("USRES", { country: "US" });
    usRoom.phase = "results";
    usRoom.round = 1;
    usRoom.players = {
      p1: makePlayer({ id: "p1", nickname: "Alex", score: 120 }),
    };
    usRoom.roundResults[1] = [
      {
        playerId: "p1",
        nickname: "Alex",
        submittedName: "Zephyr",
        canonicalName: "Zephyr",
        count: 40,
        status: "valid",
        rank: 1,
        basePoints: 100,
        rarityBonus: 20,
        points: 120,
        rarityTier: "legendary",
        rarityPct: 76,
        source: "local_db",
      },
    ];

    const resultsView = createResultsScreen(usRoom, "host", null, new Map(), {
      onNextRound: vi.fn(),
      onPlayCue: vi.fn(),
    });
    const gemBanner = resultsView.element.querySelector("#gem-bonus-banner");
    expect(gemBanner?.textContent).toContain("פחות מ-50");
    resultsView.dispose();

    const modalRoot = document.createElement("div");
    document.body.appendChild(modalRoot);
    const ilModal = openHowToPlayModal(modalRoot);
    expect(ilModal.element.textContent).toContain("פחות מ-15");
    ilModal.close();

    const usModal = openHowToPlayModal(modalRoot, undefined, "US");
    expect(usModal.element.textContent).toContain("פחות מ-50");
    usModal.close();
    modalRoot.remove();
  });

  it("strips English (Bot) suffix in US solo lobby chips and Hebrew (בוט) suffix in IL", () => {
    const lobbyCallbacks = {
      onUpdateSettings: vi.fn(),
      onToggleHostPlays: vi.fn(),
      onHostNicknameChange: vi.fn(),
      onAddBot: vi.fn(),
      onKickPlayer: vi.fn(),
      onStartGame: vi.fn(),
      onNotify: vi.fn(),
    };

    const usRoom = createRoomState("USLOB", { country: "US", hostPlays: true });
    usRoom.players = {
      host_1: makePlayer({ id: "host_1", nickname: "Host", isHost: true }),
      bot_1: makePlayer({ id: "bot_1", nickname: "Maya (Bot)", isBot: true }),
    };

    const usLobby = createLobbyScreen(
      usRoom,
      "host",
      "host_1",
      "offline",
      "https://namesis.app/",
      "Host",
      lobbyCallbacks,
      { soloMode: true },
    );
    const usChipsText = usLobby.element.querySelector("#player-list")?.textContent ?? "";
    expect(usChipsText).toContain("Maya");
    expect(usChipsText).not.toContain("(Bot)");

    const ilRoom = createRoomState("ILLOB", { country: "IL", hostPlays: true });
    ilRoom.players = {
      host_1: makePlayer({ id: "host_1", nickname: "מארח", isHost: true }),
      bot_1: makePlayer({ id: "bot_1", nickname: "יעל (בוט)", isBot: true }),
    };

    const ilLobby = createLobbyScreen(
      ilRoom,
      "host",
      "host_1",
      "offline",
      "https://namesis.app/",
      "מארח",
      lobbyCallbacks,
      { soloMode: true },
    );
    const ilChipsText = ilLobby.element.querySelector("#player-list")?.textContent ?? "";
    expect(ilChipsText).toContain("יעל");
    expect(ilChipsText).not.toContain("(בוט)");
  });
});

describe("Confetti and toast unmount cleanup", () => {
  beforeEach(() => {
    document.body.replaceChildren();
    window.history.replaceState({}, "", "/");
    localStorage.clear();
    sessionStorage.clear();
    stopConfetti();
  });

  afterEach(() => {
    stopConfetti();
    vi.useRealTimers();
    document.body.replaceChildren();
    window.history.replaceState({}, "", "/");
    localStorage.clear();
    sessionStorage.clear();
  });

  it("stopConfetti() cancels pending 260ms podium bursts and calls confettiLauncher.reset()", async () => {
    vi.useFakeTimers();
    const confettiMod = await import("canvas-confetti");
    const confettiMock = vi.mocked(confettiMod.default);
    const resetMock = vi.mocked(confettiMod.default.reset);
    confettiMock.mockClear();
    resetMock.mockClear();

    triggerConfetti("podium");
    await Promise.resolve();
    await Promise.resolve();

    // Initial center burst fires immediately
    expect(confettiMock).toHaveBeenCalledTimes(1);

    // Stop confetti before the 260ms side bursts fire
    stopConfetti();
    expect(resetMock).toHaveBeenCalledTimes(1);

    // Advancing past 260ms must NOT fire the canceled side bursts
    vi.advanceTimersByTime(500);
    expect(confettiMock).toHaveBeenCalledTimes(1);
  });

  it("stopConfetti() invalidates in-flight loadConfetti() promises without blocking subsequent bursts", async () => {
    vi.resetModules();

    const freshDom = await import("./dom");
    const confettiMod = await import("canvas-confetti");
    const confettiMock = vi.mocked(confettiMod.default);
    confettiMock.mockClear();

    vi.useFakeTimers();

    // Start async loadConfetti() and cancel synchronously before it resolves
    freshDom.triggerConfetti("podium");
    freshDom.stopConfetti();

    await vi.advanceTimersByTimeAsync(500);

    // Stale async callback must be a safe no-op
    expect(confettiMock).toHaveBeenCalledTimes(0);

    // A subsequent triggerConfetti() after cancellation works normally
    freshDom.triggerConfetti("gem");
    await vi.advanceTimersByTimeAsync(0);
    expect(confettiMock).toHaveBeenCalledTimes(1);
    freshDom.stopConfetti();
  });

  it("createToastController dismissToast() clears active timers, resets classes, and hides popover", () => {
    vi.useFakeTimers();
    const root = document.createElement("div");
    const modalRoot = document.createElement("div");
    const controller = createToastController(root, modalRoot);
    root.append(controller.element, modalRoot);
    document.body.appendChild(root);

    const toastEl = root.querySelector<HTMLDivElement>("#toast-banner")!;
    const toastInner = toastEl.firstElementChild as HTMLDivElement;
    const showPopoverSpy = vi.fn();
    const hidePopoverSpy = vi.fn();
    toastEl.showPopover = showPopoverSpy;
    toastEl.hidePopover = hidePopoverSpy;

    controller.showToast("התראה לבדיקה", { durationMs: 3200 });
    expect(controller.element.hidden).toBe(false);
    expect(toastEl.classList.contains("opacity-100")).toBe(true);
    expect(toastInner.classList.contains("pointer-events-auto")).toBe(true);
    expect(toastInner.textContent).toBe("התראה לבדיקה");
    expect(showPopoverSpy).toHaveBeenCalledTimes(1);

    controller.dismissToast();
    expect(controller.element.hidden).toBe(true);
    expect(toastEl.classList.contains("opacity-0")).toBe(true);
    expect(toastEl.classList.contains("opacity-100")).toBe(false);
    expect(toastEl.classList.contains("translate-y-2")).toBe(true);
    expect(toastInner.classList.contains("pointer-events-none")).toBe(true);
    expect(toastInner.classList.contains("pointer-events-auto")).toBe(false);
    expect(toastInner.textContent).toBe("");
    expect(hidePopoverSpy).toHaveBeenCalledTimes(1);

    // Pending auto-dismiss timers were cleared
    vi.advanceTimersByTime(4000);
    expect(hidePopoverSpy).toHaveBeenCalledTimes(1);
    controller.dispose();
  });

  it("createToastController persistAcrossNav survives a single unmount and auto-dismisses on timer", () => {
    vi.useFakeTimers();
    const root = document.createElement("div");
    const modalRoot = document.createElement("div");
    const controller = createToastController(root, modalRoot);
    root.append(controller.element, modalRoot);
    document.body.appendChild(root);

    const toastEl = root.querySelector<HTMLDivElement>("#toast-banner")!;
    const toastInner = toastEl.firstElementChild as HTMLDivElement;
    const showPopoverSpy = vi.fn();
    const hidePopoverSpy = vi.fn();
    toastEl.showPopover = showPopoverSpy;
    toastEl.hidePopover = hidePopoverSpy;

    // Default (persistAcrossNav: false) is dismissed on first unmount
    controller.showToast("הודעה רגילה");
    controller.handleScreenUnmount();
    expect(toastEl.classList.contains("opacity-0")).toBe(true);
    expect(controller.element.hidden).toBe(true);
    expect(hidePopoverSpy).toHaveBeenCalledTimes(1);

    // persistAcrossNav: true survives one unmount and auto-dismisses on its normal timer
    controller.showToast("הודעה חוצת ניווט", { persistAcrossNav: true, durationMs: 3000 });
    controller.handleScreenUnmount();
    expect(toastEl.classList.contains("opacity-100")).toBe(true);
    expect(controller.element.hidden).toBe(false);
    expect(toastInner.textContent).toBe("הודעה חוצת ניווט");
    expect(hidePopoverSpy).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(3000);
    expect(toastEl.classList.contains("opacity-0")).toBe(true);
    vi.advanceTimersByTime(200);
    expect(controller.element.hidden).toBe(true);
    expect(hidePopoverSpy).toHaveBeenCalledTimes(2);

    // A second unmount before timer expiry dismisses the persistent toast
    controller.showToast("הודעה נוספת", { persistAcrossNav: true, durationMs: 3000 });
    controller.handleScreenUnmount();
    expect(toastEl.classList.contains("opacity-100")).toBe(true);
    controller.handleScreenUnmount();
    expect(toastEl.classList.contains("opacity-0")).toBe(true);
    expect(controller.element.hidden).toBe(true);
    controller.dispose();
  });

  it("keeps kick confirmation persistent by default across Lobby, Input, Results, and Podium while preserving optional timeoutMs", () => {
    vi.useFakeTimers();
    const root = document.createElement("div");
    document.body.appendChild(root);
    try {
      expect(KICK_CONFIRM_TIMEOUT_MS).toBe(0);

      // 1. Direct controller with explicit timeoutMs still supports opt-in timer
      const onStateChange = vi.fn();
      const customContainer = document.createElement("div");
      const customController = createKickConfirmationController({
        enabled: true,
        container: customContainer,
        getArmedRow: () => null,
        onStateChange,
        timeoutMs: 4_000,
      });
      customController.arm("p_1");
      expect(customController.isArmed("p_1")).toBe(true);
      vi.advanceTimersByTime(4_000);
      expect(customController.isArmed("p_1")).toBe(false);
      expect(onStateChange).toHaveBeenLastCalledWith(
        expect.objectContaining({ reason: "timeout", previousPlayerId: "p_1" }),
      );
      customController.dispose();

      // 2. Input screen: armed confirmation persists past old 20s override
      const inputRoom = createRoomState("PER01", { hostPlays: true, roundDurationSec: 30 });
      inputRoom.phase = "input";
      inputRoom.round = 1;
      inputRoom.roundRemainingMs = 20_000;
      inputRoom.players["host_PER01"] = makePlayer({
        id: "host_PER01",
        nickname: "מארח",
        isHost: true,
        connected: true,
      });
      inputRoom.players["p_idle"] = makePlayer({
        id: "p_idle",
        nickname: "דנה",
        connected: true,
      });
      const inputView = createInputScreen(inputRoom, "host", "host_PER01", {
        onSubmitGuess: vi.fn(),
        onFinishRoundEarly: vi.fn(),
        onKickPlayer: vi.fn(),
      });
      root.replaceChildren(inputView.element);
      root.querySelector<HTMLButtonElement>('[data-kick-player-id="p_idle"]')!.click();
      vi.advanceTimersByTime(60_000);
      expect(root.querySelector('[data-confirm-kick-player-id="p_idle"]')).not.toBeNull();
      inputView.dispose();

      // 3. Results screen: armed confirmation persists past old 6s timeout
      const resRoom = createRoomState("PER02", { hostPlays: true, roundsCount: 3 });
      resRoom.phase = "results";
      resRoom.round = 1;
      resRoom.roundResults[1] = [];
      resRoom.players["host_PER02"] = makePlayer({
        id: "host_PER02",
        nickname: "מארח",
        isHost: true,
        score: 100,
      });
      resRoom.players["p_dan"] = makePlayer({ id: "p_dan", nickname: "דניאל", score: 70 });
      const resView = createResultsScreen(resRoom, "host", "host_PER02", new Map(), {
        onNextRound: vi.fn(),
        onPlayCue: vi.fn(),
        onKickPlayer: vi.fn(),
      });
      root.replaceChildren(resView.element);
      root.querySelector<HTMLButtonElement>('[data-kick-player-id="p_dan"]')!.click();
      vi.advanceTimersByTime(30_000);
      expect(root.querySelector('[data-confirm-kick-player-id="p_dan"]')).not.toBeNull();
      resView.dispose();

      // 4. Podium screen: armed confirmation persists past old 6s timeout
      resRoom.phase = "podium";
      const podView = createPodiumScreen(
        resRoom,
        "host",
        "host_PER02",
        "https://namesis.app/?room=PER02",
        {
          onPlayAgain: vi.fn(),
          onReturnHome: vi.fn(),
          onNotify: vi.fn(),
          onPlayCue: vi.fn(),
          onKickPlayer: vi.fn(),
        },
      );
      root.replaceChildren(podView.element);
      root.querySelector<HTMLButtonElement>('[data-kick-player-id="p_dan"]')!.click();
      vi.advanceTimersByTime(30_000);
      expect(root.querySelector('[data-confirm-kick-player-id="p_dan"]')).not.toBeNull();
      podView.dispose?.();
    } finally {
      root.remove();
      vi.useRealTimers();
    }
  });

  it("createToastController keeps actionable toasts persistent with an accessible close button while informational toasts auto-dismiss at 3200ms", () => {
    vi.useFakeTimers();
    const root = document.createElement("div");
    const main = document.createElement("main");
    const triggerBtn = document.createElement("button");
    triggerBtn.type = "button";
    triggerBtn.textContent = "כפתור ראשי";
    main.appendChild(triggerBtn);
    const modalRoot = document.createElement("div");
    const controller = createToastController(root, modalRoot);
    root.append(main, controller.element, modalRoot);
    document.body.appendChild(root);

    try {
      const toastEl = root.querySelector<HTMLDivElement>("#toast-banner")!;
      // jsdom does not load main.css (which sets .namesis-toast-popover { display: flex })
      toastEl.style.display = "flex";
      const showPopoverSpy = vi.fn();
      const hidePopoverSpy = vi.fn();
      toastEl.showPopover = showPopoverSpy;
      toastEl.hidePopover = hidePopoverSpy;

      // 1. Informational toast still auto-dismisses after 3,200ms + 200ms fade
      controller.showToast("התראה אינפורמטיבית");
      expect(controller.element.hidden).toBe(false);
      expect(toastEl.querySelector('[data-toast-dismiss="true"]')).toBeNull();
      vi.advanceTimersByTime(3_199);
      expect(toastEl.classList.contains("opacity-100")).toBe(true);
      vi.advanceTimersByTime(1);
      expect(toastEl.classList.contains("opacity-0")).toBe(true);
      vi.advanceTimersByTime(200);
      expect(controller.element.hidden).toBe(true);

      // 2. Actionable toast persists indefinitely when durationMs is omitted
      triggerBtn.focus();
      const onAction = vi.fn();
      controller.showToast("תומר הוסר/ה מהחדר ונחסם/ה מהצטרפות חוזרת ל-5 דקות", {
        action: {
          label: "בטל חסימה",
          ariaLabel: "בטל חסימה ל-תומר",
          onClick: onAction,
        },
      });
      expect(controller.element.hidden).toBe(false);
      expect(toastEl.classList.contains("opacity-100")).toBe(true);

      // Stays open well past old 5,500ms timeout
      vi.advanceTimersByTime(60_000);
      expect(controller.element.hidden).toBe(false);
      expect(toastEl.classList.contains("opacity-100")).toBe(true);

      const actionBtn = toastEl.querySelector<HTMLButtonElement>('[data-toast-action="true"]')!;
      const closeBtn = toastEl.querySelector<HTMLButtonElement>('[data-toast-dismiss="true"]')!;
      expect(actionBtn).not.toBeNull();
      expect(closeBtn).not.toBeNull();
      expect(closeBtn.type).toBe("button");
      expect(closeBtn.getAttribute("aria-label")).toBe("סגור התראה");
      expect(closeBtn.className).toContain("min-h-[44px]");
      expect(closeBtn.className).toContain("min-w-[44px]");

      // Clicking close button while focus is inside the toast dismisses it and restores focus
      closeBtn.focus();
      expect(document.activeElement).toBe(closeBtn);
      closeBtn.click();
      expect(controller.element.hidden).toBe(true);
      expect(toastEl.classList.contains("opacity-0")).toBe(true);
      expect(document.activeElement).toBe(triggerBtn);
      expect(onAction).not.toHaveBeenCalled();

      // 3. Explicit durationMs on actionable toast still auto-dismisses
      controller.showToast("הודעה מתוזמנת", {
        durationMs: 4_000,
        action: { label: "פעולה", onClick: onAction },
      });
      vi.advanceTimersByTime(4_200);
      expect(controller.element.hidden).toBe(true);
    } finally {
      controller.dispose();
      root.remove();
      vi.useRealTimers();
    }
  });

  it("createToastController dismisses actionable toasts on Escape with safe focus restoration and no dialog/kick-confirm conflict", () => {
    const root = document.createElement("div");
    const main = document.createElement("main");
    const outsideBtn = document.createElement("button");
    outsideBtn.type = "button";
    outsideBtn.textContent = "כפתור חיצוני";
    main.appendChild(outsideBtn);
    const modalRoot = document.createElement("div");
    const controller = createToastController(root, modalRoot);
    root.append(main, controller.element, modalRoot);
    document.body.appendChild(root);

    try {
      const toastEl = root.querySelector<HTMLDivElement>("#toast-banner")!;
      toastEl.style.display = "flex";

      // 1. Escape dismisses open actionable toast and restores focus ONLY when focus was inside toast
      outsideBtn.focus();
      controller.showToast("התראה עם פעולה", {
        action: { label: "בטל חסימה", onClick: vi.fn() },
      });
      const actionBtn = toastEl.querySelector<HTMLButtonElement>('[data-toast-action="true"]')!;
      actionBtn.focus();
      expect(document.activeElement).toBe(actionBtn);

      const escInside = new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
      });
      document.dispatchEvent(escInside);
      expect(escInside.defaultPrevented).toBe(true);
      expect(controller.element.hidden).toBe(true);
      expect(document.activeElement).toBe(outsideBtn);

      // 2. Escape when focus is outside toast dismisses toast WITHOUT stealing focus
      const secondBtn = document.createElement("button");
      secondBtn.type = "button";
      secondBtn.textContent = "כפתור שני";
      main.appendChild(secondBtn);
      outsideBtn.focus();
      controller.showToast("התראה שנייה", {
        action: { label: "בטל חסימה", onClick: vi.fn() },
      });
      secondBtn.focus();
      expect(document.activeElement).toBe(secondBtn);
      document.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
      expect(controller.element.hidden).toBe(true);
      expect(document.activeElement).toBe(secondBtn);

      // 3. Open <dialog open> blocks Escape dismissal of the actionable toast
      controller.showToast("התראה בזמן מודאל", {
        action: { label: "בטל חסימה", onClick: vi.fn() },
      });
      const openDialog = document.createElement("dialog");
      openDialog.setAttribute("open", "");
      modalRoot.appendChild(openDialog);

      const escWithDialog = new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
      });
      document.dispatchEvent(escWithDialog);
      expect(escWithDialog.defaultPrevented).toBe(false);
      expect(toastEl.classList.contains("opacity-100")).toBe(true);
      openDialog.remove();

      // 4. Armed kick confirmation handles Escape first without dismissing the actionable toast
      const kickGroup = document.createElement("div");
      kickGroup.dataset.kickConfirmGroup = "p_noa";
      main.appendChild(kickGroup);
      outsideBtn.focus();

      const escWithKickConfirm = new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
      });
      document.dispatchEvent(escWithKickConfirm);
      expect(escWithKickConfirm.defaultPrevented).toBe(false);
      expect(toastEl.classList.contains("opacity-100")).toBe(true);

      // Once kick confirmation is dismissed, the next Escape dismisses the actionable toast
      kickGroup.remove();
      const escAfterKickDismiss = new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
      });
      document.dispatchEvent(escAfterKickDismiss);
      expect(escAfterKickDismiss.defaultPrevented).toBe(true);
      expect(controller.element.hidden).toBe(true);
    } finally {
      controller.dispose();
      root.remove();
    }
  });

  it("App dismisses Podium share toast and stops confetti on Podium-to-Home while keeping Play Again post-nav toast", async () => {
    const confettiMod = await import("canvas-confetti");
    const resetMock = vi.mocked(confettiMod.default.reset);

    const writeTextMock = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: writeTextMock },
      configurable: true,
    });

    const seedPodiumHostSession = (): void => {
      const room = createRoomState("POD99");
      room.phase = "podium";
      room.round = 3;
      room.players["host_POD99"] = {
        id: "host_POD99",
        nickname: "מארח",
        score: 2500,
        streak: 2,
        validRounds: 3,
        firstPlaceCount: 2,
        bestRarityCount: 12,
        connected: true,
        isBot: false,
        isHost: true,
        joinedMidRound: false,
        avatarEmoji: "🦊",
        avatarColor: "indigo",
      };
      room.players["bot_1"] = {
        id: "bot_1",
        nickname: "בוט 1",
        score: 1800,
        streak: 1,
        validRounds: 3,
        firstPlaceCount: 1,
        bestRarityCount: 50,
        connected: true,
        isBot: true,
        isHost: false,
        joinedMidRound: false,
        avatarEmoji: "🦉",
        avatarColor: "emerald",
      };
      saveHostSession({
        roomCode: "POD99",
        relayHostToken: "host_token_test_12345678",
        hostNickname: "מארח",
        localPlayerId: "host_POD99",
        isSolo: false,
        room,
        savedAt: Date.now(),
      });
    };

    // 1) Podium -> Home dismisses share toast and stops confetti
    seedPodiumHostSession();
    const root = document.createElement("div");
    document.body.appendChild(root);
    const dispose = mountNamesisApp(root);
    try {
      await vi.waitFor(() => {
        expect(root.querySelector("#btn-resume-host-session")).not.toBeNull();
      });
      root.querySelector<HTMLButtonElement>("#btn-resume-host-session")!.click();

      await vi.waitFor(() => {
        expect(root.querySelector("#podium-grid")).not.toBeNull();
      });

      root.querySelector<HTMLButtonElement>("#btn-share-summary")!.click();
      await vi.waitFor(() => {
        const toast = root.querySelector<HTMLDivElement>("#toast-banner");
        expect(toast?.classList.contains("opacity-100")).toBe(true);
        expect(toast?.textContent).toContain("הועתק");
      });

      resetMock.mockClear();
      root.querySelector<HTMLButtonElement>("#btn-podium-home")!.click();

      // Confirm exit modal if shown for party host
      await vi.waitFor(() => {
        const confirmBtn = root.querySelector<HTMLButtonElement>(
          "dialog[open] #btn-confirm-exit, dialog[open] button.btn-danger",
        );
        const homeBtn = root.querySelector("#btn-create-room");
        expect(confirmBtn !== null || homeBtn !== null).toBe(true);
      });
      const confirmBtn = root.querySelector<HTMLButtonElement>(
        "dialog[open] #btn-confirm-exit, dialog[open] button.btn-danger",
      );
      if (confirmBtn) {
        confirmBtn.click();
      }

      await vi.waitFor(() => {
        expect(root.querySelector("#btn-create-room")).not.toBeNull();
      });

      const toast = root.querySelector<HTMLDivElement>("#toast-banner")!;
      const toastRegion = root.querySelector<HTMLDivElement>("#toast-region")!;
      expect(toast.classList.contains("opacity-0")).toBe(true);
      expect(toast.classList.contains("opacity-100")).toBe(false);
      expect(toastRegion.hidden).toBe(true);
      expect(toast.textContent?.trim()).toBe("");
      expect(resetMock).toHaveBeenCalled();
    } finally {
      dispose();
    }

    // 2) Podium -> Play Again clears confetti and still displays the post-navigation toast
    seedPodiumHostSession();
    const root2 = document.createElement("div");
    document.body.appendChild(root2);
    const dispose2 = mountNamesisApp(root2);
    try {
      await vi.waitFor(() => {
        expect(root2.querySelector("#btn-resume-host-session")).not.toBeNull();
      });
      root2.querySelector<HTMLButtonElement>("#btn-resume-host-session")!.click();

      await vi.waitFor(() => {
        expect(root2.querySelector("#podium-grid")).not.toBeNull();
      });

      resetMock.mockClear();
      root2.querySelector<HTMLButtonElement>("#btn-play-again")!.click();

      await vi.waitFor(() => {
        expect(root2.querySelector("#btn-start-game")).not.toBeNull();
      });

      const toast2 = root2.querySelector<HTMLDivElement>("#toast-banner")!;
      expect(resetMock).toHaveBeenCalled();
      expect(toast2.classList.contains("opacity-100")).toBe(true);
      expect(toast2.textContent).toContain("חדר מוכן למשחק חדש!");
    } finally {
      dispose2();
    }
  });
});

describe("Phase-aware lobby header chrome (hide duplicate invite & lock controls in lobby)", () => {
  let root: HTMLDivElement;

  beforeEach(() => {
    root = document.createElement("div");
    document.body.appendChild(root);
    localStorage.clear();
    sessionStorage.clear();
  });

  afterEach(() => {
    root.remove();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("hides #btn-room-invite and #btn-header-room-lock in multiplayer host lobby, restores them in active phases, and closes #modal-room-invite on returning to lobby", async () => {
    vi.useFakeTimers();
    const dispose = mountNamesisApp(root);
    try {
      // Create a multiplayer host room (enters lobby)
      root.querySelector<HTMLButtonElement>("#btn-create-room")!.click();

      const headerInviteBtn = root.querySelector<HTMLButtonElement>("#btn-room-invite")!;
      const headerLockBtn = root.querySelector<HTMLButtonElement>("#btn-header-room-lock")!;
      const exitBtn = root.querySelector<HTMLButtonElement>("#btn-exit-room")!;
      const helpBtn = root.querySelector<HTMLButtonElement>("#btn-how-to-play")!;
      const muteBtn = root.querySelector<HTMLButtonElement>("#btn-mute")!;

      // Only Exit, Help, and Mute are visible in the Host Lobby header
      expect(exitBtn.hidden).toBe(false);
      expect(helpBtn.hidden).toBe(false);
      expect(muteBtn.hidden).toBe(false);
      expect(headerInviteBtn.hidden).toBe(true);
      expect(headerLockBtn.hidden).toBe(true);

      // Inline invite panel remains visible and interactive in the Host Lobby
      const lobbyCode = root.querySelector<HTMLElement>("#lobby-room-code")?.textContent?.trim();
      expect(lobbyCode).toBeTruthy();
      expect(root.querySelector("#lobby-qr-img")).not.toBeNull();
      expect(root.querySelector("#btn-copy-invite")).not.toBeNull();
      expect(root.querySelector("#btn-share-invite")).not.toBeNull();
      const lobbyLockBtn = root.querySelector<HTMLButtonElement>("#btn-lobby-room-lock")!;
      expect(lobbyLockBtn).not.toBeNull();

      // Lock the room via the inline lobby switch before starting
      lobbyLockBtn.click();
      expect(lobbyLockBtn.getAttribute("aria-checked")).toBe("true");
      expect(headerLockBtn.hidden).toBe(true);

      // Configure 3 rounds / 20s timer, add bots, and start match -> countdown phase
      root.querySelector<HTMLInputElement>('input[name="lobby-rounds"][value="3"]')!.click();
      root.querySelector<HTMLInputElement>('input[name="lobby-timer"][value="20"]')!.click();
      root.querySelector<HTMLButtonElement>("#btn-toggle-host-plays")!.click();
      root.querySelector<HTMLButtonElement>("#btn-add-3-bots")!.click();
      root.querySelector<HTMLButtonElement>("#btn-start-game")!.click();

      // Header invite and lock controls reappear immediately with synced room.code and room.isLocked
      expect(headerInviteBtn.hidden).toBe(false);
      expect(headerInviteBtn.textContent?.trim()).toBe(lobbyCode);
      expect(headerLockBtn.hidden).toBe(false);
      expect(headerLockBtn.getAttribute("aria-pressed")).toBe("true");
      expect(headerLockBtn.dataset.roomLocked).toBe("true");

      // Advance through all 3 rounds to reach podium, verifying controls stay visible
      for (let r = 0; r < 3; r += 1) {
        await vi.advanceTimersByTimeAsync(4_000);
        expect(headerInviteBtn.hidden).toBe(false);
        expect(headerLockBtn.hidden).toBe(false);
        await vi.advanceTimersByTimeAsync(21_000);
        root.querySelector<HTMLButtonElement>("#btn-skip-reveal")?.click();
        expect(headerInviteBtn.hidden).toBe(false);
        expect(headerLockBtn.hidden).toBe(false);
        root.querySelector<HTMLButtonElement>("#btn-next-round")!.click();
      }

      // On podium: both header controls are visible; open #modal-room-invite
      const playAgainBtn = root.querySelector<HTMLButtonElement>("#btn-play-again")!;
      expect(playAgainBtn).not.toBeNull();
      expect(headerInviteBtn.hidden).toBe(false);
      expect(headerLockBtn.hidden).toBe(false);

      headerInviteBtn.focus();
      headerInviteBtn.click();
      await vi.advanceTimersByTimeAsync(0);
      expect(root.querySelector("#modal-room-invite")).not.toBeNull();

      // Return from podium to lobby while #modal-room-invite is open
      playAgainBtn.click();

      // Modal auto-closes, both header controls re-hide, and focus is NOT trapped on a hidden header button
      expect(root.querySelector("#modal-room-invite")).toBeNull();
      expect(headerInviteBtn.hidden).toBe(true);
      expect(headerLockBtn.hidden).toBe(true);
      expect(document.activeElement).not.toBe(headerInviteBtn);
      expect(document.activeElement).not.toBe(headerLockBtn);
    } finally {
      dispose();
    }
  });

  it("hides #btn-room-invite for non-host players in lobby, reveals it during active rounds, and moves focus safely on return to lobby", () => {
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
      const codeInput = root.querySelector<HTMLInputElement>("#inp-room")!;
      const nickInput = root.querySelector<HTMLInputElement>("#inp-nick")!;
      codeInput.value = "LOBBY";
      nickInput.value = "דני";
      codeInput
        .closest("form")!
        .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));

      const lobbyRoom = createRoomState("LOBBY", { hostPlays: false });
      lobbyRoom.phase = "lobby";
      lobbyRoom.players["p_dani"] = makePlayer({ id: "p_dani", nickname: "דני" });
      capturedCallbacks!.onJoinAck({
        type: "JOIN_ACK",
        accepted: true,
        playerId: "p_dani",
        assignedNickname: "דני",
        room: lobbyRoom,
      });

      const headerInviteBtn = root.querySelector<HTMLButtonElement>("#btn-room-invite")!;
      const headerLockBtn = root.querySelector<HTMLButtonElement>("#btn-header-room-lock")!;
      expect(headerInviteBtn.hidden).toBe(true);
      expect(headerLockBtn.hidden).toBe(true);

      // Host starts game -> non-host player sees #btn-room-invite but never #btn-header-room-lock
      const inputRoom = createRoomState("LOBBY", { hostPlays: false });
      inputRoom.phase = "input";
      inputRoom.players["p_dani"] = makePlayer({ id: "p_dani", nickname: "דני" });
      capturedCallbacks!.onRoomSync(inputRoom, Date.now());

      expect(headerInviteBtn.hidden).toBe(false);
      expect(headerLockBtn.hidden).toBe(true);

      // Player focuses #btn-room-invite, then host returns room to lobby -> focus moves off hidden button
      headerInviteBtn.focus();
      expect(document.activeElement).toBe(headerInviteBtn);
      capturedCallbacks!.onRoomSync(lobbyRoom, Date.now());

      expect(headerInviteBtn.hidden).toBe(true);
      expect(document.activeElement).not.toBe(headerInviteBtn);
    } finally {
      dispose();
    }
  });

  it("compacts mobile header controls below sm, preserves aria-label/title on all six buttons, and toggles #header-status-strip for spectators", async () => {
    type HostCbs = Parameters<typeof createHostTransport>[0];
    let capturedHostCallbacks: HostCbs | null = null;
    vi.mocked(createHostTransport).mockImplementationOnce((callbacks) => {
      capturedHostCallbacks = callbacks;
      return {
        roomCode: "HDR99",
        status: "ready" as const,
        relayHostToken: "mock_relay_token",
        relayPlayerSenders: {},
        playerReconnectTokens: {},
        start: vi.fn(() => {
          callbacks.onPeerStatusChange("ready", "HDR99");
        }),
        broadcast: vi.fn(),
        kickPeer: vi.fn(),
        reconnect: vi.fn(),
        dispose: vi.fn(),
      };
    });

    const dispose = mountNamesisApp(root);
    try {
      const topNav = root.querySelector<HTMLElement>("nav")!;
      const langBtn = root.querySelector<HTMLButtonElement>("#btn-lang-switcher")!;
      const statusStrip = root.querySelector<HTMLElement>("#header-status-strip")!;
      const spectatorPill = root.querySelector<HTMLElement>("#header-spectator-pill")!;

      // Home screen: full two-code language switcher visible at all widths, status strip hidden
      expect(topNav.className).toContain("safe-area-top-nav");
      expect(topNav.className).toContain("flex-wrap sm:flex-nowrap");
      expect(statusStrip.hidden).toBe(true);
      const homeLangSpans = Array.from(langBtn.querySelectorAll("span"));
      expect(homeLangSpans).toHaveLength(3);
      for (const span of homeLangSpans) {
        expect(span.className).not.toContain("hidden sm:inline");
      }

      // Enter multiplayer host room and start active round
      root.querySelector<HTMLButtonElement>("#btn-create-room")!.click();
      root.querySelector<HTMLButtonElement>("#btn-add-3-bots")!.click();
      root.querySelector<HTMLButtonElement>("#btn-start-game")!.click();

      const exitBtn = root.querySelector<HTMLButtonElement>("#btn-exit-room")!;
      const inviteBtn = root.querySelector<HTMLButtonElement>("#btn-room-invite")!;
      const lockBtn = root.querySelector<HTMLButtonElement>("#btn-header-room-lock")!;
      const helpBtn = root.querySelector<HTMLButtonElement>("#btn-how-to-play")!;
      const muteBtn = root.querySelector<HTMLButtonElement>("#btn-mute")!;

      // All six buttons keep >= 44x44px classes and full aria-label + title attributes
      for (const btn of [exitBtn, inviteBtn, lockBtn, langBtn, helpBtn, muteBtn]) {
        expect(btn.hidden).toBe(false);
        expect(btn.className).toContain("min-h-[44px]");
        expect(btn.className).toContain("min-w-[44px]");
        expect(btn.getAttribute("aria-label")).toBeTruthy();
        expect(btn.getAttribute("title")).toBeTruthy();
      }

      // Exit button collapses text label below sm while keeping directional icon mirroring
      expect(exitBtn.querySelector("span")?.className).toContain("hidden sm:inline");
      expect(exitBtn.querySelector("svg")?.getAttribute("class")).toContain("ltr:scale-x-[-1]");
      expect(inviteBtn.querySelector("span")?.getAttribute("dir")).toBe("ltr");

      // Inside room (Hebrew default): only active HE code stays visible below sm; divider & EN hide below sm
      const [heSpan, dividerSpan, enSpan] = Array.from(langBtn.querySelectorAll("span"));
      expect(heSpan?.className).not.toContain("hidden sm:inline");
      expect(dividerSpan?.className).toContain("hidden sm:inline");
      expect(enSpan?.className).toContain("hidden sm:inline");

      // Switching to English flips visible compact segment to EN while keeping aria-label + title
      langBtn.click();
      await vi.waitFor(() => {
        expect(document.documentElement.lang).toBe("en");
      });
      expect(enSpan?.className).not.toContain("hidden sm:inline");
      expect(dividerSpan?.className).toContain("hidden sm:inline");
      expect(heSpan?.className).toContain("hidden sm:inline");

      // Connecting a spectator reveals #header-spectator-pill inside the responsive secondary status strip
      expect(statusStrip.hidden).toBe(true);
      expect(statusStrip.className).toContain("order-3 basis-full");
      expect(statusStrip.className).toContain("sm:order-2 sm:basis-auto");
      capturedHostCallbacks!.onClientJoin("spec_hdr", "Watcher", false, undefined, true);
      expect(spectatorPill.hidden).toBe(false);
      expect(statusStrip.hidden).toBe(false);

      // Restore Hebrew locale for subsequent tests
      langBtn.click();
      await vi.waitFor(() => {
        expect(document.documentElement.lang).toBe("he");
      });
    } finally {
      dispose();
    }
  });
});

describe("Card backdrop-filter removal & gameplay aurora pausing", () => {
  it("removes backdrop-filter from card surfaces and blur(88px) from aurora while preserving floating chrome blur and reduced-motion rules", () => {
    const mainCss = readFileSync(resolve(process.cwd(), "src/styles/main.css"), "utf8");

    const glassCardRule = mainCss.match(/\.glass-card\s*\{[\s\S]*?\}/);
    const glassCardHighlightRule = mainCss.match(/\.glass-card-highlight\s*\{[\s\S]*?\}/);
    const glassCardDailyRule = mainCss.match(/\.glass-card-daily\s*\{[\s\S]*?\}/);
    const glassPillRule = mainCss.match(/\.glass-pill\s*\{[\s\S]*?\}/);
    const dialogBackdropRule = mainCss.match(/dialog::backdrop\s*\{[\s\S]*?\}/);
    const toastPillRule = mainCss.match(/\.namesis-toast-pill\s*\{[\s\S]*?\}/);

    expect(glassCardRule).not.toBeNull();
    expect(glassCardHighlightRule).not.toBeNull();
    expect(glassCardDailyRule).not.toBeNull();
    expect(glassPillRule).not.toBeNull();
    expect(dialogBackdropRule).not.toBeNull();
    expect(toastPillRule).not.toBeNull();

    // Repeating card classes must not use backdrop-filter
    expect(glassCardRule![0]).not.toMatch(/backdrop-filter/);
    expect(glassCardHighlightRule![0]).not.toMatch(/backdrop-filter/);
    expect(glassCardDailyRule![0]).not.toMatch(/backdrop-filter/);

    // Small floating chrome & overlay surfaces retain backdrop-filter
    expect(glassPillRule![0]).toMatch(/backdrop-filter:\s*blur\(12px\)/);
    expect(dialogBackdropRule![0]).toMatch(/backdrop-filter:\s*blur\(8px\)/);
    expect(toastPillRule![0]).toMatch(/backdrop-filter:\s*blur\(16px\)/);

    // Aurora pseudo-elements must not apply runtime filter: blur(88px)
    const auroraSharedRule = mainCss.match(
      /\.namesis-aurora::before,\s*\.namesis-aurora::after\s*\{[\s\S]*?\}/,
    );
    const auroraBeforeRule = mainCss.match(/\.namesis-aurora::before\s*\{[\s\S]*?\}/);
    const auroraAfterRule = mainCss.match(/\.namesis-aurora::after\s*\{[\s\S]*?\}/);
    expect(auroraSharedRule).not.toBeNull();
    expect(auroraBeforeRule).not.toBeNull();
    expect(auroraAfterRule).not.toBeNull();
    expect(auroraSharedRule![0]).not.toMatch(/filter:\s*blur\(88px\)/);
    expect(auroraBeforeRule![0]).not.toMatch(/filter:\s*blur\(88px\)/);
    expect(auroraAfterRule![0]).not.toMatch(/filter:\s*blur\(88px\)/);

    // Paused aurora state pauses animations and releases will-change
    const auroraPausedRule = mainCss.match(
      /\.namesis-aurora\[data-aurora-paused="true"\]::before,\s*\.namesis-aurora\[data-aurora-paused="true"\]::after\s*\{[\s\S]*?\}/,
    );
    expect(auroraPausedRule).not.toBeNull();
    expect(auroraPausedRule![0]).toContain("animation-play-state: paused;");
    expect(auroraPausedRule![0]).toContain("will-change: auto;");

    // Reduced-motion safeguard remains intact for aurora pseudo-elements
    const reducedMotionBlock = mainCss.match(
      /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[\s\S]*$/,
    );
    expect(reducedMotionBlock).not.toBeNull();
    expect(reducedMotionBlock![0]).toContain(".namesis-aurora::before,");
    expect(reducedMotionBlock![0]).toContain(".namesis-aurora::after,");
    expect(reducedMotionBlock![0]).toContain("animation: none !important;");
  });

  it("removes backdrop-blur-md from avatarPicker drawer and #scoring-error-banner while retaining it on floating overlays", () => {
    const avatarSource = readFileSync(
      resolve(process.cwd(), "src/ui/components/avatarPicker.ts"),
      "utf8",
    );
    const inputSource = readFileSync(resolve(process.cwd(), "src/ui/screens/input.ts"), "utf8");
    const lobbySource = readFileSync(resolve(process.cwd(), "src/ui/screens/lobby.ts"), "utf8");
    const hostStatusSource = readFileSync(
      resolve(process.cwd(), "src/ui/components/hostStatusBanner.ts"),
      "utf8",
    );

    expect(avatarSource).not.toContain("backdrop-blur-md");
    expect(inputSource).not.toContain("backdrop-blur-md");
    expect(lobbySource).toContain("backdrop-blur-xl");
    expect(hostStatusSource).toContain("backdrop-blur-md");
  });

  it("keeps auroraLayer active on home and lobby, and pauses it on countdown, input, results, and podium", async () => {
    const activePhases = ["countdown", "input", "results", "podium"] as const;

    for (const phase of activePhases) {
      localStorage.clear();
      sessionStorage.clear();
      window.history.replaceState(null, "", "/");
      document.body.innerHTML = "";
      const root = document.createElement("div");
      document.body.appendChild(root);

      const savedRoom = createRoomState("AUR12", { hostPlays: true });
      savedRoom.phase = phase;
      savedRoom.round = phase === "podium" ? savedRoom.settings.roundsCount : 1;
      savedRoom.players["host-AUR12"] = makePlayer({
        id: "host-AUR12",
        nickname: "מארח",
        isHost: true,
        score: 120,
      });
      savedRoom.players["bot-1"] = makePlayer({
        id: "bot-1",
        nickname: "בוט",
        isBot: true,
        score: 80,
      });
      if (phase === "countdown") {
        savedRoom.phaseStartedAt = Date.now();
      } else if (phase === "input") {
        savedRoom.roundEndsAt = Date.now() + 25_000;
        savedRoom.roundRemainingMs = 25_000;
      }

      saveHostSession({
        roomCode: "AUR12",
        relayHostToken: "tok_aurora_12",
        hostNickname: "מארח",
        localPlayerId: "host-AUR12",
        room: savedRoom,
        savedAt: Date.now(),
      });

      const dispose = mountNamesisApp(root);
      try {
        const auroraLayer = root.querySelector<HTMLElement>(".namesis-aurora");
        expect(auroraLayer).not.toBeNull();
        // Active on Home
        expect(auroraLayer!.dataset.auroraPaused).toBe("false");

        // Resume into target gameplay phase -> paused
        const resumeBtn = root.querySelector<HTMLButtonElement>("#btn-resume-host-session");
        expect(resumeBtn).not.toBeNull();
        resumeBtn!.click();
        expect(auroraLayer!.dataset.auroraPaused).toBe("true");
      } finally {
        dispose();
      }
    }

    // Verify Home -> Lobby keeps aurora active, and returning Home stays active
    localStorage.clear();
    document.body.innerHTML = "";
    const root = document.createElement("div");
    document.body.appendChild(root);
    const dispose = mountNamesisApp(root);
    try {
      const auroraLayer = root.querySelector<HTMLElement>(".namesis-aurora")!;
      expect(auroraLayer.dataset.auroraPaused).toBe("false");

      const hostBtn = Array.from(root.querySelectorAll<HTMLButtonElement>("button")).find((b) =>
        b.textContent?.includes("יצירת משחק חדש"),
      );
      expect(hostBtn).toBeDefined();
      hostBtn!.click();

      await vi.waitFor(() => {
        expect(root.querySelector("#btn-start-game")).not.toBeNull();
      });
      expect(auroraLayer.dataset.auroraPaused).toBe("false");
    } finally {
      dispose();
    }
  });
});

describe("Guard round increment and disable Next Round button", () => {
  let root: HTMLDivElement;

  const makeResultsRoom = (overrides?: Partial<RoomState>): RoomState => {
    const base = createRoomState("GRD1", {
      roundsCount: 3,
      roundDurationSec: 20,
      countdownSec: 3,
      constraintMode: "classic",
      hostPlays: true,
    });
    base.phase = "results";
    base.round = 1;
    base.constraint = "none";
    base.players = {
      p1: {
        id: "p1",
        nickname: "מארח",
        isHost: true,
        isBot: false,
        avatarEmoji: "🦊",
        avatarColor: "indigo",
        connected: true,
        score: 120,
        streak: 1,
        bestRarityCount: 15,
        firstPlaceCount: 1,
        validRounds: 1,
        joinedMidRound: false,
      },
      p2: {
        id: "p2",
        nickname: "נועה",
        isHost: false,
        isBot: false,
        avatarEmoji: "🦋",
        avatarColor: "pink",
        connected: true,
        score: 80,
        streak: 0,
        bestRarityCount: 500,
        firstPlaceCount: 0,
        validRounds: 1,
        joinedMidRound: false,
      },
    };
    base.roundResults[1] = [
      {
        playerId: "p1",
        nickname: "מארח",
        submittedName: "עתליה",
        canonicalName: "עתליה",
        count: 15,
        status: "valid",
        rank: 1,
        basePoints: 100,
        rarityBonus: 20,
        points: 120,
        rarityTier: "legendary",
        rarityPct: 0.01,
        source: "local_db",
      },
      {
        playerId: "p2",
        nickname: "נועה",
        submittedName: "דניאל",
        canonicalName: "דניאל",
        count: 500,
        status: "valid",
        rank: 2,
        basePoints: 80,
        rarityBonus: 0,
        points: 80,
        rarityTier: "mainstream",
        rarityPct: 1.5,
        source: "local_db",
      },
    ];
    return { ...base, ...overrides };
  };

  beforeEach(() => {
    document.body.innerHTML = "";
    localStorage.clear();
    sessionStorage.clear();
    root = document.createElement("div");
    document.body.appendChild(root);
  });

  afterEach(() => {
    vi.useRealTimers();
    document.body.innerHTML = "";
  });

  it("toggles #btn-next-round and #next-round-helper live via patch on disconnect, reconnect, and kick", () => {
    const onNextRound = vi.fn();
    const room = makeResultsRoom();
    const view = createResultsScreen(room, "host", "p1", new Map(), {
      onNextRound,
      onPlayCue: vi.fn(),
    });
    root.replaceChildren(view.element);

    // Finish reveal so CTA is unlocked
    root.querySelector<HTMLButtonElement>("#btn-skip-reveal")?.click();

    const nextBtn = root.querySelector<HTMLButtonElement>("#btn-next-round")!;
    const helper = root.querySelector<HTMLElement>("#next-round-helper")!;
    const leaderboardCard = root.querySelector<HTMLElement>("#leaderboard-card")!;

    expect(nextBtn.disabled).toBe(false);
    expect(nextBtn.className).toContain("disabled:opacity-45");
    expect(nextBtn.className).toContain("disabled:pointer-events-none");
    expect(nextBtn.hasAttribute("aria-describedby")).toBe(false);
    expect(helper.hidden).toBe(true);

    // Guest disconnects -> button disables, helper shows, clicks are ignored
    const disconnectedRoom = structuredClone(room);
    disconnectedRoom.players.p2!.connected = false;
    view.patch(disconnectedRoom);

    expect(nextBtn.disabled).toBe(true);
    expect(nextBtn.getAttribute("aria-describedby")).toBe("next-round-helper");
    expect(helper.hidden).toBe(false);
    expect(helper.textContent).toBe("נדרשים לפחות 2 שחקנים כדי להתחיל");
    nextBtn.click();
    expect(onNextRound).not.toHaveBeenCalled();

    // Guest reconnects -> button re-enables, helper hides, click works
    const reconnectedRoom = structuredClone(disconnectedRoom);
    reconnectedRoom.players.p2!.connected = true;
    view.patch(reconnectedRoom);

    expect(nextBtn.disabled).toBe(false);
    expect(nextBtn.hasAttribute("aria-describedby")).toBe(false);
    expect(helper.hidden).toBe(true);
    nextBtn.focus();
    expect(document.activeElement).toBe(nextBtn);

    // Host kicks guest while #btn-next-round has focus -> disables and moves focus to #leaderboard-card
    const kickedRoom = structuredClone(reconnectedRoom);
    delete kickedRoom.players.p2;
    view.patch(kickedRoom);

    expect(nextBtn.disabled).toBe(true);
    expect(helper.hidden).toBe(false);
    expect(document.activeElement).toBe(leaderboardCard);

    view.dispose();
  });

  it("transfers finishReveal focus to #leaderboard-card when #btn-next-round is disabled", () => {
    const room = makeResultsRoom();
    room.players.p2!.connected = false;
    const view = createResultsScreen(room, "host", "p1", new Map(), {
      onNextRound: vi.fn(),
      onPlayCue: vi.fn(),
    });
    root.replaceChildren(view.element);

    const skipBtn = root.querySelector<HTMLButtonElement>("#btn-skip-reveal")!;
    const nextBtn = root.querySelector<HTMLButtonElement>("#btn-next-round")!;
    const helper = root.querySelector<HTMLElement>("#next-round-helper")!;
    const leaderboardCard = root.querySelector<HTMLElement>("#leaderboard-card")!;

    skipBtn.focus();
    skipBtn.click();

    expect(nextBtn.disabled).toBe(true);
    expect(helper.hidden).toBe(false);
    expect(helper.classList.contains("reveal-card-visible")).toBe(true);
    expect(helper.hasAttribute("aria-hidden")).toBe(false);
    expect(document.activeElement).toBe(leaderboardCard);

    view.dispose();
  });

  it("keeps #btn-next-round enabled on final rounds with 1 active player and in solo sessions with a bot", () => {
    // 1. Final round with only 1 connected player
    const onFinalNext = vi.fn();
    const finalRoom = makeResultsRoom({ round: 3 });
    finalRoom.roundResults[3] = finalRoom.roundResults[1]!;
    finalRoom.players.p2!.connected = false;
    const finalView = createResultsScreen(finalRoom, "host", "p1", new Map(), {
      onNextRound: onFinalNext,
      onPlayCue: vi.fn(),
    });
    root.replaceChildren(finalView.element);
    root.querySelector<HTMLButtonElement>("#btn-skip-reveal")?.click();

    const finalBtn = root.querySelector<HTMLButtonElement>("#btn-next-round")!;
    const finalHelper = root.querySelector<HTMLElement>("#next-round-helper")!;
    expect(finalBtn.disabled).toBe(false);
    expect(finalHelper.hidden).toBe(true);
    finalBtn.click();
    expect(onFinalNext).toHaveBeenCalledTimes(1);
    finalView.dispose();

    // 2. Non-final solo round with host + 1 bot
    const onSoloNext = vi.fn();
    const soloRoom = makeResultsRoom({ round: 1 });
    soloRoom.players.p2!.isBot = true;
    soloRoom.players.p2!.connected = false;
    const soloView = createResultsScreen(
      soloRoom,
      "host",
      "p1",
      new Map(),
      {
        onNextRound: onSoloNext,
        onPlayCue: vi.fn(),
      },
      { soloMode: true },
    );
    root.replaceChildren(soloView.element);
    root.querySelector<HTMLButtonElement>("#btn-skip-reveal")?.click();

    const soloBtn = root.querySelector<HTMLButtonElement>("#btn-next-round")!;
    const soloHelper = root.querySelector<HTMLElement>("#next-round-helper")!;
    expect(soloBtn.disabled).toBe(false);
    expect(soloHelper.hidden).toBe(true);
    soloBtn.click();
    expect(onSoloNext).toHaveBeenCalledTimes(1);
    soloView.dispose();
  });

  it("preserves room.round on repeated advanceFromResults attempts with 1 active player, recovers cleanly on reconnect, and still opens Podium on final round", async () => {
    vi.useFakeTimers();
    type HostCallbacksArg = Parameters<typeof createHostTransport>[0];
    let capturedCallbacks: HostCallbacksArg | null = null;
    vi.mocked(createHostTransport).mockImplementationOnce((callbacks) => {
      capturedCallbacks = callbacks;
      let currentCode = "";
      return {
        get status() {
          return "ready" as const;
        },
        get roomCode() {
          return currentCode;
        },
        get relayHostToken() {
          return "mock_relay_token";
        },
        get relayPlayerSenders() {
          return {};
        },
        get playerReconnectTokens() {
          return {};
        },
        start(code: string) {
          currentCode = code;
          callbacks.onPeerStatusChange("ready", code);
        },
        reconnect: vi.fn(),
        broadcast: vi.fn(),
        kickPeer: vi.fn(),
        dispose: vi.fn(),
      };
    });

    const dispose = mountNamesisApp(root);
    try {
      // Create 3-round multiplayer room (host plays + 1 guest)
      root.querySelector<HTMLButtonElement>("#btn-create-room")!.click();
      await vi.waitFor(() => {
        expect(root.querySelector("#btn-start-game")).not.toBeNull();
      });
      root.querySelector<HTMLInputElement>('input[name="lobby-rounds"][value="3"]')!.click();
      root.querySelector<HTMLInputElement>('input[name="lobby-timer"][value="20"]')!.click();
      root.querySelector<HTMLButtonElement>("#btn-toggle-host-plays")!.click();

      expect(capturedCallbacks).not.toBeNull();
      capturedCallbacks!.onClientJoin("peer_noa", "נועה", false);

      // Start Round 1 and reach Round 1 Results
      root.querySelector<HTMLButtonElement>("#btn-start-game")!.click();
      await vi.advanceTimersByTimeAsync(3_500);
      await vi.advanceTimersByTimeAsync(21_000);
      expect(root.textContent).toContain("תוצאות סיבוב 1 מתוך 3");

      root.querySelector<HTMLButtonElement>("#btn-skip-reveal")?.click();
      const nextBtn = root.querySelector<HTMLButtonElement>("#btn-next-round")!;
      const helper = root.querySelector<HTMLElement>("#next-round-helper")!;
      expect(nextBtn.disabled).toBe(false);
      expect(helper.hidden).toBe(true);

      // Guest disconnects during Round 1 results
      capturedCallbacks!.onPeerDisconnected("peer_noa");
      expect(nextBtn.disabled).toBe(true);
      expect(helper.hidden).toBe(false);
      expect(helper.textContent).toBe("נדרשים לפחות 2 שחקנים כדי להתחיל");

      // Even if advanceFromResults is triggered repeatedly (e.g., stale button state),
      // room.round must NOT increment and must NOT jump to Podium
      for (let i = 0; i < 4; i += 1) {
        nextBtn.disabled = false;
        nextBtn.click();
      }
      expect(root.querySelector("#toast-banner")?.textContent).toBe(
        "נדרשים לפחות 2 שחקנים כדי להתחיל",
      );
      expect(root.querySelector("#podium-grid")).toBeNull();
      expect(root.textContent).toContain("תוצאות סיבוב 1 מתוך 3");

      // Guest reconnects -> CTA re-enables and advances to Round 2 (no skipped rounds)
      capturedCallbacks!.onClientJoin("peer_noa", "נועה", true);
      expect(nextBtn.disabled).toBe(false);
      expect(helper.hidden).toBe(true);

      nextBtn.click();
      await vi.advanceTimersByTimeAsync(3_500);
      await vi.advanceTimersByTimeAsync(21_000);
      expect(root.textContent).toContain("תוצאות סיבוב 2 מתוך 3");

      // Advance to Round 3 (final round)
      root.querySelector<HTMLButtonElement>("#btn-skip-reveal")?.click();
      root.querySelector<HTMLButtonElement>("#btn-next-round")!.click();
      await vi.advanceTimersByTimeAsync(3_500);
      await vi.advanceTimersByTimeAsync(21_000);
      expect(root.textContent).toContain("תוצאות סיבוב 3 מתוך 3");

      // Guest disconnects on final round results -> Podium CTA must stay enabled and open Podium
      root.querySelector<HTMLButtonElement>("#btn-skip-reveal")?.click();
      capturedCallbacks!.onPeerDisconnected("peer_noa");
      const finalBtn = root.querySelector<HTMLButtonElement>("#btn-next-round")!;
      const finalHelper = root.querySelector<HTMLElement>("#next-round-helper")!;
      expect(finalBtn.disabled).toBe(false);
      expect(finalHelper.hidden).toBe(true);

      finalBtn.click();
      await vi.waitFor(() => {
        expect(root.querySelector("#podium-grid")).not.toBeNull();
      });
    } finally {
      dispose();
    }
  });

  describe("Lobby ready-up toggle, ready pills, host readiness counter & reset lifecycle", () => {
    it("renders guest ready toggle with aria-pressed and player row ready pills while hiding toggle for spectators", () => {
      const room: RoomState = {
        ...createRoomState("RDY10"),
        phase: "lobby",
        players: {
          p_noa: makePlayer({ id: "p_noa", nickname: "נועה", ready: false }),
          p_dan: makePlayer({ id: "p_dan", nickname: "דניאל", ready: true }),
          bot_1: makePlayer({ id: "bot_1", nickname: "בוט", isBot: true, ready: true }),
        },
      };
      const onToggleReady = vi.fn();
      const guestLobby = createLobbyScreen(
        room,
        "player",
        "p_noa",
        "ready",
        "https://namesis.app/",
        "מארח",
        {
          onUpdateSettings: vi.fn(),
          onToggleHostPlays: vi.fn(),
          onHostNicknameChange: vi.fn(),
          onToggleReady,
          onAddBot: vi.fn(),
          onKickPlayer: vi.fn(),
          onStartGame: vi.fn(),
          onNotify: vi.fn(),
        },
      );

      const readyBtn = guestLobby.element.querySelector<HTMLButtonElement>("#btn-toggle-ready")!;
      expect(readyBtn).not.toBeNull();
      expect(readyBtn.textContent).toBe("מוכן!");
      expect(readyBtn.getAttribute("aria-pressed")).toBe("false");

      // Only connected human guest with ready: true shows the green pill (bots never show it)
      const initialBadges = guestLobby.element.querySelectorAll('[data-ready-badge="true"]');
      expect(initialBadges).toHaveLength(1);
      expect(initialBadges[0]?.textContent).toBe("✓ מוכן");

      // Clicking toggles ready to true
      readyBtn.click();
      expect(onToggleReady).toHaveBeenCalledTimes(1);
      expect(onToggleReady).toHaveBeenLastCalledWith(true);

      // Patching room with p_noa ready updates toggle button and adds ready pill
      const updatedRoom: RoomState = {
        ...room,
        players: {
          ...room.players,
          p_noa: { ...room.players["p_noa"]!, ready: true },
        },
      };
      guestLobby.patch(updatedRoom, "ready");
      expect(readyBtn.textContent).toBe("מוכן ✓");
      expect(readyBtn.getAttribute("aria-pressed")).toBe("true");
      expect(guestLobby.element.querySelectorAll('[data-ready-badge="true"]')).toHaveLength(2);

      // Clicking again toggles ready to false
      readyBtn.click();
      expect(onToggleReady).toHaveBeenCalledTimes(2);
      expect(onToggleReady).toHaveBeenLastCalledWith(false);
      guestLobby.dispose();

      // Spectator lobby does NOT render the ready toggle button
      const spectatorLobby = createLobbyScreen(
        room,
        "spectator",
        "spec_1",
        "ready",
        "https://namesis.app/",
        "מארח",
        {
          onUpdateSettings: vi.fn(),
          onToggleHostPlays: vi.fn(),
          onHostNicknameChange: vi.fn(),
          onToggleReady: vi.fn(),
          onAddBot: vi.fn(),
          onKickPlayer: vi.fn(),
          onStartGame: vi.fn(),
          onNotify: vi.fn(),
        },
      );
      expect(spectatorLobby.element.querySelector("#btn-toggle-ready")).toBeNull();
      spectatorLobby.dispose();
    });

    it("shows non-blocking host readiness counter for connected human guests only and hides it when none are connected or in solo mode", () => {
      const room: RoomState = {
        ...createRoomState("RDY11"),
        phase: "lobby",
        players: {
          host_ABC12: makePlayer({
            id: "host_ABC12",
            nickname: "מארח",
            isHost: true,
            ready: true,
          }),
          bot_1: makePlayer({ id: "bot_1", nickname: "בוט", isBot: true, ready: true }),
          p_noa: makePlayer({ id: "p_noa", nickname: "נועה", connected: true, ready: true }),
          p_dan: makePlayer({ id: "p_dan", nickname: "דניאל", connected: true, ready: true }),
          p_itai: makePlayer({ id: "p_itai", nickname: "איתי", connected: true, ready: false }),
          p_off: makePlayer({ id: "p_off", nickname: "מנותק", connected: false, ready: true }),
        },
      };
      const hostLobby = createLobbyScreen(
        room,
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

      const counter = hostLobby.element.querySelector<HTMLElement>("#lobby-ready-counter")!;
      const startBtn = hostLobby.element.querySelector<HTMLButtonElement>("#btn-start-game")!;
      expect(counter).not.toBeNull();
      expect(counter.hidden).toBe(false);
      expect(counter.textContent).toContain("2/3 מוכנים");
      expect(startBtn.disabled).toBe(false);

      // Only the 2 ready connected human guests get ready badges (not host, bot, or disconnected)
      expect(hostLobby.element.querySelectorAll('[data-ready-badge="true"]')).toHaveLength(2);

      // Even when 0/3 guests are ready, start remains enabled (non-blocking)
      hostLobby.patch(
        {
          ...room,
          players: {
            ...room.players,
            p_noa: { ...room.players["p_noa"]!, ready: false },
            p_dan: { ...room.players["p_dan"]!, ready: false },
          },
        },
        "ready",
      );
      expect(counter.hidden).toBe(false);
      expect(counter.textContent).toContain("0/3 מוכנים");
      expect(startBtn.disabled).toBe(false);

      // When 0 human guests are connected (only host + bot), counter hides
      hostLobby.patch(
        {
          ...room,
          players: {
            host_ABC12: room.players["host_ABC12"]!,
            bot_1: room.players["bot_1"]!,
          },
        },
        "ready",
      );
      expect(counter.hidden).toBe(true);
      expect(startBtn.disabled).toBe(false);
      hostLobby.dispose();

      // Solo mode never displays readiness counter
      const soloLobby = createLobbyScreen(
        room,
        "host",
        "host_ABC12",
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
        { soloMode: true },
      );
      expect(soloLobby.element.querySelector<HTMLElement>("#lobby-ready-counter")!.hidden).toBe(
        true,
      );
      soloLobby.dispose();
    });

    it("syncs guest ready toggles on host, clears ready on disconnect/round-start/rematch, and supports optimistic guest toggle", async () => {
      vi.useFakeTimers();
      const root = document.createElement("div");
      document.body.appendChild(root);

      type HostCallbacksArg = Parameters<typeof createHostTransport>[0];
      let capturedCallbacks: HostCallbacksArg | null = null;
      const broadcastedRooms: RoomState[] = [];

      vi.mocked(createHostTransport).mockImplementationOnce((callbacks) => {
        capturedCallbacks = callbacks;
        let currentCode = "";
        return {
          get status() {
            return "ready" as const;
          },
          get roomCode() {
            return currentCode;
          },
          get relayHostToken() {
            return "mock_relay_token";
          },
          get relayPlayerSenders() {
            return {};
          },
          get playerReconnectTokens() {
            return {};
          },
          start(code: string) {
            currentCode = code;
            callbacks.onPeerStatusChange("ready", code);
          },
          reconnect: vi.fn(),
          broadcast: vi.fn((r: RoomState) => {
            broadcastedRooms.push(structuredClone(r));
          }),
          kickPeer: vi.fn(),
          dispose: vi.fn(),
        };
      });

      const dispose = mountNamesisApp(root);
      try {
        root.querySelector<HTMLButtonElement>("#btn-create-room")!.click();
        await vi.waitFor(() => {
          expect(root.querySelector("#btn-start-game")).not.toBeNull();
        });

        // Use 3 rounds and 20s timer for fast game completion
        root.querySelector<HTMLInputElement>('input[name="lobby-rounds"][value="3"]')!.click();
        root.querySelector<HTMLInputElement>('input[name="lobby-timer"][value="20"]')!.click();

        expect(capturedCallbacks).not.toBeNull();
        capturedCallbacks!.onClientJoin("peer_noa", "נועה", false);
        capturedCallbacks!.onClientJoin("peer_dan", "דניאל", false);

        const counter = root.querySelector<HTMLElement>("#lobby-ready-counter")!;
        expect(counter.hidden).toBe(false);
        expect(counter.textContent).toContain("0/2 מוכנים");

        // Guest 1 marks ready -> counter updates to 1/2 and badge appears
        capturedCallbacks!.onClientSetReady?.("peer_noa", true);
        expect(counter.textContent).toContain("1/2 מוכנים");
        expect(root.querySelectorAll('[data-ready-badge="true"]')).toHaveLength(1);

        // Guest 1 disconnects -> ready cleared, counter shows 0/1
        capturedCallbacks!.onPeerDisconnected("peer_noa");
        expect(counter.textContent).toContain("0/1 מוכנים");
        expect(root.querySelectorAll('[data-ready-badge="true"]')).toHaveLength(0);

        // Guest 1 rejoins -> ready stays false (0/2)
        capturedCallbacks!.onClientJoin("peer_noa", "נועה", true);
        expect(counter.textContent).toContain("0/2 מוכנים");

        // Both guests mark ready -> 2/2 מוכנים
        capturedCallbacks!.onClientSetReady?.("peer_noa", true);
        capturedCallbacks!.onClientSetReady?.("peer_dan", true);
        expect(counter.textContent).toContain("2/2 מוכנים");

        // Start Round 1 -> ready flags reset to false on round start
        broadcastedRooms.length = 0;
        root.querySelector<HTMLButtonElement>("#btn-start-game")!.click();
        const roundStartBroadcast = broadcastedRooms.find((r) => r.phase === "countdown");
        expect(roundStartBroadcast).toBeDefined();
        expect(roundStartBroadcast!.players["peer_noa"]?.ready).toBe(false);
        expect(roundStartBroadcast!.players["peer_dan"]?.ready).toBe(false);

        // Play through all 3 rounds to Podium, then click Play Again to return to lobby
        for (let r = 1; r <= 3; r += 1) {
          await vi.advanceTimersByTimeAsync(3_500);
          await vi.advanceTimersByTimeAsync(21_000);
          root.querySelector<HTMLButtonElement>("#btn-skip-reveal")?.click();
          root.querySelector<HTMLButtonElement>("#btn-next-round")!.click();
        }
        await vi.waitFor(() => {
          expect(root.querySelector("#btn-play-again")).not.toBeNull();
        });

        root.querySelector<HTMLButtonElement>("#btn-play-again")!.click();
        await vi.waitFor(() => {
          expect(root.querySelector("#lobby-ready-counter")).not.toBeNull();
        });

        // After rematch reset, readiness is 0/2 with no ready badges
        const rematchCounter = root.querySelector<HTMLElement>("#lobby-ready-counter")!;
        expect(rematchCounter.textContent).toContain("0/2 מוכנים");
        expect(root.querySelectorAll('[data-ready-badge="true"]')).toHaveLength(0);
      } finally {
        dispose();
        root.remove();
        vi.useRealTimers();
      }
    });

    it("disables #btn-toggle-ready with connecting/reconnecting labels when peerStatus !== 'ready' and re-enables when ready", () => {
      const room: RoomState = {
        ...createRoomState("RDY12"),
        phase: "lobby",
        players: {
          host_RDY12: makePlayer({ id: "host_RDY12", nickname: "מארח", isHost: true }),
          p_noa: makePlayer({ id: "p_noa", nickname: "נועה", ready: false }),
        },
      };
      const onToggleReady = vi.fn();
      const guestLobby = createLobbyScreen(
        room,
        "player",
        "p_noa",
        "connecting",
        "https://namesis.app/",
        "מארח",
        {
          onUpdateSettings: vi.fn(),
          onToggleHostPlays: vi.fn(),
          onHostNicknameChange: vi.fn(),
          onToggleReady,
          onAddBot: vi.fn(),
          onKickPlayer: vi.fn(),
          onStartGame: vi.fn(),
          onNotify: vi.fn(),
        },
      );

      const readyBtn = guestLobby.element.querySelector<HTMLButtonElement>("#btn-toggle-ready")!;
      expect(readyBtn.disabled).toBe(true);
      expect(readyBtn.textContent).toBe("מתחבר לחדר...");
      readyBtn.click();
      expect(onToggleReady).not.toHaveBeenCalled();

      // Reconnecting & offline states remain disabled with reconnecting label
      guestLobby.patch(room, "reconnecting");
      expect(readyBtn.disabled).toBe(true);
      expect(readyBtn.textContent).toBe("מתחבר מחדש...");
      readyBtn.click();
      expect(onToggleReady).not.toHaveBeenCalled();

      guestLobby.patch(room, "offline");
      expect(readyBtn.disabled).toBe(true);
      expect(readyBtn.textContent).toBe("מתחבר מחדש...");

      // Re-enables automatically once peerStatus becomes "ready"
      guestLobby.patch(room, "ready");
      expect(readyBtn.disabled).toBe(false);
      expect(readyBtn.textContent).toBe("מוכן!");
      readyBtn.click();
      expect(onToggleReady).toHaveBeenCalledTimes(1);
      expect(onToggleReady).toHaveBeenLastCalledWith(true);
      guestLobby.dispose();
    });

    it("styles #lobby-ready-counter neutrally until all human guests are ready and routes updates through the shared polite announcer", () => {
      const unmountAnnouncer = mountAnnouncerScope(root, "root");
      const getPoliteText = (): string => {
        const announcer = getActiveAnnouncerElement()!;
        const slots = announcer.querySelectorAll<HTMLElement>(
          '[data-namesis-live-region="polite"]',
        );
        return `${slots[0]?.textContent ?? ""}${slots[1]?.textContent ?? ""}`;
      };

      try {
        const baseRoom: RoomState = {
          ...createRoomState("RDY13"),
          phase: "lobby",
          players: {
            host_RDY13: makePlayer({ id: "host_RDY13", nickname: "מארח", isHost: true }),
            bot_1: makePlayer({ id: "bot_1", nickname: "בוט", isBot: true }),
          },
        };
        const hostLobby = createLobbyScreen(
          baseRoom,
          "host",
          "host_RDY13",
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
        root.appendChild(hostLobby.element);

        const counter = hostLobby.element.querySelector<HTMLElement>("#lobby-ready-counter")!;
        const startBtn = hostLobby.element.querySelector<HTMLButtonElement>("#btn-start-game")!;

        // Visual pill must not carry role="status" or aria-live
        expect(counter.getAttribute("role")).toBeNull();
        expect(counter.getAttribute("aria-live")).toBeNull();
        expect(counter.hidden).toBe(true);

        // 0/2 ready -> neutral slate surface + waiting icon
        const twoGuestsZeroReady: RoomState = {
          ...baseRoom,
          players: {
            ...baseRoom.players,
            p_noa: makePlayer({ id: "p_noa", nickname: "נועה", connected: true, ready: false }),
            p_dan: makePlayer({ id: "p_dan", nickname: "דניאל", connected: true, ready: false }),
          },
        };
        hostLobby.patch(twoGuestsZeroReady, "ready");
        expect(counter.hidden).toBe(false);
        expect(counter.dataset["readyState"]).toBe("waiting");
        expect(counter.className).toContain("bg-slate-900/90");
        expect(counter.className).not.toContain("bg-emerald-950/90");
        expect(
          counter.querySelector<HTMLElement>("[data-ready-counter-icon]")?.dataset[
            "readyCounterIcon"
          ],
        ).toBe("waiting");
        expect(startBtn.disabled).toBe(false);

        // 1/2 ready -> still neutral slate + waiting icon, shared polite announcer updates
        hostLobby.patch(
          {
            ...twoGuestsZeroReady,
            players: {
              ...twoGuestsZeroReady.players,
              p_noa: { ...twoGuestsZeroReady.players["p_noa"]!, ready: true },
            },
          },
          "ready",
        );
        expect(counter.dataset["readyState"]).toBe("waiting");
        expect(counter.className).toContain("bg-slate-900/90");
        expect(counter.className).not.toContain("bg-emerald-950/90");
        expect(getPoliteText()).toBe("1/2 מוכנים");

        // 2/2 ready -> emerald surface + checkmark icon, shared polite announcer updates
        hostLobby.patch(
          {
            ...twoGuestsZeroReady,
            players: {
              ...twoGuestsZeroReady.players,
              p_noa: { ...twoGuestsZeroReady.players["p_noa"]!, ready: true },
              p_dan: { ...twoGuestsZeroReady.players["p_dan"]!, ready: true },
            },
          },
          "ready",
        );
        expect(counter.dataset["readyState"]).toBe("all-ready");
        expect(counter.className).toContain("bg-emerald-950/90");
        expect(counter.className).not.toContain("bg-slate-900/90");
        expect(
          counter.querySelector<HTMLElement>("[data-ready-counter-icon]")?.dataset[
            "readyCounterIcon"
          ],
        ).toBe("all-ready");
        expect(getPoliteText()).toBe("2/2 מוכנים");

        // All human guests leave -> pill hides
        hostLobby.patch(baseRoom, "ready");
        expect(counter.hidden).toBe(true);
        hostLobby.dispose();
        hostLobby.element.remove();
      } finally {
        unmountAnnouncer();
      }
    });

    it("resets guest ready flags with notices on core match rule changes while preserving them for non-gameplay toggles", async () => {
      const root = document.createElement("div");
      document.body.appendChild(root);

      type HostCallbacksArg = Parameters<typeof createHostTransport>[0];
      let capturedCallbacks: HostCallbacksArg | null = null;
      const broadcastedRooms: RoomState[] = [];

      vi.mocked(createHostTransport).mockImplementationOnce((callbacks) => {
        capturedCallbacks = callbacks;
        let currentCode = "";
        return {
          get status() {
            return "ready" as const;
          },
          get roomCode() {
            return currentCode;
          },
          get relayHostToken() {
            return "mock_relay_token";
          },
          get relayPlayerSenders() {
            return {};
          },
          get playerReconnectTokens() {
            return {};
          },
          start(code: string) {
            currentCode = code;
            callbacks.onPeerStatusChange("ready", code);
          },
          reconnect: vi.fn(),
          broadcast: vi.fn((r: RoomState) => {
            broadcastedRooms.push(structuredClone(r));
          }),
          kickPeer: vi.fn(),
          dispose: vi.fn(),
        };
      });

      const dispose = mountNamesisApp(root);
      try {
        root.querySelector<HTMLButtonElement>("#btn-create-room")!.click();
        await vi.waitFor(() => {
          expect(root.querySelector("#btn-start-game")).not.toBeNull();
        });

        capturedCallbacks!.onClientJoin("peer_noa", "נועה", false);
        capturedCallbacks!.onClientJoin("peer_dan", "דניאל", false);
        capturedCallbacks!.onClientSetReady?.("peer_noa", true);
        capturedCallbacks!.onClientSetReady?.("peer_dan", true);

        const counter = root.querySelector<HTMLElement>("#lobby-ready-counter")!;
        expect(counter.textContent).toContain("2/2 מוכנים");
        expect(counter.dataset["readyState"]).toBe("all-ready");

        // Non-gameplay toggle (allowSpectators) preserves guest ready flags
        root.querySelector<HTMLButtonElement>("#btn-toggle-allow-spectators")!.click();
        expect(counter.textContent).toContain("2/2 מוכנים");
        expect(counter.dataset["readyState"]).toBe("all-ready");

        // Core rule change: rounds count -> resets ready flags, broadcasts, shows neutral 0/2 + notice
        broadcastedRooms.length = 0;
        root.querySelector<HTMLInputElement>('input[name="lobby-rounds"][value="3"]')!.click();
        expect(counter.textContent).toContain("0/2 מוכנים");
        expect(counter.dataset["readyState"]).toBe("waiting");
        expect(broadcastedRooms.at(-1)?.players["peer_noa"]?.ready).toBe(false);
        expect(broadcastedRooms.at(-1)?.players["peer_dan"]?.ready).toBe(false);
        expect(root.querySelector("#toast-banner")?.textContent).toContain(
          "חוקי המשחק עודכנו — האורחים צריכים לסמן מוכנות מחדש",
        );

        // Ready up again, then change timer duration -> resets again
        capturedCallbacks!.onClientSetReady?.("peer_noa", true);
        expect(counter.textContent).toContain("1/2 מוכנים");
        root.querySelector<HTMLInputElement>('input[name="lobby-timer"][value="20"]')!.click();
        expect(counter.textContent).toContain("0/2 מוכנים");

        // Ready up again, then change constraint mode -> resets again
        capturedCallbacks!.onClientSetReady?.("peer_noa", true);
        expect(counter.textContent).toContain("1/2 מוכנים");
        root.querySelector<HTMLButtonElement>("#btn-mode-spicy")!.click();
        expect(counter.textContent).toContain("0/2 מוכנים");

        // Ready up again, then switch to custom mode and toggle a custom rule -> resets again
        capturedCallbacks!.onClientSetReady?.("peer_noa", true);
        root.querySelector<HTMLButtonElement>("#btn-mode-custom")!.click();
        expect(counter.textContent).toContain("0/2 מוכנים");

        capturedCallbacks!.onClientSetReady?.("peer_noa", true);
        const firstCustomCheckbox = root.querySelector<HTMLInputElement>(
          "#custom-rule-pool-drawer input[type='checkbox']",
        )!;
        firstCustomCheckbox.click();
        expect(counter.textContent).toContain("0/2 מוכנים");

        // Ready up again, then change country -> resets again
        capturedCallbacks!.onClientSetReady?.("peer_noa", true);
        expect(counter.textContent).toContain("1/2 מוכנים");
        root.querySelector<HTMLButtonElement>("#btn-lobby-country-US")!.click();
        expect(counter.textContent).toContain("0/2 מוכנים");
      } finally {
        dispose();
        root.remove();
      }
    });

    it("shows a feedback toast when guest setReady returns false and notifies guest when host rule change resets ready", async () => {
      const root = document.createElement("div");
      document.body.appendChild(root);

      type ClientCallbacksArg = Parameters<typeof createClientTransport>[0];
      let capturedClientCallbacks: ClientCallbacksArg | null = null;
      let setReadyReturnValue = false;

      vi.mocked(createClientTransport).mockImplementationOnce((callbacks) => {
        capturedClientCallbacks = callbacks;
        return {
          get status() {
            return "ready" as const;
          },
          get isLocalTab() {
            return false;
          },
          get reconnectState() {
            return {
              state: "idle" as const,
              attempt: 0,
              maxAttempts: 3,
              reason: null,
            };
          },
          connect: vi.fn(),
          reconnect: vi.fn(),
          leave: vi.fn(),
          submitGuess: vi.fn().mockResolvedValue(true),
          sendReaction: vi.fn(),
          updateAvatar: vi.fn(),
          updateNickname: vi.fn(),
          setReady: vi.fn(() => setReadyReturnValue),
          claimSeat: vi.fn(),
          dispose: vi.fn(),
        };
      });

      const dispose = mountNamesisApp(root);
      try {
        const roomInput = root.querySelector<HTMLInputElement>("#inp-room")!;
        const nickInput = root.querySelector<HTMLInputElement>("#inp-nick")!;
        roomInput.value = "RDY99";
        roomInput.dispatchEvent(new Event("input", { bubbles: true }));
        nickInput.value = "נועה";
        nickInput.dispatchEvent(new Event("input", { bubbles: true }));
        root.querySelector<HTMLButtonElement>("#btn-join-room")!.click();

        await vi.waitFor(() => {
          expect(capturedClientCallbacks).not.toBeNull();
        });

        const initialRoom: RoomState = {
          ...createRoomState("RDY99"),
          version: 1,
          updatedAt: 1000,
          phase: "lobby",
          players: {
            host_RDY99: makePlayer({ id: "host_RDY99", nickname: "מארח", isHost: true }),
            p_noa: makePlayer({ id: "p_noa", nickname: "נועה", ready: false }),
          },
        };
        capturedClientCallbacks!.onStatusChange("ready");
        capturedClientCallbacks!.onJoinAck({
          type: "JOIN_ACK",
          accepted: true,
          playerId: "p_noa",
          assignedNickname: "נועה",
          role: "player",
          room: initialRoom,
        });

        await vi.waitFor(() => {
          expect(root.querySelector("#btn-toggle-ready")).not.toBeNull();
        });

        const readyBtn = root.querySelector<HTMLButtonElement>("#btn-toggle-ready")!;
        // When setReady returns false, show feedback toast instead of silent drop
        setReadyReturnValue = false;
        readyBtn.click();
        expect(root.querySelector("#toast-banner")?.textContent).toContain(
          "לא ניתן לעדכן מוכנות בזמן חיבור מחדש",
        );
        expect(readyBtn.getAttribute("aria-pressed")).toBe("false");

        // When setReady succeeds, optimistic ready sets aria-pressed="true"
        setReadyReturnValue = true;
        readyBtn.click();
        expect(readyBtn.getAttribute("aria-pressed")).toBe("true");

        // Host broadcasts a core rule change (roundsCount: 3) that resets p_noa.ready to false
        capturedClientCallbacks!.onRoomSync(
          {
            ...initialRoom,
            version: 2,
            updatedAt: 2000,
            settings: {
              ...initialRoom.settings,
              roundsCount: 3,
            },
            players: {
              ...initialRoom.players,
              p_noa: { ...initialRoom.players["p_noa"]!, ready: false },
            },
          },
          2000,
        );
        expect(readyBtn.getAttribute("aria-pressed")).toBe("false");
        expect(root.querySelector("#toast-banner")?.textContent).toContain(
          "המארח עדכן את חוקי המשחק — לחצו שוב על מוכן לאישור",
        );
      } finally {
        dispose();
        root.remove();
      }
    });
  });
});

describe("Spectator Lobby Direct Seat Claim & Rematch Prompt", () => {
  let root: HTMLDivElement;

  beforeEach(() => {
    root = document.createElement("div");
    document.body.appendChild(root);
    window.history.replaceState({}, "", "/");
    localStorage.clear();
    sessionStorage.clear();
  });

  afterEach(() => {
    root.remove();
    vi.restoreAllMocks();
  });

  it("renders interactive spectator seat-claim card with open capacity, inline validation, and disabled locked/full states", () => {
    const room = createRoomState("SEAT1");
    room.players = {
      p1: makePlayer({ id: "p1", nickname: "עומר", isHost: true }),
      p2: makePlayer({ id: "p2", nickname: "נועה" }),
    };
    room.spectators = {
      spec_dana: {
        id: "spec_dana",
        nickname: "דנה",
        connected: true,
        joinedAt: Date.now(),
      },
    };
    const onClaimSeat = vi.fn(() => true);

    const lobby = createLobbyScreen(
      room,
      "spectator",
      "spec_dana",
      "ready",
      "https://example.com",
      "",
      {
        onUpdateSettings: vi.fn(),
        onToggleHostPlays: vi.fn(),
        onHostNicknameChange: vi.fn(),
        onAddBot: vi.fn(),
        onKickPlayer: vi.fn(),
        onStartGame: vi.fn(),
        onNotify: vi.fn(),
        onClaimSeat,
      },
      { spectatorAvatar: { emoji: "🦊", color: "amber" } },
    );
    root.appendChild(lobby.element);

    const claimBtn = root.querySelector<HTMLButtonElement>("#btn-claim-seat")!;
    const nickInput = root.querySelector<HTMLInputElement>("#inp-spectator-claim-nick")!;
    const avatarBtn = root.querySelector<HTMLButtonElement>("#btn-spectator-claim-avatar")!;
    const capacityEl = root.querySelector<HTMLElement>("#spectator-seat-capacity")!;
    const headingEl = root.querySelector<HTMLElement>("#spectator-claim-heading")!;

    expect(claimBtn).not.toBeNull();
    expect(claimBtn.disabled).toBe(false);
    expect(nickInput.disabled).toBe(false);
    expect(avatarBtn.disabled).toBe(false);
    expect(nickInput.value).toBe("דנה");
    expect(headingEl.textContent).toContain("מושב פנוי");
    expect(capacityEl.textContent).toContain("2/24");
    expect(capacityEl.textContent).toContain("22 מושבים פנויים");

    // Too-short nickname shows inline error without calling onClaimSeat
    nickInput.value = "א";
    claimBtn.click();
    expect(onClaimSeat).not.toHaveBeenCalled();
    expect(root.querySelector<HTMLElement>("#spectator-claim-nick-error")?.hidden).toBe(false);

    // Valid nickname triggers onClaimSeat and enters pending state
    nickInput.value = "דנה";
    const avatarLabelBeforeClaim = avatarBtn.getAttribute("aria-label");
    claimBtn.click();
    expect(onClaimSeat).toHaveBeenCalledTimes(1);
    expect(onClaimSeat).toHaveBeenCalledWith("דנה", { emoji: "🦊", color: "amber" });
    expect(claimBtn.disabled).toBe(true);
    expect(nickInput.disabled).toBe(true);
    expect(avatarBtn.disabled).toBe(true);

    // While pending, avatar clicks and Enter key presses are ignored
    avatarBtn.click();
    expect(avatarBtn.getAttribute("aria-label")).toBe(avatarLabelBeforeClaim);
    nickInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expect(onClaimSeat).toHaveBeenCalledTimes(1);

    // Resetting pending re-enables button, nickname input, and avatar button
    lobby.resetClaimPending?.();
    expect(claimBtn.disabled).toBe(false);
    expect(nickInput.disabled).toBe(false);
    expect(avatarBtn.disabled).toBe(false);

    // Locked room disables claim button with explanation
    room.isLocked = true;
    lobby.patch(room, "ready");
    expect(claimBtn.disabled).toBe(true);
    expect(headingEl.textContent).toContain("החדר נעול");
    expect(claimBtn.textContent).toContain("החדר נעול");

    // Unlocked but full (24 players) disables claim button with explanation
    room.isLocked = false;
    for (let i = 3; i <= 24; i += 1) {
      room.players[`p${i}`] = makePlayer({ id: `p${i}`, nickname: `שחקן ${i}` });
    }
    lobby.patch(room, "ready");
    expect(claimBtn.disabled).toBe(true);
    expect(headingEl.textContent).toContain("כל המושבים תפוסים");
    expect(capacityEl.textContent).toContain("24/24");

    lobby.dispose();
  });

  it("aligns spectator lobby DOM order with visual order without CSS order classes while keeping non-spectator order intact", () => {
    const baseCallbacks = {
      onUpdateSettings: vi.fn(),
      onToggleHostPlays: vi.fn(),
      onHostNicknameChange: vi.fn(),
      onAddBot: vi.fn(),
      onKickPlayer: vi.fn(),
      onStartGame: vi.fn(),
      onNotify: vi.fn(),
      onClaimSeat: vi.fn(() => true),
    };

    const room = createRoomState("ORD1");
    room.players = {
      p1: makePlayer({ id: "p1", nickname: "עומר", isHost: true }),
      p2: makePlayer({ id: "p2", nickname: "נועה" }),
    };
    room.spectators = {
      spec_dana: {
        id: "spec_dana",
        nickname: "דנה",
        connected: true,
        joinedAt: Date.now(),
      },
    };

    const spectatorLobby = createLobbyScreen(
      room,
      "spectator",
      "spec_dana",
      "ready",
      "https://example.com",
      "",
      baseCallbacks,
    );
    root.appendChild(spectatorLobby.element);

    const claimCard = root.querySelector<HTMLElement>("#spectator-seat-claim-card")!;
    const specCopyBtn = root.querySelector<HTMLButtonElement>("#btn-copy-invite")!;
    const specInviteCol = specCopyBtn.closest<HTMLElement>(".lg\\:col-span-5")!;
    const specRightCol = claimCard.closest<HTMLElement>(".lg\\:col-span-7")!;

    expect(claimCard).not.toBeNull();
    expect(specCopyBtn).not.toBeNull();
    expect(
      Boolean(claimCard.compareDocumentPosition(specCopyBtn) & Node.DOCUMENT_POSITION_FOLLOWING),
    ).toBe(true);
    for (const col of [specInviteCol, specRightCol]) {
      expect(col.classList.contains("order-1")).toBe(false);
      expect(col.classList.contains("order-2")).toBe(false);
      expect(col.classList.contains("lg:order-none")).toBe(false);
    }

    spectatorLobby.dispose();
    root.innerHTML = "";

    for (const role of ["host", "player"] as const) {
      const nonSpectatorLobby = createLobbyScreen(
        room,
        role,
        role === "host" ? "p1" : "p2",
        "ready",
        "https://example.com",
        "",
        baseCallbacks,
      );
      root.appendChild(nonSpectatorLobby.element);

      const copyBtn = root.querySelector<HTMLButtonElement>("#btn-copy-invite")!;
      const inviteCol = copyBtn.closest<HTMLElement>(".lg\\:col-span-5")!;
      const rightCol = root.querySelector<HTMLElement>(".lg\\:col-span-7")!;
      const rightSections = Array.from(rightCol.querySelectorAll<HTMLElement>("section"));
      const playersCard = rightSections[0]!;
      const settingsCard = rightSections[1]!;

      expect(rightSections.length).toBeGreaterThanOrEqual(2);
      expect(
        Boolean(copyBtn.compareDocumentPosition(playersCard) & Node.DOCUMENT_POSITION_FOLLOWING),
      ).toBe(true);
      expect(
        Boolean(copyBtn.compareDocumentPosition(settingsCard) & Node.DOCUMENT_POSITION_FOLLOWING),
      ).toBe(true);
      for (const col of [inviteCol, rightCol]) {
        expect(col.classList.contains("order-1")).toBe(false);
        expect(col.classList.contains("order-2")).toBe(false);
        expect(col.classList.contains("lg:order-none")).toBe(false);
      }

      nonSpectatorLobby.dispose();
      root.innerHTML = "";
    }
  });

  it("host promotes spectator in unlocked open lobby and rejects locked, full, non-lobby, and kick-blocked claims", () => {
    type HostCbs = Parameters<typeof createHostTransport>[0];
    let capturedHostCallbacks: HostCbs | null = null;
    vi.mocked(createHostTransport).mockImplementationOnce((callbacks) => {
      capturedHostCallbacks = callbacks;
      return {
        roomCode: "PROM1",
        status: "ready" as const,
        relayHostToken: "mock_relay_token",
        relayPlayerSenders: {},
        playerReconnectTokens: {},
        start: vi.fn(() => {
          callbacks.onPeerStatusChange("ready", "PROM1");
        }),
        broadcast: vi.fn(),
        kickPeer: vi.fn(),
        reconnect: vi.fn(),
        dispose: vi.fn(),
      };
    });

    const dispose = mountNamesisApp(root);
    try {
      root.querySelector<HTMLButtonElement>("#btn-create-room")!.click();
      expect(capturedHostCallbacks).not.toBeNull();

      // Existing player "דנה" + spectator "דנה"
      expect(capturedHostCallbacks!.onClientJoin("p_dana", "דנה", false)).toMatchObject({
        accepted: true,
        role: "player",
      });
      expect(
        capturedHostCallbacks!.onClientJoin("spec_1", "דנה", false, undefined, true),
      ).toMatchObject({
        accepted: true,
        role: "spectator",
      });

      // Lock room -> claim rejected
      root.querySelector<HTMLButtonElement>("#btn-lobby-room-lock")!.click();
      const lockedRes = capturedHostCallbacks!.onClientClaimSeat?.("spec_1", "דנה", {
        emoji: "🦊",
        color: "amber",
      });
      expect(lockedRes).toMatchObject({ accepted: false });
      expect(lockedRes?.reason).toContain("נעול");

      // Unlock room -> claim succeeds with disambiguated nickname
      root.querySelector<HTMLButtonElement>("#btn-lobby-room-lock")!.click();
      const okRes = capturedHostCallbacks!.onClientClaimSeat?.("spec_1", "דנה", {
        emoji: "🦊",
        color: "amber",
      });
      expect(okRes).toMatchObject({
        accepted: true,
        role: "player",
        assignedNickname: "דנה 2",
      });
      expect(okRes?.room?.players["spec_1"]).toBeDefined();
      expect(okRes?.room?.spectators?.["spec_1"]).toBeUndefined();

      // Kick-blocked nickname cannot be claimed by a spectator
      expect(capturedHostCallbacks!.onClientJoin("p_bad", "מפריע", false)).toMatchObject({
        accepted: true,
        role: "player",
      });
      const kickBtn = Array.from(
        root.querySelectorAll<HTMLButtonElement>('[data-kick-btn="true"]'),
      ).find((btn) => (btn.getAttribute("aria-label") ?? "").includes("מפריע"));
      kickBtn!.click();
      root.querySelector<HTMLButtonElement>('[data-confirm-kick-player-id="p_bad"]')!.click();

      expect(
        capturedHostCallbacks!.onClientJoin(
          "spec_blocked_nick",
          "צופה תמים",
          false,
          undefined,
          true,
        ),
      ).toMatchObject({ accepted: true, role: "spectator" });
      const blockedClaim = capturedHostCallbacks!.onClientClaimSeat?.("spec_blocked_nick", "מפריע");
      expect(blockedClaim).toMatchObject({ accepted: false });
      expect(blockedClaim?.reason).toContain("הוסרת");

      // Fill room to 24 players and add another spectator -> claim rejected as full
      for (let i = 3; i <= 24; i += 1) {
        expect(capturedHostCallbacks!.onClientJoin(`p_fill_${i}`, `שחקן${i}`, false)).toMatchObject(
          { accepted: true },
        );
      }
      expect(
        capturedHostCallbacks!.onClientJoin("spec_full", "צופה מלא", false, undefined, true),
      ).toMatchObject({ accepted: true, role: "spectator" });
      const fullRes = capturedHostCallbacks!.onClientClaimSeat?.("spec_full", "צופה מלא");
      expect(fullRes).toMatchObject({ accepted: false });
      expect(fullRes?.reason).toContain("מלא");

      // Non-lobby phase rejects claim
      root.querySelector<HTMLButtonElement>("#btn-start-game")!.click();
      const nonLobbyRes = capturedHostCallbacks!.onClientClaimSeat?.("spec_full", "צופה מלא");
      expect(nonLobbyRes).toMatchObject({ accepted: false });
      expect(nonLobbyRes?.reason).toContain("לובי");
    } finally {
      dispose();
    }
  });

  it("switches spectator client to player role on seat claim, preserves reconnectToken, and shows rematch toast on podium->lobby", async () => {
    type ClientCbs = Parameters<typeof createClientTransport>[0];
    let capturedClientCallbacks: ClientCbs | null = null;
    const claimSeatSpy = vi.fn(() => true);

    vi.mocked(createClientTransport).mockImplementationOnce((callbacks) => {
      capturedClientCallbacks = callbacks;
      return {
        status: "ready" as const,
        isLocalTab: true,
        reconnectState: { state: "idle", attempt: 0, maxAttempts: 3, reason: null },
        connect: vi.fn(),
        reconnect: vi.fn(() => true),
        claimSeat: claimSeatSpy,
        updateAvatar: vi.fn(() => true),
        updateNickname: vi.fn(() => true),
        submitGuess: vi.fn(async () => true),
        leave: vi.fn(),
        dispose: vi.fn(),
      };
    });

    const dispose = mountNamesisApp(root);
    try {
      // Join as spectator
      const codeInput = root.querySelector<HTMLInputElement>("#inp-room")!;
      const nickInput = root.querySelector<HTMLInputElement>("#inp-nick")!;
      codeInput.value = "REM99";
      codeInput.dispatchEvent(new Event("input", { bubbles: true }));
      nickInput.value = "דנה";
      nickInput.dispatchEvent(new Event("input", { bubbles: true }));
      root.querySelector<HTMLButtonElement>("#btn-join-spectator")!.click();

      expect(capturedClientCallbacks).not.toBeNull();
      const podiumRoom = createRoomState("REM99");
      podiumRoom.phase = "podium";
      podiumRoom.version = 1;
      podiumRoom.players = {
        p_host: makePlayer({ id: "p_host", nickname: "עומר", isHost: true }),
      };
      podiumRoom.spectators = {
        spec_client: {
          id: "spec_client",
          nickname: "דנה",
          connected: true,
          joinedAt: Date.now(),
        },
      };

      const token = "a".repeat(40);
      capturedClientCallbacks!.onStatusChange("ready");
      capturedClientCallbacks!.onJoinAck({
        type: "JOIN_ACK",
        playerId: "spec_client",
        accepted: true,
        role: "spectator",
        assignedNickname: "דנה",
        reconnectToken: token,
        room: podiumRoom,
      });

      // Host triggers restartSameRoom -> podium -> lobby with open seats
      const rematchLobby = createRoomState("REM99");
      rematchLobby.phase = "lobby";
      rematchLobby.version = 2;
      rematchLobby.updatedAt = podiumRoom.updatedAt + 100;
      rematchLobby.players = { ...podiumRoom.players };
      rematchLobby.spectators = { ...podiumRoom.spectators };
      capturedClientCallbacks!.onRoomSync(rematchLobby, Date.now());

      // Spectator sees rematch toast and interactive claim-seat card
      expect(root.querySelector("#toast-banner")?.textContent).toContain("משחק חדש נפתח");
      const claimBtn = root.querySelector<HTMLButtonElement>("#btn-claim-seat")!;
      expect(claimBtn).not.toBeNull();
      expect(claimBtn.disabled).toBe(false);

      // Click claim seat -> calls transport.claimSeat
      claimBtn.click();
      expect(claimSeatSpy).toHaveBeenCalledTimes(1);

      // Host replies with JOIN_ACK role: "player" and promoted room state
      const promotedRoom = createRoomState("REM99");
      promotedRoom.phase = "lobby";
      promotedRoom.version = 3;
      promotedRoom.updatedAt = rematchLobby.updatedAt + 100;
      promotedRoom.players = {
        ...rematchLobby.players,
        spec_client: makePlayer({
          id: "spec_client",
          nickname: "דנה",
          avatarEmoji: "🦊",
          avatarColor: "amber",
        }),
      };
      promotedRoom.spectators = {};

      capturedClientCallbacks!.onJoinAck({
        type: "JOIN_ACK",
        playerId: "spec_client",
        accepted: true,
        role: "player",
        assignedNickname: "דנה",
        reconnectToken: token,
        room: promotedRoom,
      });

      // Session updated to player role with preserved reconnectToken
      const savedSession = loadPlayerSession();
      expect(savedSession).toMatchObject({
        playerId: "spec_client",
        roomCode: "REM99",
        nickname: "דנה",
        role: "player",
        reconnectToken: token,
      });

      // Lobby re-rendered as player: claim card gone, player avatar/nickname controls present
      expect(root.querySelector("#btn-claim-seat")).toBeNull();
      expect(root.querySelector("#btn-edit-guest-nickname")).not.toBeNull();
      expect(root.querySelector("#btn-lobby-avatar-badge")).not.toBeNull();
    } finally {
      dispose();
    }
  });

  it("recovers spectator from unanswered seat claim timeout, locks inputs while pending, and allows retry", () => {
    vi.useFakeTimers();
    type ClientCbs = Parameters<typeof createClientTransport>[0];
    let capturedClientCallbacks: ClientCbs | null = null;
    const claimSeatSpy = vi.fn(() => true);

    vi.mocked(createClientTransport).mockImplementationOnce((callbacks) => {
      capturedClientCallbacks = callbacks;
      return {
        status: "ready" as const,
        isLocalTab: true,
        reconnectState: { state: "idle", attempt: 0, maxAttempts: 3, reason: null },
        connect: vi.fn(),
        reconnect: vi.fn(() => true),
        claimSeat: claimSeatSpy,
        updateAvatar: vi.fn(() => true),
        updateNickname: vi.fn(() => true),
        submitGuess: vi.fn(async () => true),
        leave: vi.fn(),
        dispose: vi.fn(),
      };
    });

    const dispose = mountNamesisApp(root);
    try {
      const codeInput = root.querySelector<HTMLInputElement>("#inp-room")!;
      const nickInput = root.querySelector<HTMLInputElement>("#inp-nick")!;
      codeInput.value = "TMO01";
      codeInput.dispatchEvent(new Event("input", { bubbles: true }));
      nickInput.value = "דנה";
      nickInput.dispatchEvent(new Event("input", { bubbles: true }));
      root.querySelector<HTMLButtonElement>("#btn-join-spectator")!.click();

      const lobbyRoom = createRoomState("TMO01");
      lobbyRoom.phase = "lobby";
      lobbyRoom.version = 1;
      lobbyRoom.players = {
        p_host: makePlayer({ id: "p_host", nickname: "עומר", isHost: true }),
      };
      lobbyRoom.spectators = {
        spec_tmo: {
          id: "spec_tmo",
          nickname: "דנה",
          connected: true,
          joinedAt: Date.now(),
        },
      };

      capturedClientCallbacks!.onStatusChange("ready");
      capturedClientCallbacks!.onJoinAck({
        type: "JOIN_ACK",
        playerId: "spec_tmo",
        accepted: true,
        role: "spectator",
        assignedNickname: "דנה",
        reconnectToken: "b".repeat(40),
        room: lobbyRoom,
      });

      const claimBtn = root.querySelector<HTMLButtonElement>("#btn-claim-seat")!;
      const claimNickInput = root.querySelector<HTMLInputElement>("#inp-spectator-claim-nick")!;
      const claimAvatarBtn = root.querySelector<HTMLButtonElement>("#btn-spectator-claim-avatar")!;
      expect(claimBtn.disabled).toBe(false);
      expect(claimNickInput.disabled).toBe(false);
      expect(claimAvatarBtn.disabled).toBe(false);

      // Submit seat claim -> locks all claim controls
      claimBtn.click();
      expect(claimSeatSpy).toHaveBeenCalledTimes(1);
      expect(claimBtn.disabled).toBe(true);
      expect(claimNickInput.disabled).toBe(true);
      expect(claimAvatarBtn.disabled).toBe(true);

      // Duplicate Enter while pending is ignored
      claimNickInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      expect(claimSeatSpy).toHaveBeenCalledTimes(1);

      // Just before timeout -> still pending
      vi.advanceTimersByTime(SEAT_CLAIM_TIMEOUT_MS - 1);
      expect(claimBtn.disabled).toBe(true);
      expect(claimNickInput.disabled).toBe(true);
      expect(claimAvatarBtn.disabled).toBe(true);

      // Timeout expires -> resets pending state, unlocks inputs, shows retry toast
      vi.advanceTimersByTime(1);
      expect(claimBtn.disabled).toBe(false);
      expect(claimNickInput.disabled).toBe(false);
      expect(claimAvatarBtn.disabled).toBe(false);
      expect(root.querySelector("#toast-banner")?.textContent).toContain(t("app.seatClaimRetry"));

      // Spectator can edit nickname and retry claiming seat
      claimNickInput.value = "דנה2";
      claimNickInput.dispatchEvent(new Event("input", { bubbles: true }));
      claimBtn.click();
      expect(claimSeatSpy).toHaveBeenCalledTimes(2);
      expect(claimSeatSpy).toHaveBeenLastCalledWith("דנה2", expect.any(Object));
      expect(claimBtn.disabled).toBe(true);
      expect(claimNickInput.disabled).toBe(true);
      expect(claimAvatarBtn.disabled).toBe(true);
    } finally {
      dispose();
      vi.useRealTimers();
    }
  });

  it("cancels seat claim timeout on promotion, room error, disconnect, non-ready status, and view teardown", () => {
    const setupSpectatorInLobby = (roomCode: string) => {
      type ClientCbs = Parameters<typeof createClientTransport>[0];
      let capturedClientCallbacks: ClientCbs | null = null;
      const claimSeatSpy = vi.fn(() => true);

      vi.mocked(createClientTransport).mockImplementationOnce((callbacks) => {
        capturedClientCallbacks = callbacks;
        return {
          status: "ready" as const,
          isLocalTab: true,
          reconnectState: { state: "idle", attempt: 0, maxAttempts: 3, reason: null },
          connect: vi.fn(),
          reconnect: vi.fn(() => true),
          claimSeat: claimSeatSpy,
          updateAvatar: vi.fn(() => true),
          updateNickname: vi.fn(() => true),
          submitGuess: vi.fn(async () => true),
          leave: vi.fn(),
          dispose: vi.fn(),
        };
      });

      const dispose = mountNamesisApp(root);
      const codeInput = root.querySelector<HTMLInputElement>("#inp-room")!;
      const nickInput = root.querySelector<HTMLInputElement>("#inp-nick")!;
      codeInput.value = roomCode;
      codeInput.dispatchEvent(new Event("input", { bubbles: true }));
      nickInput.value = "דנה";
      nickInput.dispatchEvent(new Event("input", { bubbles: true }));
      root.querySelector<HTMLButtonElement>("#btn-join-spectator")!.click();

      const lobbyRoom = createRoomState(roomCode);
      lobbyRoom.phase = "lobby";
      lobbyRoom.version = 1;
      lobbyRoom.players = {
        p_host: makePlayer({ id: "p_host", nickname: "עומר", isHost: true }),
      };
      lobbyRoom.spectators = {
        spec_cancel: {
          id: "spec_cancel",
          nickname: "דנה",
          connected: true,
          joinedAt: Date.now(),
        },
      };

      capturedClientCallbacks!.onStatusChange("ready");
      capturedClientCallbacks!.onJoinAck({
        type: "JOIN_ACK",
        playerId: "spec_cancel",
        accepted: true,
        role: "spectator",
        assignedNickname: "דנה",
        reconnectToken: "c".repeat(40),
        room: lobbyRoom,
      });

      root.querySelector<HTMLButtonElement>("#btn-claim-seat")!.click();
      expect(claimSeatSpy).toHaveBeenCalledTimes(1);

      return {
        callbacks: capturedClientCallbacks!,
        lobbyRoom,
        dispose,
      };
    };

    vi.useFakeTimers();
    try {
      // 1. Promotion via ROOM_SYNC cancels timeout
      {
        const { callbacks, lobbyRoom, dispose } = setupSpectatorInLobby("CAN01");
        try {
          const promotedRoom = createRoomState("CAN01");
          promotedRoom.phase = "lobby";
          promotedRoom.version = 2;
          promotedRoom.updatedAt = lobbyRoom.updatedAt + 100;
          promotedRoom.players = {
            ...lobbyRoom.players,
            spec_cancel: makePlayer({ id: "spec_cancel", nickname: "דנה" }),
          };
          promotedRoom.spectators = {};
          callbacks.onRoomSync(promotedRoom, Date.now());
          expect(root.querySelector("#btn-claim-seat")).toBeNull();
          expect(root.querySelector("#btn-edit-guest-nickname")).not.toBeNull();

          vi.advanceTimersByTime(SEAT_CLAIM_TIMEOUT_MS + 100);
          expect(root.querySelector("#toast-banner")?.textContent ?? "").not.toContain(
            t("app.seatClaimRetry"),
          );
        } finally {
          dispose();
        }
      }

      // 2. Room error cancels timeout and unlocks inputs immediately
      {
        const { callbacks, dispose } = setupSpectatorInLobby("CAN02");
        try {
          callbacks.onError("ROOM_LOCKED", "החדר נעול");
          expect(root.querySelector<HTMLButtonElement>("#btn-claim-seat")?.disabled).toBe(false);
          expect(root.querySelector<HTMLInputElement>("#inp-spectator-claim-nick")?.disabled).toBe(
            false,
          );
          expect(
            root.querySelector<HTMLButtonElement>("#btn-spectator-claim-avatar")?.disabled,
          ).toBe(false);

          vi.advanceTimersByTime(SEAT_CLAIM_TIMEOUT_MS + 100);
          expect(root.querySelector("#toast-banner")?.textContent ?? "").not.toContain(
            t("app.seatClaimRetry"),
          );
        } finally {
          dispose();
        }
      }

      // 3. Host disconnect cancels timeout and resets pending state
      {
        const { callbacks, dispose } = setupSpectatorInLobby("CAN03");
        try {
          callbacks.onHostDisconnected();
          expect(root.querySelector<HTMLInputElement>("#inp-spectator-claim-nick")?.disabled).toBe(
            false,
          );
          expect(
            root.querySelector<HTMLButtonElement>("#btn-spectator-claim-avatar")?.disabled,
          ).toBe(false);

          vi.advanceTimersByTime(SEAT_CLAIM_TIMEOUT_MS + 100);
          expect(root.querySelector("#toast-banner")?.textContent ?? "").not.toContain(
            t("app.seatClaimRetry"),
          );
        } finally {
          dispose();
        }
      }

      // 4. Non-ready peer status cancels timeout
      {
        const { callbacks, dispose } = setupSpectatorInLobby("CAN04");
        try {
          callbacks.onStatusChange("reconnecting");
          expect(root.querySelector<HTMLInputElement>("#inp-spectator-claim-nick")?.disabled).toBe(
            false,
          );
          expect(
            root.querySelector<HTMLButtonElement>("#btn-spectator-claim-avatar")?.disabled,
          ).toBe(false);

          vi.advanceTimersByTime(SEAT_CLAIM_TIMEOUT_MS + 100);
          expect(root.querySelector("#toast-banner")?.textContent ?? "").not.toContain(
            t("app.seatClaimRetry"),
          );
        } finally {
          dispose();
        }
      }

      // 5. View teardown / dispose cancels timeout cleanly
      {
        const { dispose } = setupSpectatorInLobby("CAN05");
        dispose();
        expect(() => vi.advanceTimersByTime(SEAT_CLAIM_TIMEOUT_MS + 100)).not.toThrow();
        expect(root.querySelector("#toast-banner")).toBeNull();
      }
    } finally {
      vi.useRealTimers();
    }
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
      expect(dispose.hasActiveUnpersistedSession()).toBe(true);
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

describe("Home screen #inp-room paste handling", () => {
  let root: HTMLDivElement;

  beforeEach(() => {
    window.history.replaceState({}, "", "/");
    localStorage.clear();
    sessionStorage.clear();
    document.body.innerHTML = "";
    root = document.createElement("div");
    document.body.appendChild(root);
  });

  afterEach(() => {
    root.remove();
    window.history.replaceState({}, "", "/");
    localStorage.clear();
    sessionStorage.clear();
  });

  const dispatchPaste = (input: HTMLInputElement, clipboardText: string | null): Event => {
    const ev = new Event("paste", { bubbles: true, cancelable: true });
    if (clipboardText !== null) {
      Object.defineProperty(ev, "clipboardData", {
        value: {
          getData: (type: string) => (type === "text/plain" ? clipboardText : ""),
        },
      });
    }
    input.dispatchEvent(ev);
    return ev;
  };

  it("extracts invite URLs, share messages, and padded codes on #inp-room paste while preserving selection merge and syncing UI state", () => {
    const dispose = mountNamesisApp(root);
    const roomInput = root.querySelector<HTMLInputElement>("#inp-room")!;
    const nickInput = root.querySelector<HTMLInputElement>("#inp-nick")!;
    const joinBtn = root.querySelector<HTMLButtonElement>("#btn-join-room")!;
    const banner = root.querySelector<HTMLElement>("#home-error-banner")!;
    const form = joinBtn.closest("form")!;

    // 1. Mobile keyboard attributes and maxlength preserved
    expect(roomInput.getAttribute("maxlength")).toBe("6");
    expect(roomInput.getAttribute("autocorrect")).toBe("off");
    expect(roomInput.getAttribute("enterkeyhint")).toBe("go");
    expect(roomInput.getAttribute("dir")).toBe("rtl");

    // 2. Full invite URL paste replaces any existing content and switches dir to ltr
    roomInput.value = "OLD";
    const urlEvent = dispatchPaste(roomInput, "https://namesis.app/?room=K7P2M");
    expect(urlEvent.defaultPrevented).toBe(true);
    expect(roomInput.value).toBe("K7P2M");
    expect(roomInput.getAttribute("dir")).toBe("ltr");

    // 3. Share message paste extracts ?room= code and replaces existing value
    roomInput.value = "XYZ";
    const shareEvent = dispatchPaste(roomInput, "Join Namesis: https://namesis.app/?room=K7P2M");
    expect(shareEvent.defaultPrevented).toBe(true);
    expect(roomInput.value).toBe("K7P2M");
    expect(roomInput.getAttribute("dir")).toBe("ltr");

    // 4. Whitespace-padded code paste into empty input strips whitespace before clamping to 6 chars
    roomInput.value = "";
    roomInput.setSelectionRange(0, 0);
    const paddedEvent = dispatchPaste(roomInput, "   K7P2M ");
    expect(paddedEvent.defaultPrevented).toBe(true);
    expect(roomInput.value).toBe("K7P2M");
    expect(roomInput.getAttribute("dir")).toBe("ltr");

    // 5. Selection-replacement paste merges at selection range and sanitizes
    roomInput.value = "ABEF";
    roomInput.setSelectionRange(1, 3);
    const replaceEvent = dispatchPaste(roomInput, "cd");
    expect(replaceEvent.defaultPrevented).toBe(true);
    expect(roomInput.value).toBe("ACDF");

    // Insertion at caret into partially filled input merges and caps at 6 chars
    roomInput.value = "AB";
    roomInput.setSelectionRange(2, 2);
    dispatchPaste(roomInput, " 12-3456");
    expect(roomInput.value).toBe("AB1234");

    // 6. Unavailable clipboardData or empty string allows default browser paste
    const noClipboardEvent = dispatchPaste(roomInput, null);
    expect(noClipboardEvent.defaultPrevented).toBe(false);
    const emptyClipboardEvent = dispatchPaste(roomInput, "");
    expect(emptyClipboardEvent.defaultPrevented).toBe(false);

    // 7. Pasting a valid code clears active room field error on #home-error-banner
    roomInput.value = "A1";
    nickInput.value = "יעל";
    form.dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));
    expect(banner.hidden).toBe(false);
    expect(roomInput.getAttribute("aria-invalid")).toBe("true");
    expect(roomInput.getAttribute("aria-describedby")).toBe("home-error-banner");

    dispatchPaste(roomInput, "https://namesis.app/?room=K7P2M");
    expect(roomInput.value).toBe("K7P2M");
    expect(banner.hidden).toBe(true);
    expect(banner.textContent).toBe("");
    expect(roomInput.getAttribute("aria-invalid")).toBeNull();
    expect(roomInput.getAttribute("aria-describedby")).toBeNull();

    // 8. Manual typing continues to uppercase, strip invalid chars, and cap at 6 characters
    roomInput.value = "a!b2c3d4";
    roomInput.dispatchEvent(new Event("input", { bubbles: true }));
    expect(roomInput.value).toBe("AB2C3D");
    expect(roomInput.getAttribute("dir")).toBe("ltr");

    dispose();

    // 9. Pasting updates #btn-home-retry-join visibility when form recovery actions are shown
    const homeView = createHomeScreen(
      {
        initialRoomCode: "",
        initialNickname: "יעל",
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
    root.replaceChildren(homeView.element);
    homeView.updateJoinStatus(false, "החדר לא נמצא", "form");

    const homeRoomInput = homeView.element.querySelector<HTMLInputElement>("#inp-room")!;
    const retryJoinBtn = homeView.element.querySelector<HTMLButtonElement>("#btn-home-retry-join")!;
    expect(retryJoinBtn.hidden).toBe(true);

    dispatchPaste(homeRoomInput, "https://namesis.app/?room=K7P2M");
    expect(homeRoomInput.value).toBe("K7P2M");
    expect(homeRoomInput.getAttribute("dir")).toBe("ltr");
    expect(retryJoinBtn.hidden).toBe(false);

    // Pasting non-alphanumeric only into empty input restores locale dir and hides #btn-home-retry-join
    homeRoomInput.value = "";
    homeRoomInput.setSelectionRange(0, 0);
    dispatchPaste(homeRoomInput, "   ---   ");
    expect(homeRoomInput.value).toBe("");
    expect(homeRoomInput.getAttribute("dir")).toBe("rtl");
    expect(retryJoinBtn.hidden).toBe(true);
    homeView.dispose?.();
  });

  it("extracts room codes from invite links with trailing text, Hebrew share messages, and trailing punctuation", () => {
    const dispose = mountNamesisApp(root);
    try {
      const roomInput = root.querySelector<HTMLInputElement>("#inp-room")!;
      const banner = root.querySelector<HTMLElement>("#home-error-banner")!;

      const validCases = [
        "Join Namesis: https://namesis.app/?room=K7P2M come play!",
        "בואו לשחק Namesis: https://namesis.app/?room=k7p2m מחכים לכם!",
        "https://namesis.app/?room=K7P2M!",
        "https://namesis.app/?room=K7P2M.",
        "https://namesis.app/?room=K7P2M, see you there",
        "(https://namesis.app/?room=K7P2M)",
        "[https://namesis.app/?room=K7P2M]",
        '"https://namesis.app/?room=K7P2M";',
      ];

      for (const sample of validCases) {
        roomInput.value = "OLD";
        const ev = dispatchPaste(roomInput, sample);
        expect(ev.defaultPrevented).toBe(true);
        expect(roomInput.value).toBe("K7P2M");
        expect(roomInput.getAttribute("dir")).toBe("ltr");
        expect(banner.hidden).toBe(true);
        expect(roomInput.getAttribute("aria-invalid")).toBeNull();
      }
    } finally {
      dispose();
    }
  });

  it("rejects plain URLs, daily challenge links, and multi-word messages with localized error feedback and clears on edit or valid paste", async () => {
    try {
      for (const locale of ["he", "en"] as const) {
        await setLocale(locale, { persist: false });
        const dispose = mountNamesisApp(root);
        try {
          const roomInput = root.querySelector<HTMLInputElement>("#inp-room")!;
          const banner = root.querySelector<HTMLElement>("#home-error-banner")!;
          const expectedMsg = t("home.pasteNoRoomCode");

          const invalidCases = [
            "https://namesis.app/",
            "https://namesis.app/?daily=2026-04-01&c=IL&target=120",
            "http://localhost:5173/",
            "www.namesis.app",
            "javascript:alert(1)?room=K7P2M",
            "ftp://namesis.app/?room=K7P2M",
            "Join Namesis now!",
            "בואו לשחק Namesis!",
          ];

          for (const sample of invalidCases) {
            roomInput.value = "";
            const ev = dispatchPaste(roomInput, sample);
            expect(ev.defaultPrevented).toBe(true);
            expect(roomInput.value).toBe("");
            expect(banner.hidden).toBe(false);
            expect(banner.textContent).toContain(expectedMsg);
            expect(roomInput.getAttribute("aria-invalid")).toBe("true");
            expect(roomInput.getAttribute("aria-describedby")).toBe("home-error-banner");
          }

          // Existing value is preserved unchanged when pasting a non-room URL
          roomInput.value = "AB12";
          dispatchPaste(roomInput, "https://namesis.app/");
          expect(roomInput.value).toBe("AB12");
          expect(banner.hidden).toBe(false);
          expect(roomInput.getAttribute("aria-invalid")).toBe("true");

          // Editing #inp-room clears the paste error banner and aria-invalid
          roomInput.value = "AB12C";
          roomInput.dispatchEvent(new Event("input", { bubbles: true }));
          expect(banner.hidden).toBe(true);
          expect(banner.textContent).toBe("");
          expect(roomInput.getAttribute("aria-invalid")).toBeNull();
          expect(roomInput.getAttribute("aria-describedby")).toBeNull();

          // Pasting a valid invite link after an error clears the banner and fills the code
          dispatchPaste(roomInput, "https://namesis.app/");
          expect(banner.hidden).toBe(false);
          expect(roomInput.getAttribute("aria-invalid")).toBe("true");

          dispatchPaste(roomInput, "בואו לשחק! https://namesis.app/?room=K7P2M! מחכים");
          expect(roomInput.value).toBe("K7P2M");
          expect(roomInput.getAttribute("dir")).toBe("ltr");
          expect(banner.hidden).toBe(true);
          expect(banner.textContent).toBe("");
          expect(roomInput.getAttribute("aria-invalid")).toBeNull();
          expect(roomInput.getAttribute("aria-describedby")).toBeNull();
        } finally {
          dispose();
        }
      }
    } finally {
      resetI18nForTests();
    }
  });
});

describe("PWA manifest metadata, iOS capability tag, and ?mode= startup shortcut routing", () => {
  let root: HTMLDivElement;

  beforeEach(() => {
    window.history.replaceState({}, "", "/");
    localStorage.clear();
    sessionStorage.clear();
    document.body.innerHTML = "";
    root = document.createElement("div");
    document.body.appendChild(root);
  });

  afterEach(() => {
    root.remove();
    window.history.replaceState({}, "", "/");
    localStorage.clear();
    sessionStorage.clear();
  });

  it("publishes valid manifest.webmanifest with id, Hebrew shortcuts, and narrow/wide screenshots, plus apple-mobile-web-app-capable in index.html", () => {
    const repoRoot = resolve(import.meta.dirname, "../..");
    const manifestPath = resolve(repoRoot, "public/manifest.webmanifest");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
      id?: string;
      start_url?: string;
      shortcuts?: Array<{
        name?: string;
        short_name?: string;
        url?: string;
        icons?: Array<{ src?: string; sizes?: string; type?: string }>;
      }>;
      screenshots?: Array<{
        src?: string;
        sizes?: string;
        type?: string;
        form_factor?: string;
      }>;
    };

    expect(manifest.id).toBe("/");
    expect(manifest.start_url).toBe("/");

    expect(Array.isArray(manifest.shortcuts)).toBe(true);
    const dailyShortcut = manifest.shortcuts?.find((s) => s.url === "/?mode=daily");
    const soloShortcut = manifest.shortcuts?.find((s) => s.url === "/?mode=solo");
    expect(dailyShortcut).toBeDefined();
    expect(soloShortcut).toBeDefined();
    expect(dailyShortcut?.name).toMatch(/[\u0590-\u05FF]/);
    expect(soloShortcut?.name).toMatch(/[\u0590-\u05FF]/);
    expect(dailyShortcut?.icons?.[0]?.src).toBe("/icon-192.png");
    expect(soloShortcut?.icons?.[0]?.src).toBe("/icon-192.png");

    expect(Array.isArray(manifest.screenshots)).toBe(true);
    const narrowShot = manifest.screenshots?.find((s) => s.form_factor === "narrow");
    const wideShot = manifest.screenshots?.find((s) => s.form_factor === "wide");
    expect(narrowShot).toBeDefined();
    expect(wideShot).toBeDefined();
    for (const shot of [narrowShot!, wideShot!]) {
      expect(shot.src).toMatch(/^\/screenshots\/.+\.png$/);
      expect(shot.type).toBe("image/png");
      expect(shot.sizes).toMatch(/^\d+x\d+$/);
      const localPath = resolve(repoRoot, "public", shot.src!.replace(/^\/+/, ""));
      expect(existsSync(localPath), `Expected screenshot file to exist at ${localPath}`).toBe(true);
    }

    const indexHtml = readFileSync(resolve(repoRoot, "index.html"), "utf8");
    expect(indexHtml).toMatch(
      /<meta\s+name=["']apple-mobile-web-app-capable["']\s+content=["']yes["']\s*\/?>/i,
    );
  });

  it("launches Daily Challenge directly on ?mode=daily and strips ?mode= from the URL", () => {
    window.history.replaceState({}, "", "/?mode=daily");
    const dispose = mountNamesisApp(root);
    try {
      expect(window.location.search).toBe("");
      expect(root.querySelector("#btn-solo-quick-play")).toBeNull();
      expect(dispose.hasActiveUnpersistedSession()).toBe(true);
    } finally {
      dispose();
    }
  });

  it("opens the Daily Challenge summary modal instead of a duplicate run when ?mode=daily is opened after completing today", () => {
    const todayKey = getDailyDateKey(undefined, "IL");
    recordDailyChallengeResult(
      {
        dateKey: todayKey,
        puzzleNumber: getDailyPuzzleNumber(todayKey),
        score: 3200,
        rank: 1,
        rounds: ["rare", "very_rare", "legendary", "familiar", "rare"],
      },
      undefined,
      "IL",
    );

    window.history.replaceState({}, "", "/?mode=daily");
    const dispose = mountNamesisApp(root);
    try {
      expect(window.location.search).toBe("");
      expect(dispose.hasActiveUnpersistedSession()).toBe(false);
      expect(document.querySelector("dialog[open]")).not.toBeNull();
    } finally {
      dispose();
    }
  });

  it("launches Solo mode directly on ?mode=solo and strips ?mode= from the URL", () => {
    window.history.replaceState({}, "", "/?mode=solo");
    const dispose = mountNamesisApp(root);
    try {
      expect(window.location.search).toBe("");
      expect(root.querySelector("#btn-solo-quick-play")).toBeNull();
      expect(dispose.hasActiveUnpersistedSession()).toBe(true);
    } finally {
      dispose();
    }
  });

  it("prioritizes ?room=CODE over ?mode= so invite links stay on the Home join flow", () => {
    window.history.replaceState({}, "", "/?room=K7P2M&mode=solo");
    const dispose = mountNamesisApp(root);
    try {
      expect(dispose.hasActiveUnpersistedSession()).toBe(false);
      const roomInput = root.querySelector<HTMLInputElement>("#inp-room");
      expect(roomInput).not.toBeNull();
      expect(roomInput?.value).toBe("K7P2M");
      expect(window.location.search).toContain("room=K7P2M");
    } finally {
      dispose();
    }
  });

  it("falls back silently to the Home screen on unknown ?mode= values", () => {
    window.history.replaceState({}, "", "/?mode=unknown");
    const dispose = mountNamesisApp(root);
    try {
      expect(dispose.hasActiveUnpersistedSession()).toBe(false);
      expect(root.querySelector("#btn-solo-quick-play")).not.toBeNull();
    } finally {
      dispose();
    }
  });

  it("formats locale-aware rank ordinals for English (including teens) and Hebrew", () => {
    expect(formatRankOrdinal(1, "en")).toBe("1st");
    expect(formatRankOrdinal(2, "en")).toBe("2nd");
    expect(formatRankOrdinal(3, "en")).toBe("3rd");
    expect(formatRankOrdinal(4, "en")).toBe("4th");
    expect(formatRankOrdinal(11, "en")).toBe("11th");
    expect(formatRankOrdinal(12, "en")).toBe("12th");
    expect(formatRankOrdinal(13, "en")).toBe("13th");
    expect(formatRankOrdinal(21, "en")).toBe("21st");
    expect(formatRankOrdinal(22, "en")).toBe("22nd");
    expect(formatRankOrdinal(23, "en")).toBe("23rd");

    expect(formatRankOrdinal(1, "he")).toBe("1");
    expect(formatRankOrdinal(2, "he")).toBe("2");
    expect(formatRankOrdinal(3, "he")).toBe("3");
    expect(formatRankOrdinal(4, "he")).toBe("4");
    expect(formatRankOrdinal(11, "he")).toBe("11");
    expect(formatRankOrdinal(21, "he")).toBe("21");
  });

  it("prevents rarity pill and population wrapping on Results and renders uniform English ordinals across Results and Podium while keeping Hebrew unchanged", async () => {
    const baseRoom = createRoomState("RNK42", { country: "US", roundsCount: 3 });
    baseRoom.phase = "results";
    baseRoom.round = 1;
    baseRoom.constraint = "none";
    baseRoom.players = {
      p1: {
        id: "p1",
        nickname: "Alice",
        score: 100,
        connected: true,
        isHost: true,
        isBot: false,
        streak: 1,
        joinedMidRound: false,
        validRounds: 1,
        firstPlaceCount: 1,
        bestRarityCount: 14,
      },
      p2: {
        id: "p2",
        nickname: "Bob",
        score: 70,
        connected: true,
        isHost: false,
        isBot: true,
        streak: 1,
        joinedMidRound: false,
        validRounds: 1,
        firstPlaceCount: 0,
        bestRarityCount: 2191,
      },
      p3: {
        id: "p3",
        nickname: "Carol",
        score: 50,
        connected: true,
        isHost: false,
        isBot: true,
        streak: 1,
        joinedMidRound: false,
        validRounds: 1,
        firstPlaceCount: 0,
        bestRarityCount: 54330,
      },
      p4: {
        id: "p4",
        nickname: "Dave",
        score: 25,
        connected: true,
        isHost: false,
        isBot: true,
        streak: 1,
        joinedMidRound: false,
        validRounds: 1,
        firstPlaceCount: 0,
        bestRarityCount: 4448633,
      },
    };
    baseRoom.roundResults[1] = [
      {
        playerId: "p1",
        nickname: "Alice",
        submittedName: "Zephaniah",
        canonicalName: "Zephaniah",
        status: "valid",
        count: 14,
        source: "local_db",
        rank: 1,
        basePoints: 100,
        rarityBonus: 20,
        points: 120,
        rarityPct: 98,
        rarityTier: "legendary",
      },
      {
        playerId: "p2",
        nickname: "Bob",
        submittedName: "Michelina",
        canonicalName: "Michelina",
        status: "valid",
        count: 2191,
        source: "local_db",
        rank: 2,
        basePoints: 70,
        rarityBonus: 0,
        points: 70,
        rarityPct: 72,
        rarityTier: "very_rare",
      },
      {
        playerId: "p3",
        nickname: "Carol",
        submittedName: "Wendell",
        canonicalName: "Wendell",
        status: "valid",
        count: 54330,
        source: "local_db",
        rank: 3,
        basePoints: 50,
        rarityBonus: 0,
        points: 50,
        rarityPct: 35,
        rarityTier: "familiar",
      },
      {
        playerId: "p4",
        nickname: "Dave",
        submittedName: "Michael",
        canonicalName: "Michael",
        status: "valid",
        count: 4448633,
        source: "local_db",
        rank: 4,
        basePoints: 25,
        rarityBonus: 0,
        points: 25,
        rarityPct: 10,
        rarityTier: "mainstream",
      },
    ];

    try {
      // English LTR checks
      await setLocale("en");

      const enResults = createResultsScreen(
        baseRoom,
        "host",
        "p1",
        new Map(),
        { onNextRound: vi.fn(), onPlayCue: vi.fn() },
        { soloMode: true, locale: "en" },
      );

      const rankBadges = Array.from(
        enResults.element.querySelectorAll<HTMLElement>('[data-rank-badge="true"]'),
      ).map((el) => el.textContent);
      expect(rankBadges).toEqual(["🥇 1st Place", "🥈 2nd Place", "🥉 3rd Place", "4th Place"]);

      const rarityPills = Array.from(
        enResults.element.querySelectorAll<HTMLElement>("[data-rarity-tier]"),
      );
      expect(rarityPills).toHaveLength(4);
      for (const pill of rarityPills) {
        expect(pill.classList.contains("whitespace-nowrap")).toBe(true);
        expect(pill.classList.contains("shrink-0")).toBe(true);
      }

      const rarityRows = Array.from(
        enResults.element.querySelectorAll<HTMLElement>('[data-cbs-rarity-row="true"]'),
      );
      expect(rarityRows).toHaveLength(4);
      for (const row of rarityRows) {
        const popSpan = row.querySelector<HTMLElement>("span.font-semibold");
        expect(popSpan?.classList.contains("whitespace-nowrap")).toBe(true);
      }
      enResults.dispose();

      const enPodium = createPodiumScreen(
        { ...baseRoom, phase: "podium" },
        "host",
        "p1",
        "https://namesis.app",
        { onPlayAgain: vi.fn(), onReturnHome: vi.fn(), onPlayCue: vi.fn(), onNotify: vi.fn() },
        { soloMode: true, suppressCelebration: true, locale: "en" },
      );
      const enPodiumLabels = [1, 2, 3].map(
        (rank) =>
          enPodium.element.querySelector<HTMLElement>(
            `article[data-podium-rank="${rank}"] .text-xs.font-bold`,
          )?.textContent,
      );
      expect(enPodiumLabels).toEqual(["1st Place", "2nd Place", "3rd Place"]);
      enPodium.dispose?.();

      // Hebrew RTL checks remain unchanged ("מקום {rank}")
      await setLocale("he");

      const heResults = createResultsScreen(
        baseRoom,
        "host",
        "p1",
        new Map(),
        { onNextRound: vi.fn(), onPlayCue: vi.fn() },
        { soloMode: true, locale: "he" },
      );
      const heRankBadges = Array.from(
        heResults.element.querySelectorAll<HTMLElement>('[data-rank-badge="true"]'),
      ).map((el) => el.textContent);
      expect(heRankBadges).toEqual(["🥇 מקום 1", "🥈 מקום 2", "🥉 מקום 3", "מקום 4"]);
      heResults.dispose();

      const hePodium = createPodiumScreen(
        { ...baseRoom, phase: "podium" },
        "host",
        "p1",
        "https://namesis.app",
        { onPlayAgain: vi.fn(), onReturnHome: vi.fn(), onPlayCue: vi.fn(), onNotify: vi.fn() },
        { soloMode: true, suppressCelebration: true, locale: "he" },
      );
      const hePodiumLabels = [1, 2, 3].map(
        (rank) =>
          hePodium.element.querySelector<HTMLElement>(
            `article[data-podium-rank="${rank}"] .text-xs.font-bold`,
          )?.textContent,
      );
      expect(hePodiumLabels).toEqual(["מקום 1", "מקום 2", "מקום 3"]);
      hePodium.dispose?.();
    } finally {
      resetI18nForTests();
    }
  });

  it('sets mobile 16px sizing and autocomplete="nickname" on all four lobby nickname inputs', () => {
    const baseCallbacks = {
      onUpdateSettings: vi.fn(),
      onToggleHostPlays: vi.fn(),
      onHostNicknameChange: vi.fn(),
      onUpdateAvatar: vi.fn(),
      onUpdateNickname: vi.fn(),
      onAddBot: vi.fn(),
      onKickPlayer: vi.fn(),
      onStartGame: vi.fn(),
      onNotify: vi.fn(),
      onClaimSeat: vi.fn(),
    };

    // 1. Multiplayer host #inp-host-nick
    const hostRoom = createRoomState("NCK01", { hostPlays: true });
    const hostLobby = createLobbyScreen(
      hostRoom,
      "host",
      null,
      "ready",
      "https://namesis.app/",
      "מארח",
      baseCallbacks,
    );
    const hostNick = hostLobby.element.querySelector<HTMLInputElement>("#inp-host-nick")!;
    expect(hostNick.classList.contains("namesis-input")).toBe(true);
    expect(hostNick.classList.contains("text-base")).toBe(true);
    expect(hostNick.classList.contains("sm:text-sm")).toBe(true);
    expect(hostNick.classList.contains("text-sm")).toBe(false);
    expect(hostNick.getAttribute("autocomplete")).toBe("nickname");
    hostLobby.dispose();

    // 2. Solo host #inp-host-nick
    const soloRoom = createRoomState("NCK02", { hostPlays: true });
    const soloLobby = createLobbyScreen(
      soloRoom,
      "host",
      null,
      "ready",
      "https://namesis.app/",
      "שחקן",
      baseCallbacks,
      { soloMode: true },
    );
    const soloNick = soloLobby.element.querySelector<HTMLInputElement>("#inp-host-nick")!;
    expect(soloNick.parentElement?.classList.contains("namesis-input")).toBe(true);
    expect(soloNick.classList.contains("text-base")).toBe(true);
    expect(soloNick.classList.contains("sm:text-sm")).toBe(true);
    expect(soloNick.classList.contains("text-sm")).toBe(false);
    expect(soloNick.getAttribute("autocomplete")).toBe("nickname");
    soloLobby.dispose();

    // 3. Guest inline #inp-guest-nick
    const guestRoom = createRoomState("NCK03", { hostPlays: true });
    guestRoom.players = {
      host_NCK03: makePlayer({ id: "host_NCK03", nickname: "מארח", isHost: true }),
      p_guest: makePlayer({ id: "p_guest", nickname: "נועה" }),
    };
    const guestLobby = createLobbyScreen(
      guestRoom,
      "player",
      "p_guest",
      "ready",
      "https://namesis.app/",
      "",
      baseCallbacks,
    );
    root.appendChild(guestLobby.element);
    guestLobby.element.querySelector<HTMLButtonElement>("#btn-edit-guest-nickname")!.click();
    const guestNick = guestLobby.element.querySelector<HTMLInputElement>("#inp-guest-nick")!;
    expect(guestNick.classList.contains("namesis-input")).toBe(true);
    expect(guestNick.classList.contains("text-base")).toBe(true);
    expect(guestNick.classList.contains("sm:text-sm")).toBe(true);
    expect(guestNick.classList.contains("text-sm")).toBe(false);
    expect(guestNick.getAttribute("autocomplete")).toBe("nickname");
    guestLobby.dispose();
    guestLobby.element.remove();

    // 4. Spectator claim #inp-spectator-claim-nick
    const specRoom = createRoomState("NCK04", { hostPlays: true });
    specRoom.players = {
      host_NCK04: makePlayer({ id: "host_NCK04", nickname: "מארח", isHost: true }),
      p_other: makePlayer({ id: "p_other", nickname: "איתי" }),
    };
    const specLobby = createLobbyScreen(
      specRoom,
      "spectator",
      null,
      "ready",
      "https://namesis.app/",
      "דנה",
      baseCallbacks,
    );
    const specNick = specLobby.element.querySelector<HTMLInputElement>(
      "#inp-spectator-claim-nick",
    )!;
    expect(specNick.classList.contains("namesis-input")).toBe(true);
    expect(specNick.classList.contains("text-base")).toBe(true);
    expect(specNick.getAttribute("autocomplete")).toBe("nickname");
    specLobby.dispose();
  });

  it("flushes pending nickname once and blurs #inp-host-nick on Enter in multiplayer and solo lobbies", () => {
    vi.useFakeTimers();
    try {
      for (const soloMode of [false, true]) {
        const room = createRoomState(soloMode ? "ENT02" : "ENT01", { hostPlays: true });
        const onHostNicknameChange = vi.fn();
        const lobby = createLobbyScreen(
          room,
          "host",
          null,
          "ready",
          "https://namesis.app/",
          "מארח",
          {
            onUpdateSettings: vi.fn(),
            onToggleHostPlays: vi.fn(),
            onHostNicknameChange,
            onAddBot: vi.fn(),
            onKickPlayer: vi.fn(),
            onStartGame: vi.fn(),
            onNotify: vi.fn(),
          },
          soloMode ? { soloMode: true } : undefined,
        );
        root.appendChild(lobby.element);

        const input = lobby.element.querySelector<HTMLInputElement>("#inp-host-nick")!;
        input.focus();
        expect(document.activeElement).toBe(input);

        input.value = soloMode ? "שחקן חדש" : "מארח חדש";
        input.dispatchEvent(new Event("input", { bubbles: true }));
        expect(onHostNicknameChange).not.toHaveBeenCalled();

        const enterEv = new KeyboardEvent("keydown", {
          key: "Enter",
          bubbles: true,
          cancelable: true,
        });
        input.dispatchEvent(enterEv);

        expect(enterEv.defaultPrevented).toBe(true);
        expect(onHostNicknameChange).toHaveBeenCalledTimes(1);
        expect(onHostNicknameChange).toHaveBeenCalledWith(soloMode ? "שחקן חדש" : "מארח חדש");
        expect(document.activeElement).not.toBe(input);

        // Subsequent blur event or debounce timer expiration must not fire a duplicate callback
        input.dispatchEvent(new FocusEvent("blur"));
        vi.advanceTimersByTime(500);
        expect(onHostNicknameChange).toHaveBeenCalledTimes(1);

        lobby.dispose();
        lobby.element.remove();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  describe("Podium rematch ready check", () => {
    it("renders #btn-podium-ready for connected human guests, updates aria-pressed, counter, and standings ready badges via patch", () => {
      const root = document.createElement("div");
      document.body.appendChild(root);

      const room = createRoomState("PRDY1", { hostPlays: true });
      room.phase = "podium";
      room.players["p_host"] = makePlayer({
        id: "p_host",
        nickname: "מאיה",
        isHost: true,
        score: 300,
      });
      room.players["p_g1"] = makePlayer({
        id: "p_g1",
        nickname: "נועה",
        score: 240,
        ready: false,
      });
      room.players["p_g2"] = makePlayer({
        id: "p_g2",
        nickname: "ליאם",
        score: 200,
        ready: true,
      });

      const onToggleReady = vi.fn((nextReady: boolean) => {
        room.players["p_g1"]!.ready = nextReady;
        podium.patch(room);
      });

      const podium = createPodiumScreen(room, "player", "p_g1", "https://namesis.app/?room=PRDY1", {
        onPlayAgain: vi.fn(),
        onReturnHome: vi.fn(),
        onNotify: vi.fn(),
        onPlayCue: vi.fn(),
        onToggleReady,
      });
      root.replaceChildren(podium.element);

      const readyBtn = root.querySelector<HTMLButtonElement>("#btn-podium-ready");
      const counter = root.querySelector<HTMLElement>("#podium-ready-counter");
      expect(readyBtn).not.toBeNull();
      expect(readyBtn?.getAttribute("aria-pressed")).toBe("false");
      expect(readyBtn?.textContent).toBe("מוכן למשחק חוזר!");
      expect(counter?.hidden).toBe(false);
      expect(counter?.textContent).toContain("1/2 מוכנים");

      // Standings shows ready badge on p_g2 only initially
      expect(
        root.querySelector('[data-podium-standing-player-id="p_g2"] [data-ready-badge="true"]'),
      ).not.toBeNull();
      expect(
        root.querySelector('[data-podium-standing-player-id="p_g1"] [data-ready-badge="true"]'),
      ).toBeNull();

      // Click to mark ready
      readyBtn!.click();
      expect(onToggleReady).toHaveBeenCalledWith(true);
      expect(readyBtn?.getAttribute("aria-pressed")).toBe("true");
      expect(readyBtn?.textContent).toBe("מוכן למשחק חוזר ✓");
      expect(counter?.textContent).toContain("2/2 מוכנים");
      expect(
        root.querySelector('[data-podium-standing-player-id="p_g1"] [data-ready-badge="true"]'),
      ).not.toBeNull();

      // Click again to unready
      readyBtn!.click();
      expect(onToggleReady).toHaveBeenCalledWith(false);
      expect(readyBtn?.getAttribute("aria-pressed")).toBe("false");
      expect(counter?.textContent).toContain("1/2 מוכנים");
      expect(
        root.querySelector('[data-podium-standing-player-id="p_g1"] [data-ready-badge="true"]'),
      ).toBeNull();

      podium.dispose?.();
      root.remove();
    });

    it("shows live X/Y ready pill beside #btn-play-again for multiplayer hosts, excludes disconnected/bots, and keeps #btn-play-again enabled", () => {
      const root = document.createElement("div");
      document.body.appendChild(root);

      const room = createRoomState("PRDY2", { hostPlays: true });
      room.phase = "podium";
      room.players["p_host"] = makePlayer({
        id: "p_host",
        nickname: "מאיה",
        isHost: true,
        score: 300,
      });
      room.players["p_g1"] = makePlayer({
        id: "p_g1",
        nickname: "נועה",
        score: 240,
        ready: false,
        connected: true,
      });
      room.players["p_g2"] = makePlayer({
        id: "p_g2",
        nickname: "ליאם",
        score: 200,
        ready: false,
        connected: true,
      });
      room.players["p_offline"] = makePlayer({
        id: "p_offline",
        nickname: "עומר",
        score: 180,
        ready: true,
        connected: false,
      });
      room.players["bot_1"] = makePlayer({
        id: "bot_1",
        nickname: "בוט",
        score: 150,
        isBot: true,
        ready: true,
        connected: true,
      });

      const podium = createPodiumScreen(room, "host", "p_host", "https://namesis.app/?room=PRDY2", {
        onPlayAgain: vi.fn(),
        onReturnHome: vi.fn(),
        onNotify: vi.fn(),
        onPlayCue: vi.fn(),
        onKickPlayer: vi.fn(),
      });
      root.replaceChildren(podium.element);

      const playAgainBtn = root.querySelector<HTMLButtonElement>("#btn-play-again")!;
      const counter = root.querySelector<HTMLElement>("#podium-ready-counter")!;
      expect(playAgainBtn.disabled).toBe(false);
      expect(counter.hidden).toBe(false);
      expect(counter.textContent).toContain("0/2 מוכנים");
      expect(root.querySelector("#btn-podium-ready")).toBeNull();

      // Offline and bot players never show ready badges in standings
      expect(
        root.querySelector(
          '[data-podium-standing-player-id="p_offline"] [data-ready-badge="true"]',
        ),
      ).toBeNull();
      expect(
        root.querySelector('[data-podium-standing-player-id="bot_1"] [data-ready-badge="true"]'),
      ).toBeNull();

      // Patch ready state update
      room.players["p_g1"]!.ready = true;
      podium.patch(room);
      expect(counter.textContent).toContain("1/2 מוכנים");
      expect(playAgainBtn.disabled).toBe(false);
      expect(
        root.querySelector('[data-podium-standing-player-id="p_g1"] [data-ready-badge="true"]'),
      ).not.toBeNull();

      // If all connected human guests leave, ready counter hides
      room.players["p_g1"]!.connected = false;
      room.players["p_g2"]!.connected = false;
      podium.patch(room);
      expect(counter.hidden).toBe(true);

      podium.dispose?.();
      root.remove();
    });

    it("keeps spectators on passive #podium-guest-waiting without ready toggle and excludes solo mode", () => {
      const root = document.createElement("div");
      document.body.appendChild(root);

      const room = createRoomState("PRDY3", { hostPlays: true });
      room.phase = "podium";
      room.players["p_host"] = makePlayer({
        id: "p_host",
        nickname: "מאיה",
        isHost: true,
        score: 300,
      });
      room.players["p_g1"] = makePlayer({
        id: "p_g1",
        nickname: "נועה",
        score: 240,
        ready: true,
      });

      const spectatorPodium = createPodiumScreen(
        room,
        "spectator",
        "spec_1",
        "https://namesis.app/?room=PRDY3",
        {
          onPlayAgain: vi.fn(),
          onReturnHome: vi.fn(),
          onNotify: vi.fn(),
          onPlayCue: vi.fn(),
          onToggleReady: vi.fn(),
        },
      );
      root.replaceChildren(spectatorPodium.element);
      expect(root.querySelector("#podium-guest-waiting")).not.toBeNull();
      expect(root.querySelector("#btn-podium-ready")).toBeNull();
      expect(root.querySelector("#podium-ready-counter")).toBeNull();
      spectatorPodium.dispose?.();

      const soloPodium = createPodiumScreen(
        room,
        "host",
        "p_host",
        "https://namesis.app/?room=PRDY3",
        {
          onPlayAgain: vi.fn(),
          onReturnHome: vi.fn(),
          onNotify: vi.fn(),
          onPlayCue: vi.fn(),
        },
        { soloMode: true },
      );
      root.replaceChildren(soloPodium.element);
      expect(root.querySelector("#btn-podium-ready")).toBeNull();
      expect(root.querySelector<HTMLElement>("#podium-ready-counter")?.hidden).toBe(true);
      expect(root.querySelector('[data-ready-badge="true"]')).toBeNull();
      soloPodium.dispose?.();

      root.remove();
    });
  });

  it("persists selectedHomeCountry across reload while keeping ?daily= deep links in-memory only", () => {
    const dispose1 = mountNamesisApp(root);
    try {
      const usBtn = root.querySelector<HTMLButtonElement>("#btn-home-country-US");
      expect(usBtn).not.toBeNull();
      usBtn!.click();
      expect(loadHostSettings()?.country).toBe("US");
    } finally {
      dispose1();
    }

    // Remount simulates browser reload -> US stays selected
    const dispose2 = mountNamesisApp(root);
    try {
      const usBtn = root.querySelector<HTMLButtonElement>("#btn-home-country-US");
      expect(usBtn?.getAttribute("aria-pressed")).toBe("true");
    } finally {
      dispose2();
    }

    // ?daily= deep link for IL overrides in-memory country without overwriting saved US preference
    const todayIl = getDailyDateKey(undefined, "IL");
    history.replaceState({}, "", `/?daily=${todayIl}&country=IL`);
    const dispose3 = mountNamesisApp(root);
    try {
      const ilBtn = root.querySelector<HTMLButtonElement>("#btn-home-country-IL");
      expect(ilBtn?.getAttribute("aria-pressed")).toBe("true");
      expect(loadHostSettings()?.country).toBe("US");
    } finally {
      dispose3();
      history.replaceState({}, "", "/");
    }
  });

  it("persists party lobby settings and hostPlays across reload and hydrates new rooms", async () => {
    const dispose1 = mountNamesisApp(root);
    try {
      root.querySelector<HTMLButtonElement>("#btn-create-room")!.click();
      await new Promise((r) => setTimeout(r, 40));

      // Update country, rounds, duration, mode, bot difficulty, and hostPlays
      root.querySelector<HTMLButtonElement>("#btn-lobby-country-US")!.click();
      root.querySelector<HTMLInputElement>('input[name="lobby-rounds"][value="7"]')!.click();
      root.querySelector<HTMLInputElement>('input[name="lobby-timer"][value="45"]')!.click();
      root
        .querySelector<HTMLInputElement>('input[name="lobby-bot-difficulty"][value="hard"]')!
        .click();
      root.querySelector<HTMLButtonElement>('button[data-constraint-mode="spicy"]')!.click();
      root.querySelector<HTMLButtonElement>("#btn-toggle-host-plays")!.click();

      const saved = loadHostSettings();
      expect(saved).not.toBeNull();
      expect(saved?.country).toBe("US");
      expect(saved?.roundsCount).toBe(7);
      expect(saved?.roundDurationSec).toBe(45);
      expect(saved?.botDifficulty).toBe("hard");
      expect(saved?.constraintMode).toBe("spicy");
      expect(saved?.hostPlays).toBe(true);
    } finally {
      dispose1();
    }

    // Clear ephemeral active host session to simulate creating a brand-new room after reload
    clearHostSession();

    const dispose2 = mountNamesisApp(root);
    try {
      expect(
        root.querySelector<HTMLButtonElement>("#btn-home-country-US")?.getAttribute("aria-pressed"),
      ).toBe("true");
      root.querySelector<HTMLButtonElement>("#btn-create-room")!.click();
      await new Promise((r) => setTimeout(r, 40));

      expect(
        root.querySelector<HTMLInputElement>('input[name="lobby-rounds"][value="7"]')?.checked,
      ).toBe(true);
      expect(
        root.querySelector<HTMLInputElement>('input[name="lobby-timer"][value="45"]')?.checked,
      ).toBe(true);
      expect(
        root.querySelector<HTMLInputElement>('input[name="lobby-bot-difficulty"][value="hard"]')
          ?.checked,
      ).toBe(true);
      expect(
        root
          .querySelector<HTMLButtonElement>('button[data-constraint-mode="spicy"]')
          ?.getAttribute("aria-pressed"),
      ).toBe("true");
      // Persisted hostPlays=true must call ensureHostPlayer and add the host to the roster
      expect(
        root
          .querySelector<HTMLButtonElement>("#btn-toggle-host-plays")
          ?.getAttribute("aria-checked"),
      ).toBe("true");
      expect(root.querySelector("#player-list")?.textContent ?? "").toContain(t("role.host"));
    } finally {
      dispose2();
    }
  });

  it("hydrates persisted botDifficulty in solo rooms without overwriting party hostPlays, isolates daily challenge, and preserves preserveFromSolo precedence", async () => {
    saveHostSettings({
      country: "US",
      roundsCount: 7,
      roundDurationSec: 45,
      constraintMode: "spicy",
      botDifficulty: "hard",
      hostPlays: false,
    });

    const createBotSpy = vi.spyOn(botsModule, "createBotPlayer");
    const dispose1 = mountNamesisApp(root);
    try {
      // 1. Solo Quick Play hydrates persisted settings & passes "hard" into populateSoloBots
      root.querySelector<HTMLButtonElement>("#btn-solo-quick-play")!.click();
      await new Promise((r) => setTimeout(r, 40));

      expect(createBotSpy).toHaveBeenCalled();
      expect(createBotSpy.mock.calls.every((call) => call[1] === "hard")).toBe(true);

      // Editing a setting in solo lobby must NOT flip persisted party hostPlays to true
      root.querySelector<HTMLInputElement>('input[name="lobby-rounds"][value="3"]')!.click();
      expect(loadHostSettings()?.roundsCount).toBe(3);
      expect(loadHostSettings()?.hostPlays).toBe(false);

      // 2. preserveFromSolo precedence: overwrite localStorage with different settings, then switch solo -> party
      saveHostSettings({
        country: "IL",
        roundsCount: 5,
        roundDurationSec: 20,
        constraintMode: "none",
        botDifficulty: "easy",
        hostPlays: false,
      });
      root.querySelector<HTMLButtonElement>("#btn-switch-to-party")!.click();
      await new Promise((r) => setTimeout(r, 40));

      // Must keep solo's 3 rounds / 45s / spicy / US / hostPlays=true rather than localStorage's 5 / 20s / none / IL
      expect(
        root.querySelector<HTMLInputElement>('input[name="lobby-rounds"][value="3"]')?.checked,
      ).toBe(true);
      expect(
        root.querySelector<HTMLInputElement>('input[name="lobby-timer"][value="45"]')?.checked,
      ).toBe(true);
      expect(
        root
          .querySelector<HTMLButtonElement>("#btn-toggle-host-plays")
          ?.getAttribute("aria-checked"),
      ).toBe("true");
    } finally {
      createBotSpy.mockRestore();
      dispose1();
    }

    // 3. Daily challenge isolation: does not load persisted hard bots or overwrite saved settings
    saveHostSettings({
      country: "US",
      roundsCount: 7,
      roundDurationSec: 45,
      constraintMode: "spicy",
      botDifficulty: "hard",
      hostPlays: false,
    });
    const dailyBotSpy = vi.spyOn(botsModule, "createBotPlayer");
    const dispose2 = mountNamesisApp(root);
    try {
      root.querySelector<HTMLButtonElement>("#btn-daily-challenge")!.click();
      await new Promise((r) => setTimeout(r, 60));

      expect(dailyBotSpy).toHaveBeenCalled();
      expect(dailyBotSpy.mock.calls.every((call) => call[1] === "medium")).toBe(true);
      expect(loadHostSettings()).toMatchObject({
        country: "US",
        roundsCount: 7,
        roundDurationSec: 45,
        constraintMode: "spicy",
        botDifficulty: "hard",
        hostPlays: false,
      });
    } finally {
      dailyBotSpy.mockRestore();
      dispose2();
      clearHostSettings();
      localStorage.removeItem(HOST_SETTINGS_STORAGE_KEY);
    }
  });

  it("routes #lobby-ready-counter updates through shared polite announcer in Hebrew and English without hidden-toggled live-region attributes or unchanged-patch noise", async () => {
    const unmountAnnouncer = mountAnnouncerScope(root, "root");
    const getPoliteSlots = (): [string, string] => {
      const announcer = getActiveAnnouncerElement()!;
      const slots = announcer.querySelectorAll<HTMLElement>('[data-namesis-live-region="polite"]');
      return [slots[0]?.textContent ?? "", slots[1]?.textContent ?? ""];
    };

    try {
      for (const locale of ["he", "en"] as const) {
        await setLocale(locale, { persist: false });

        const room = createRoomState(`RDY${locale === "he" ? "11" : "22"}`, { hostPlays: true });
        room.players = {
          host_1: makePlayer({ id: "host_1", nickname: "מארח", isHost: true }),
          p_noa: makePlayer({ id: "p_noa", nickname: "נועה", ready: false }),
          p_dan: makePlayer({ id: "p_dan", nickname: "דניאל", ready: false }),
        };

        const lobby = createLobbyScreen(
          room,
          "host",
          "host_1",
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
          { locale },
        );
        root.appendChild(lobby.element);

        const counter = lobby.element.querySelector<HTMLElement>("#lobby-ready-counter")!;
        expect(counter.getAttribute("role")).toBeNull();
        expect(counter.getAttribute("aria-live")).toBeNull();
        expect(counter.hidden).toBe(false);

        const startBtn = lobby.element.querySelector<HTMLButtonElement>("#btn-start-game")!;
        startBtn.focus();
        const slotsBefore = getPoliteSlots();

        // Unrelated patch (same ready count 0/2) must not announce
        lobby.patch(
          {
            ...room,
            settings: { ...room.settings, roundsCount: 3 },
          },
          "ready",
        );
        expect(getPoliteSlots()).toEqual(slotsBefore);

        // Guest marks ready -> polite slot announces localized count without moving focus
        const updatedRoom: RoomState = {
          ...room,
          players: {
            ...room.players,
            p_noa: { ...room.players["p_noa"]!, ready: true },
          },
        };
        lobby.patch(updatedRoom, "ready");
        const slotsAfterChange = getPoliteSlots();
        const expectedText = locale === "he" ? "1/2 מוכנים" : "1/2 ready";
        expect(slotsAfterChange.join("")).toBe(expectedText);
        expect(document.activeElement).toBe(startBtn);

        // Re-patching unchanged ready state must not alternate slots or re-announce
        lobby.patch(updatedRoom, "ready");
        expect(getPoliteSlots()).toEqual(slotsAfterChange);

        lobby.dispose();
        lobby.element.remove();
      }
    } finally {
      unmountAnnouncer();
      resetI18nForTests();
    }
  });

  it("routes #spectator-claim-nick-error and #guest-nick-error through shared assertive announcer on repeated invalid submissions while preserving ARIA associations and focus", async () => {
    const unmountAnnouncer = mountAnnouncerScope(root, "root");
    const getAssertiveSlots = (): [string, string] => {
      const announcer = getActiveAnnouncerElement()!;
      const slots = announcer.querySelectorAll<HTMLElement>(
        '[data-namesis-live-region="assertive"]',
      );
      return [slots[0]?.textContent ?? "", slots[1]?.textContent ?? ""];
    };

    try {
      for (const locale of ["he", "en"] as const) {
        await setLocale(locale, { persist: false });
        const expectedError = t("lobby.guestNickMinError");

        // 1. Spectator claim seat invalid nickname
        const specRoom = createRoomState("SPC42");
        specRoom.players = {
          p1: makePlayer({ id: "p1", nickname: "עומר", isHost: true }),
        };
        specRoom.spectators = {
          spec_dana: {
            id: "spec_dana",
            nickname: "דנה",
            connected: true,
            joinedAt: Date.now(),
          },
        };
        const specLobby = createLobbyScreen(
          specRoom,
          "spectator",
          "spec_dana",
          "ready",
          "https://namesis.app/",
          "",
          {
            onUpdateSettings: vi.fn(),
            onToggleHostPlays: vi.fn(),
            onHostNicknameChange: vi.fn(),
            onAddBot: vi.fn(),
            onKickPlayer: vi.fn(),
            onStartGame: vi.fn(),
            onNotify: vi.fn(),
            onClaimSeat: vi.fn(() => true),
          },
          { locale },
        );
        root.appendChild(specLobby.element);

        const specErrorEl = specLobby.element.querySelector<HTMLElement>(
          "#spectator-claim-nick-error",
        )!;
        const specInput = specLobby.element.querySelector<HTMLInputElement>(
          "#inp-spectator-claim-nick",
        )!;
        const claimBtn = specLobby.element.querySelector<HTMLButtonElement>("#btn-claim-seat")!;

        expect(specErrorEl.getAttribute("role")).toBeNull();
        expect(specErrorEl.getAttribute("aria-live")).toBeNull();

        specInput.value = "a";
        claimBtn.click();
        const firstSlots = getAssertiveSlots();
        expect(specErrorEl.hidden).toBe(false);
        expect(specInput.getAttribute("aria-invalid")).toBe("true");
        expect(specInput.getAttribute("aria-describedby")).toBe("spectator-claim-nick-error");
        expect(document.activeElement).toBe(specInput);
        expect(firstSlots.join("")).toBe(expectedError);

        // Repeated identical invalid submission alternates assertive slot
        claimBtn.click();
        const secondSlots = getAssertiveSlots();
        expect(secondSlots.join("")).toBe(expectedError);
        expect(secondSlots).not.toEqual(firstSlots);
        expect(document.activeElement).toBe(specInput);

        specLobby.dispose();
        specLobby.element.remove();

        // 2. Guest inline nickname edit error
        const guestRoom = createRoomState("GST42");
        guestRoom.players = {
          p1: makePlayer({ id: "p1", nickname: "עומר", isHost: true }),
          p2: makePlayer({ id: "p2", nickname: "נועה" }),
        };
        const guestLobby = createLobbyScreen(
          guestRoom,
          "player",
          "p2",
          "ready",
          "https://namesis.app/",
          "",
          {
            onUpdateSettings: vi.fn(),
            onToggleHostPlays: vi.fn(),
            onHostNicknameChange: vi.fn(),
            onUpdateNickname: vi.fn(),
            onAddBot: vi.fn(),
            onKickPlayer: vi.fn(),
            onStartGame: vi.fn(),
            onNotify: vi.fn(),
          },
          { locale },
        );
        root.appendChild(guestLobby.element);

        guestLobby.element.querySelector<HTMLButtonElement>("#btn-edit-guest-nickname")!.click();
        const guestErrorEl = guestLobby.element.querySelector<HTMLElement>("#guest-nick-error")!;
        expect(guestErrorEl.getAttribute("role")).toBeNull();
        expect(guestErrorEl.getAttribute("aria-live")).toBeNull();

        const guestInput = guestLobby.element.querySelector<HTMLInputElement>("#inp-guest-nick")!;
        guestInput.value = "a";
        guestInput.dispatchEvent(new Event("input", { bubbles: true }));
        const beforeGuestSubmit = getAssertiveSlots();
        guestLobby.element.querySelector<HTMLButtonElement>("#btn-save-guest-nickname")!.click();
        const afterGuestSubmit = getAssertiveSlots();
        expect(afterGuestSubmit.join("")).toBe(expectedError);
        expect(afterGuestSubmit).not.toEqual(beforeGuestSubmit);
        expect(document.activeElement?.id).toBe("inp-guest-nick");

        guestLobby.dispose();
        guestLobby.element.remove();
      }
    } finally {
      unmountAnnouncer();
      resetI18nForTests();
    }
  });
});

describe("Shared toggle & action button helpers and WCAG 2.2 SC 4.1.2 invariant", () => {
  let root: HTMLDivElement;

  const getAccessibleButtonName = (btn: HTMLButtonElement): string => {
    const ariaLabel = btn.getAttribute("aria-label");
    if (ariaLabel?.trim()) {
      return ariaLabel.replace(/\s+/g, " ").trim();
    }
    return getVisibleButtonText(btn);
  };

  const getPoliteAnnouncementText = (): string => {
    const announcer = getActiveAnnouncerElement();
    if (!announcer) return "";
    return Array.from(
      announcer.querySelectorAll<HTMLElement>('[data-namesis-live-region="polite"]'),
    )
      .map((slot) => slot.textContent?.trim() ?? "")
      .filter(Boolean)
      .join(" ");
  };

  beforeEach(() => {
    root = document.createElement("div");
    document.body.appendChild(root);
    window.history.replaceState({}, "", "/");
    localStorage.clear();
    sessionStorage.clear();
    resetI18nForTests();
  });

  afterEach(() => {
    root.remove();
    vi.useRealTimers();
    window.history.replaceState({}, "", "/");
    localStorage.clear();
    sessionStorage.clear();
    resetI18nForTests();
  });

  it("syncToggleButton sets aria-pressed and stable labels; syncActionButton always strips aria-pressed", () => {
    const btn = document.createElement("button");
    btn.type = "button";

    syncToggleButton(btn, { pressed: false, ariaLabel: "Mute sounds", title: "Mute sounds" });
    expect(btn.getAttribute("aria-pressed")).toBe("false");
    expect(btn.getAttribute("aria-label")).toBe("Mute sounds");
    expect(btn.getAttribute("title")).toBe("Mute sounds");

    syncToggleButton(btn, { pressed: true, ariaLabel: "Mute sounds" });
    expect(btn.getAttribute("aria-pressed")).toBe("true");
    expect(btn.getAttribute("aria-label")).toBe("Mute sounds");

    syncActionButton(btn, { ariaLabel: "Resume Round", title: null });
    expect(btn.getAttribute("aria-pressed")).toBeNull();
    expect(btn.getAttribute("aria-label")).toBe("Resume Round");
    expect(btn.getAttribute("title")).toBeNull();

    syncActionButton(btn, { ariaLabel: null });
    expect(btn.getAttribute("aria-pressed")).toBeNull();
    expect(btn.getAttribute("aria-label")).toBeNull();

    // Null-safe no-ops
    expect(() => syncToggleButton(null, { pressed: true })).not.toThrow();
    expect(() => syncActionButton(undefined)).not.toThrow();
  });

  it.each([
    {
      locale: "he" as const,
      expectedMuteName: "השתקת צלילים",
      expectedLockName: "נעילת חדר",
      expectedPauseText: "השהה סיבוב",
      expectedResumeText: "המשך סיבוב",
      expectedPausedSr: "הסיבוב הושהה",
      expectedResumedSr: "הסיבוב חודש",
    },
    {
      locale: "en" as const,
      expectedMuteName: "Mute sounds",
      expectedLockName: "Lock room",
      expectedPauseText: "Pause Round",
      expectedResumeText: "Resume Round",
      expectedPausedSr: "Round paused",
      expectedResumedSr: "Round resumed",
    },
  ])(
    "enforces toggle-name stability and action-button aria-pressed omission in $locale",
    async ({
      locale,
      expectedMuteName,
      expectedLockName,
      expectedPauseText,
      expectedResumeText,
      expectedPausedSr,
      expectedResumedSr,
    }) => {
      vi.useFakeTimers();
      await setLocale(locale, { includeDeferred: true });

      const dispose = mountNamesisApp(root);
      try {
        // Enter multiplayer host room and start active input round
        root.querySelector<HTMLButtonElement>("#btn-create-room")!.click();
        await vi.advanceTimersByTimeAsync(100);
        root.querySelector<HTMLButtonElement>("#btn-toggle-host-plays")!.click();
        root.querySelector<HTMLButtonElement>("#btn-add-3-bots")!.click();
        root.querySelector<HTMLButtonElement>("#btn-start-game")!.click();
        await vi.advanceTimersByTimeAsync(3200);

        // 1) #btn-mute: true toggle (aria-pressed changes, accessible name stays constant)
        const muteBtn = root.querySelector<HTMLButtonElement>("#btn-mute")!;
        expect(muteBtn.getAttribute("aria-pressed")).toBe("false");
        const muteNameBefore = getAccessibleButtonName(muteBtn);
        expect(muteNameBefore).toBe(expectedMuteName);

        muteBtn.click();
        expect(muteBtn.getAttribute("aria-pressed")).toBe("true");
        expect(getAccessibleButtonName(muteBtn)).toBe(muteNameBefore);

        muteBtn.click();
        expect(muteBtn.getAttribute("aria-pressed")).toBe("false");
        expect(getAccessibleButtonName(muteBtn)).toBe(muteNameBefore);

        // 2) #btn-header-room-lock: true toggle (aria-pressed changes, fixed label matches visible text)
        const lockBtn = root.querySelector<HTMLButtonElement>("#btn-header-room-lock")!;
        expect(lockBtn.hidden).toBe(false);
        expect(lockBtn.getAttribute("aria-pressed")).toBe("false");
        const lockNameBefore = getAccessibleButtonName(lockBtn);
        expect(lockNameBefore).toBe(expectedLockName);
        expect(lockNameBefore).toContain(getVisibleButtonText(lockBtn));

        lockBtn.click();
        expect(lockBtn.getAttribute("aria-pressed")).toBe("true");
        expect(getAccessibleButtonName(lockBtn)).toBe(lockNameBefore);
        expect(getVisibleButtonText(lockBtn)).toBe(expectedLockName);

        lockBtn.click();
        expect(lockBtn.getAttribute("aria-pressed")).toBe("false");
        expect(getAccessibleButtonName(lockBtn)).toBe(lockNameBefore);
        expect(getVisibleButtonText(lockBtn)).toBe(expectedLockName);

        // 3) #btn-lang-switcher: dynamic action button (no aria-pressed in any state)
        const langBtn = root.querySelector<HTMLButtonElement>("#btn-lang-switcher")!;
        expect(langBtn.getAttribute("aria-pressed")).toBeNull();
        expect(getAccessibleButtonName(langBtn)).toContain(getVisibleButtonText(langBtn));

        // 4) #btn-toggle-pause: dynamic action button (no aria-pressed, announces via announcePolite)
        const pauseBtn = root.querySelector<HTMLButtonElement>("#btn-toggle-pause")!;
        expect(pauseBtn.getAttribute("aria-pressed")).toBeNull();
        expect(getAccessibleButtonName(pauseBtn)).toBe(expectedPauseText);

        pauseBtn.click();
        expect(pauseBtn.getAttribute("aria-pressed")).toBeNull();
        expect(getAccessibleButtonName(pauseBtn)).toBe(expectedResumeText);
        expect(getPoliteAnnouncementText()).toBe(expectedPausedSr);

        pauseBtn.click();
        expect(pauseBtn.getAttribute("aria-pressed")).toBeNull();
        expect(getAccessibleButtonName(pauseBtn)).toBe(expectedPauseText);
        expect(getPoliteAnnouncementText()).toBe(expectedResumedSr);
      } finally {
        dispose();
      }
    },
  );
});

describe("iOS Safari audio recovery & gesture unlock lifecycle", () => {
  type TestAudioState = AudioContextState | "interrupted";

  class LifecycleMockAudioContext {
    static instances: LifecycleMockAudioContext[] = [];
    static defaultAutoResume = true;
    state: TestAudioState = "suspended";
    currentTime = 0;
    destination = {};
    autoResumeToRunning = LifecycleMockAudioContext.defaultAutoResume;
    stateChangeListeners = new Set<EventListener>();

    addEventListener = vi.fn((type: string, listener: EventListener) => {
      if (type === "statechange") {
        this.stateChangeListeners.add(listener);
      }
    });

    removeEventListener = vi.fn((type: string, listener: EventListener) => {
      if (type === "statechange") {
        this.stateChangeListeners.delete(listener);
      }
    });

    dispatchStateChange(nextState: TestAudioState): void {
      this.state = nextState;
      const ev = new Event("statechange");
      for (const listener of [...this.stateChangeListeners]) {
        listener(ev);
      }
    }

    resume = vi.fn(() => {
      if (this.autoResumeToRunning) {
        this.state = "running";
      }
      return Promise.resolve();
    });

    close = vi.fn(() => {
      this.state = "closed";
      return Promise.resolve();
    });

    createOscillator = vi.fn(() => ({
      type: "sine",
      frequency: { setValueAtTime: vi.fn() },
      connect: vi.fn(),
      start: vi.fn(),
      stop: vi.fn(),
    }));

    createGain = vi.fn(() => ({
      gain: {
        setValueAtTime: vi.fn(),
        linearRampToValueAtTime: vi.fn(),
        exponentialRampToValueAtTime: vi.fn(),
      },
      connect: vi.fn(),
    }));

    constructor() {
      LifecycleMockAudioContext.instances.push(this);
    }
  }

  let root: HTMLElement;
  const originalAudioContext = (globalThis as Record<string, unknown>)["AudioContext"];
  const originalVisibilityDescriptor = Object.getOwnPropertyDescriptor(document, "visibilityState");

  const setDocumentVisibility = (state: DocumentVisibilityState): void => {
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => state,
    });
  };

  beforeEach(() => {
    LifecycleMockAudioContext.instances = [];
    LifecycleMockAudioContext.defaultAutoResume = true;
    window.history.replaceState({}, "", "/");
    localStorage.clear();
    sessionStorage.clear();
    (globalThis as Record<string, unknown>)["AudioContext"] = LifecycleMockAudioContext;
    setDocumentVisibility("visible");
    root = document.createElement("div");
    document.body.appendChild(root);
  });

  afterEach(() => {
    root.remove();
    if (originalAudioContext === undefined) {
      delete (globalThis as Record<string, unknown>)["AudioContext"];
    } else {
      (globalThis as Record<string, unknown>)["AudioContext"] = originalAudioContext;
    }
    if (originalVisibilityDescriptor) {
      Object.defineProperty(document, "visibilityState", originalVisibilityDescriptor);
    } else {
      delete (document as unknown as Record<string, unknown>)["visibilityState"];
    }
    vi.restoreAllMocks();
  });

  it("keeps gesture listeners armed with passive pointerdown/touchstart until running, then disarms", () => {
    const addSpy = vi.spyOn(document, "addEventListener");
    const removeSpy = vi.spyOn(document, "removeEventListener");

    const dispose = mountNamesisApp(root);
    try {
      expect(addSpy).toHaveBeenCalledWith("pointerdown", expect.any(Function), { passive: true });
      expect(addSpy).toHaveBeenCalledWith("touchstart", expect.any(Function), { passive: true });
      expect(addSpy).toHaveBeenCalledWith("click", expect.any(Function));
      expect(addSpy).toHaveBeenCalledWith("keydown", expect.any(Function));
      expect(addSpy).toHaveBeenCalledWith("visibilitychange", expect.any(Function));

      // First gesture: simulate blocked resume (context stays suspended) -> listeners stay armed
      LifecycleMockAudioContext.defaultAutoResume = false;
      document.dispatchEvent(new Event("pointerdown"));
      const ctx = LifecycleMockAudioContext.instances[0]!;
      expect(ctx.resume).toHaveBeenCalledTimes(1);
      expect(ctx.state).toBe("suspended");
      expect(removeSpy).not.toHaveBeenCalledWith("pointerdown", expect.any(Function));

      // Second gesture succeeds -> context reaches running and redundant gesture listeners are removed
      ctx.autoResumeToRunning = true;
      document.dispatchEvent(new Event("touchstart"));
      expect(ctx.resume).toHaveBeenCalledTimes(2);
      expect(ctx.state).toBe("running");

      // Once running, redundant gesture unlock listeners are removed
      expect(removeSpy).toHaveBeenCalledWith("pointerdown", expect.any(Function));
      expect(removeSpy).toHaveBeenCalledWith("touchstart", expect.any(Function));
      expect(removeSpy).toHaveBeenCalledWith("click", expect.any(Function));
      expect(removeSpy).toHaveBeenCalledWith("keydown", expect.any(Function));
    } finally {
      dispose();
    }
  });

  it("re-arms gesture listeners on statechange to interrupted/suspended and resumes on next tap or keydown", () => {
    const dispose = mountNamesisApp(root);
    try {
      // Initial unlock via touchstart
      document.dispatchEvent(new Event("touchstart"));
      const ctx = LifecycleMockAudioContext.instances[0]!;
      expect(ctx.resume).toHaveBeenCalledTimes(1);
      expect(ctx.state).toBe("running");

      // Simulate iOS interruption while audio was running
      ctx.dispatchStateChange("interrupted");

      // Next click re-unlocks the interrupted context
      document.dispatchEvent(new MouseEvent("click"));
      expect(ctx.resume).toHaveBeenCalledTimes(2);
      expect(ctx.state).toBe("running");

      // Simulate suspension -> next keydown re-unlocks
      ctx.dispatchStateChange("suspended");
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
      expect(ctx.resume).toHaveBeenCalledTimes(3);
      expect(ctx.state).toBe("running");
    } finally {
      dispose();
    }
  });

  it("attempts unlock on visibilitychange to visible and re-arms gesture listeners when still not running", () => {
    const dispose = mountNamesisApp(root);
    try {
      document.dispatchEvent(new Event("pointerdown"));
      const ctx = LifecycleMockAudioContext.instances[0]!;
      expect(ctx.resume).toHaveBeenCalledTimes(1);

      // Tab hidden -> visibilitychange does not unlock
      ctx.autoResumeToRunning = false;
      ctx.dispatchStateChange("interrupted");
      setDocumentVisibility("hidden");
      document.dispatchEvent(new Event("visibilitychange"));
      expect(ctx.resume).toHaveBeenCalledTimes(1);

      // Tab returns visible -> attempts unlock; since still interrupted, gesture listeners remain armed
      setDocumentVisibility("visible");
      document.dispatchEvent(new Event("visibilitychange"));
      expect(ctx.resume).toHaveBeenCalledTimes(2);
      expect(ctx.state).toBe("interrupted");

      // Next user gesture succeeds and resumes audio
      ctx.autoResumeToRunning = true;
      document.dispatchEvent(new Event("touchstart"));
      expect(ctx.resume).toHaveBeenCalledTimes(3);
      expect(ctx.state).toBe("running");
    } finally {
      dispose();
    }
  });

  it("detaches all gesture, visibilitychange, and statechange listeners cleanly on dispose()", () => {
    const removeSpy = vi.spyOn(document, "removeEventListener");
    const dispose = mountNamesisApp(root);

    // Trigger context creation while keeping it interrupted so all listeners are armed at dispose time
    document.dispatchEvent(new Event("pointerdown"));
    const ctx = LifecycleMockAudioContext.instances[0]!;
    ctx.dispatchStateChange("interrupted");

    removeSpy.mockClear();
    dispose();

    expect(removeSpy).toHaveBeenCalledWith("pointerdown", expect.any(Function));
    expect(removeSpy).toHaveBeenCalledWith("touchstart", expect.any(Function));
    expect(removeSpy).toHaveBeenCalledWith("click", expect.any(Function));
    expect(removeSpy).toHaveBeenCalledWith("keydown", expect.any(Function));
    expect(removeSpy).toHaveBeenCalledWith("visibilitychange", expect.any(Function));
    expect(ctx.removeEventListener).toHaveBeenCalledWith("statechange", expect.any(Function));
    expect(ctx.stateChangeListeners.size).toBe(0);

    // Post-dispose events do not attempt to resume
    const resumeCallsAtDispose = ctx.resume.mock.calls.length;
    document.dispatchEvent(new Event("pointerdown"));
    document.dispatchEvent(new Event("visibilitychange"));
    expect(ctx.resume).toHaveBeenCalledTimes(resumeCallsAtDispose);
  });
});

describe("Local custom rule presets & stateless ?preset= deep links", () => {
  let root: HTMLElement;

  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
    window.history.replaceState({}, "", "/");
    resetI18nForTests();
    root = document.createElement("div");
    document.body.appendChild(root);
  });

  afterEach(() => {
    root.remove();
    window.localStorage.clear();
    window.sessionStorage.clear();
    window.history.replaceState({}, "", "/");
    resetI18nForTests();
    vi.restoreAllMocks();
  });

  it("saves, applies, copies a shareable ?preset= link, and deletes presets in #custom-rule-pool-drawer", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    const dispose = mountNamesisApp(root);
    try {
      root.querySelector<HTMLButtonElement>("#btn-create-room")!.click();
      root.querySelector<HTMLButtonElement>("#btn-mode-custom")!.click();

      const drawer = root.querySelector<HTMLElement>("#custom-rule-pool-drawer");
      expect(drawer).not.toBeNull();
      expect(drawer?.hidden).toBe(false);

      // Select Spicy preset (7 rules) and save as "לילה חריף"
      root.querySelector<HTMLButtonElement>("#btn-custom-preset-spicy")!.click();
      const nameInput = root.querySelector<HTMLInputElement>("#inp-custom-preset-name")!;
      nameInput.value = "לילה חריף";
      root.querySelector<HTMLButtonElement>("#btn-save-custom-preset")!.click();

      const savedList = loadRulePresets("IL");
      expect(savedList).toHaveLength(1);
      expect(savedList[0]?.name).toBe("לילה חריף");
      expect(savedList[0]?.ruleIds).toHaveLength(7);

      const chip = root.querySelector<HTMLElement>(`[data-preset-chip-id="${savedList[0]!.id}"]`);
      expect(chip).not.toBeNull();
      expect(chip?.dataset.presetActive).toBe("true");

      // Switch to Classic (10 rules), then click the saved chip to re-apply the 7 Spicy rules
      root.querySelector<HTMLButtonElement>("#btn-custom-preset-classic")!.click();
      expect(
        root.querySelector<HTMLElement>(`[data-preset-chip-id="${savedList[0]!.id}"]`)?.dataset
          .presetActive,
      ).toBe("false");

      root
        .querySelector<HTMLButtonElement>(`[data-preset-apply-id="${savedList[0]!.id}"]`)!
        .click();
      expect(root.querySelector("#custom-pool-count-badge")?.textContent).toContain("7");

      // Copy preset link and verify clipboard payload + copied confirmation pill
      root.querySelector<HTMLButtonElement>("#btn-copy-custom-preset-link")!.click();
      await Promise.resolve();
      await Promise.resolve();

      expect(writeText).toHaveBeenCalledTimes(1);
      const copiedUrl = String(writeText.mock.calls[0]?.[0] ?? "");
      const parsed = extractRulePresetFromUrl(copiedUrl);
      expect(parsed).not.toBeNull();
      expect(parsed?.country).toBe("IL");
      expect(parsed?.name).toBe("לילה חריף");
      expect(parsed?.ruleIds).toHaveLength(7);
      expect(root.querySelector<HTMLElement>("#custom-preset-copied-pill")?.hidden).toBe(false);

      // Delete saved preset
      root
        .querySelector<HTMLButtonElement>(`[data-preset-delete-id="${savedList[0]!.id}"]`)!
        .click();
      expect(loadRulePresets("IL")).toEqual([]);
      expect(root.querySelector("#custom-presets-empty-hint")).not.toBeNull();
    } finally {
      dispose();
    }
  });

  it("imports a valid ?preset= URL on startup, cleans history via replaceState, and supports Save & Host", () => {
    const presetRules = ["short_4", "long_7", "ends_a", "unisex"] as const;
    const shareUrl = buildRulePresetUrl("https://namesis.app/", {
      country: "US",
      ruleIds: [...presetRules],
      name: "Chaos Night",
    })!;
    const search = new URL(shareUrl).search;
    window.history.replaceState({}, "", `/${search}`);

    const dispose = mountNamesisApp(root);
    try {
      // ?preset= cleaned from browser history immediately after import
      expect(window.location.search).toBe("");

      const banner = root.querySelector<HTMLElement>("#home-imported-preset-banner");
      expect(banner).not.toBeNull();
      expect(banner?.dataset.importedPresetCountry).toBe("US");
      expect(banner?.dataset.importedPresetRuleCount).toBe("4");
      expect(banner?.querySelector("#home-imported-preset-heading")?.textContent).toBe(
        "Chaos Night",
      );

      // Save to My Presets persists locally and updates button state
      const saveBtn = root.querySelector<HTMLButtonElement>("#btn-save-imported-preset")!;
      saveBtn.click();
      expect(saveBtn.disabled).toBe(true);
      expect(saveBtn.dataset.presetSaved).toBe("true");
      const saved = loadRulePresets("US");
      expect(saved).toHaveLength(1);
      expect(saved[0]?.name).toBe("Chaos Night");
      expect(saved[0]?.ruleIds).toEqual(["short_4", "long_7", "ends_a", "unisex"]);

      // Host Room with These Rules launches lobby in Custom mode with US country & exact 4 rules checked
      root.querySelector<HTMLButtonElement>("#btn-host-imported-preset")!.click();
      const drawer = root.querySelector<HTMLElement>("#custom-rule-pool-drawer");
      expect(drawer).not.toBeNull();
      expect(drawer?.hidden).toBe(false);
      expect(
        root
          .querySelector<HTMLButtonElement>("#btn-lobby-country-US")
          ?.getAttribute("aria-pressed"),
      ).toBe("true");
      const checkedRules = Array.from(
        drawer!.querySelectorAll<HTMLInputElement>('input[type="checkbox"]:checked'),
      ).map((cb) => cb.dataset.customRuleId);
      expect(checkedRules).toEqual(["short_4", "long_7", "ends_a", "unisex"]);
    } finally {
      dispose();
    }
  });

  it("keeps ?room= precedence over ?preset= and falls back cleanly on invalid ?preset= payloads", () => {
    // 1. ?room= wins over ?preset=
    const shareUrl = buildRulePresetUrl("https://namesis.app/", {
      country: "US",
      ruleIds: ["starts_a", "ends_a"],
      name: "Ignored Pack",
    })!;
    const presetSearch = new URL(shareUrl).search.slice(1);
    window.history.replaceState({}, "", `/?room=K7P2M&${presetSearch}`);

    const disposeRoom = mountNamesisApp(root);
    try {
      expect(root.querySelector("#home-imported-preset-banner")).toBeNull();
      expect(root.querySelector<HTMLInputElement>("#inp-room")?.value).toBe("K7P2M");
    } finally {
      disposeRoom();
    }

    // 2. Malformed / XSS / zero-rule ?preset= falls back cleanly to normal Home screen
    window.history.replaceState({}, "", "/?preset=0&c=US&n=%3Cscript%3Ealert(1)%3C%2Fscript%3E");
    const disposeInvalid = mountNamesisApp(root);
    try {
      expect(root.querySelector("#home-imported-preset-banner")).toBeNull();
      expect(root.querySelector("#btn-create-room")).not.toBeNull();
      expect(loadRulePresets("US")).toEqual([]);
    } finally {
      disposeInvalid();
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
