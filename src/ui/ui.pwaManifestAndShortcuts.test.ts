import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as botsModule from "@/engine/bots";
import { getDailyDateKey, getDailyPuzzleNumber } from "@/engine/dailyDate";
import { createRoomState } from "@/engine/room";
import { formatRankOrdinal, resetI18nForTests, setLocale, t } from "@/i18n";
import { createHostTransport } from "@/network/hostTransport";
import { recordDailyChallengeResult } from "@/network/matchRecorder";
import { HOST_SETTINGS_STORAGE_KEY } from "@/network/protocol";
import {
  clearHostSettings,
  loadHostSettings,
  saveHostSettings,
} from "@/network/storage/hostSettings";
import { clearHostSession } from "@/network/storage/sessions";
import type { RoomState } from "@/types";
import { installUiTestLifecycle, makePlayer } from "../../tests/helpers/uiTestHarness";
import { getActiveAnnouncerElement, mountAnnouncerScope } from "./announcer";
import { mountNamesisApp } from "./app";
import { createLobbyScreen } from "./screens/lobby";
import { createPodiumScreen } from "./screens/podium";
import { createResultsScreen } from "./screens/results";
import { createToastController } from "./shell/toastController";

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
      expect(dispose.hasActiveUnpersistedSession()).toBe(false);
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
    expect(soloNick.classList.contains("namesis-input")).toBe(true);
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

  it("createToastController isolates actionable toasts from routine informational toasts and preserves persistAcrossNav across multiple unmounts", () => {
    vi.useFakeTimers();
    const root = document.createElement("div");
    const main = document.createElement("main");
    const triggerBtn = document.createElement("button");
    triggerBtn.type = "button";
    triggerBtn.textContent = "פעולה";
    main.appendChild(triggerBtn);
    const modalRoot = document.createElement("div");
    const controller = createToastController(root, modalRoot);
    root.append(main, controller.element, modalRoot);
    document.body.appendChild(root);

    try {
      const toastEl = root.querySelector<HTMLDivElement>("#toast-banner")!;
      toastEl.style.display = "flex";
      const onAction = vi.fn();
      const onDismiss = vi.fn();

      triggerBtn.focus();
      controller.showToast("תומר הוסר/ה מהחדר", {
        persistAcrossNav: true,
        tag: "kick-unblock:p_tomer",
        onDismiss,
        action: {
          label: "בטל חסימה",
          ariaLabel: "בטל חסימה ל-תומר",
          onClick: onAction,
        },
      });

      const actionBtn = toastEl.querySelector<HTMLButtonElement>('[data-toast-action="true"]')!;
      expect(actionBtn).not.toBeNull();
      actionBtn.focus();
      expect(document.activeElement).toBe(actionBtn);

      // Routine informational toast must NOT overwrite or dismiss the actionable toast
      controller.showToast("קוד החדר הועתק!");
      expect(toastEl.querySelector('[data-toast-slot="info"]')?.textContent).toBe(
        "קוד החדר הועתק!",
      );
      expect(toastEl.querySelector<HTMLButtonElement>('[data-toast-action="true"]')).toBe(
        actionBtn,
      );
      expect(document.activeElement).toBe(actionBtn);
      expect(controller.getActiveTag()).toBe("kick-unblock:p_tomer");

      // Multiple screen unmounts dismiss the non-persistent info toast but keep the actionable toast alive
      controller.handleScreenUnmount();
      expect(toastEl.querySelector<HTMLElement>('[data-toast-slot="info"]')?.hidden).toBe(true);
      expect(toastEl.querySelector<HTMLElement>('[data-toast-slot="action"]')?.hidden).toBe(false);
      expect(controller.element.hidden).toBe(false);
      expect(toastEl.classList.contains("opacity-100")).toBe(true);

      controller.handleScreenUnmount();
      expect(toastEl.querySelector<HTMLElement>('[data-toast-slot="action"]')?.hidden).toBe(false);

      // Routine toast auto-dismisses after 3,200ms + 200ms without hiding the actionable toast
      controller.showToast("החדר נעול");
      expect(toastEl.querySelector<HTMLElement>('[data-toast-slot="info"]')?.hidden).toBe(false);
      vi.advanceTimersByTime(3_400);
      expect(toastEl.querySelector<HTMLElement>('[data-toast-slot="info"]')?.hidden).toBe(true);
      expect(toastEl.querySelector<HTMLElement>('[data-toast-slot="action"]')?.hidden).toBe(false);
      expect(controller.element.hidden).toBe(false);

      // Escape dismisses ONLY the actionable toast and restores focus back to triggerBtn
      actionBtn.focus();
      document.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
      expect(onDismiss).toHaveBeenCalledTimes(1);
      expect(controller.element.hidden).toBe(true);
      expect(document.activeElement).toBe(triggerBtn);
    } finally {
      controller.dispose();
      root.remove();
      vi.useRealTimers();
    }
  });

  it("persists kick Unblock toast across input -> results transitions and routine toasts, and exposes host-only mid-match blocked-players sheet", async () => {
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
      expect(hostCallbacks.onClientJoin("p_maya", "מאיה", false).accepted).toBe(true);
      expect(hostCallbacks.onClientJoin("p_tomer", "תומר", false).accepted).toBe(true);
      expect(hostCallbacks.onClientJoin("p_amit", "עמית", false).accepted).toBe(true);

      // Header blocked-players trigger is hidden in Lobby and when 0 players are blocked
      const headerBlockedBtn = root.querySelector<HTMLButtonElement>(
        "#btn-header-blocked-players",
      )!;
      expect(headerBlockedBtn).not.toBeNull();
      expect(headerBlockedBtn.hidden).toBe(true);

      // Start match (1 round so results can transition directly to podium later)
      const oneRoundRadio = root.querySelector<HTMLInputElement>(
        'input[name="lobby-rounds"][value="1"]',
      );
      if (oneRoundRadio) {
        oneRoundRadio.checked = true;
        oneRoundRadio.dispatchEvent(new Event("change", { bubbles: true }));
      }
      root.querySelector<HTMLButtonElement>("#btn-start-game")!.click();
      await vi.advanceTimersByTimeAsync(3_500); // finish countdown -> enter input

      // Maya and Amit submit valid names; Tomer is the ONLY remaining unsubmitted player
      hostCallbacks.onClientSubmit("p_maya", 1, "דניאל");
      hostCallbacks.onClientSubmit("p_amit", 1, "נועה");

      // Host kicks Tomer during input -> advances to results while keeping Unblock toast visible
      root.querySelector<HTMLButtonElement>('[data-kick-player-id="p_tomer"]')!.click();
      root.querySelector<HTMLButtonElement>('[data-confirm-kick-player-id="p_tomer"]')!.click();
      await vi.advanceTimersByTimeAsync(200); // let async finalizeRound() mount Results screen

      // We are now on Results screen
      expect(root.querySelector("#btn-next-round")).not.toBeNull();
      const unblockToastBtn = root.querySelector<HTMLButtonElement>(
        '#toast-banner button[data-toast-action="true"]',
      )!;
      expect(unblockToastBtn).not.toBeNull();
      expect(unblockToastBtn.textContent).toBe("בטל חסימה");

      // Header mid-match blocked-players trigger is now visible to host with count (1)
      expect(headerBlockedBtn.hidden).toBe(false);
      expect(headerBlockedBtn.textContent).toContain("חסומים (1)");
      expect(headerBlockedBtn.getAttribute("aria-label")).toContain("חסומים (1)");

      // Triggering routine toasts (mute + room lock) does NOT remove the Unblock toast button
      root.querySelector<HTMLButtonElement>("#btn-audio-mute-all")!.click();
      expect(root.querySelector('#toast-banner [data-toast-slot="info"]')?.textContent).toContain(
        "הצלילים הושתקו",
      );
      expect(
        root.querySelector<HTMLButtonElement>('#toast-banner button[data-toast-action="true"]'),
      ).toBe(unblockToastBtn);

      root.querySelector<HTMLButtonElement>("#btn-header-room-lock")!.click();
      expect(root.querySelector('#toast-banner [data-toast-slot="info"]')?.textContent).toContain(
        "החדר ננעל",
      );
      expect(
        root.querySelector<HTMLButtonElement>('#toast-banner button[data-toast-action="true"]'),
      ).toBe(unblockToastBtn);

      // Dismiss the Unblock toast via close button -> host can still recover via mid-match sheet
      root
        .querySelector<HTMLButtonElement>('#toast-banner button[data-toast-dismiss="true"]')!
        .click();
      expect(
        root.querySelector<HTMLButtonElement>('#toast-banner button[data-toast-action="true"]'),
      ).toBeNull();
      expect(headerBlockedBtn.hidden).toBe(false);

      // Open mid-match blocked-players sheet from header button
      headerBlockedBtn.focus();
      headerBlockedBtn.click();
      const sheet = root.querySelector<HTMLDialogElement>("#modal-blocked-players")!;
      expect(sheet).not.toBeNull();
      expect(sheet.textContent).toContain("תומר");

      // Escape dismisses the sheet and restores focus to headerBlockedBtn
      const cancelEv = new Event("cancel", { cancelable: true });
      sheet.dispatchEvent(cancelEv);
      expect(root.querySelector("#modal-blocked-players")).toBeNull();
      expect(document.activeElement).toBe(headerBlockedBtn);

      // Re-open sheet and unblock Tomer -> removes from blockedPlayers, closes sheet, hides trigger
      headerBlockedBtn.click();
      const reopenedSheet = root.querySelector<HTMLDialogElement>("#modal-blocked-players")!;
      const unblockBtnInSheet = reopenedSheet.querySelector<HTMLButtonElement>(
        'button[data-unblock-player-id="p_tomer"]',
      )!;
      expect(unblockBtnInSheet).not.toBeNull();
      expect(unblockBtnInSheet.className).toContain("min-h-[44px]");
      unblockBtnInSheet.click();

      expect(root.querySelector("#modal-blocked-players")).toBeNull();
      expect(headerBlockedBtn.hidden).toBe(true);
      expect(root.querySelector("#toast-banner")?.textContent).toContain("שוחרר/ה מחסימה");

      // Unlock room so Tomer can rejoin
      root.querySelector<HTMLButtonElement>("#btn-header-room-lock")!.click();
      expect(hostCallbacks.onClientJoin("p_tomer_rejoin", "תומר", false).accepted).toBe(true);

      // Kick Tomer during Results -> advance to Podium -> trigger stays visible on Podium & expires on TTL
      root.querySelector<HTMLButtonElement>('[data-kick-player-id="p_tomer_rejoin"]')!.click();
      root
        .querySelector<HTMLButtonElement>('[data-confirm-kick-player-id="p_tomer_rejoin"]')!
        .click();
      expect(headerBlockedBtn.hidden).toBe(false);

      const podiumBtn = root.querySelector<HTMLButtonElement>(
        "#btn-next-round, #results-podium-btn",
      );
      if (podiumBtn) {
        podiumBtn.click();
      }
      // Unblock toast and header trigger both survive transition to Podium
      expect(
        root.querySelector<HTMLButtonElement>('#toast-banner button[data-toast-action="true"]'),
      ).not.toBeNull();
      expect(headerBlockedBtn.hidden).toBe(false);

      // Advancing past 5-minute block TTL auto-hides the header trigger and clears the stale Unblock toast
      vi.advanceTimersByTime(5 * 60 * 1000 + 200);
      expect(headerBlockedBtn.hidden).toBe(true);
      expect(
        root.querySelector<HTMLButtonElement>('#toast-banner button[data-toast-action="true"]'),
      ).toBeNull();

      dispose();
    } finally {
      root.remove();
      window.history.replaceState({}, "", "/");
      localStorage.clear();
      sessionStorage.clear();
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
      expect(readyBtn?.textContent).toBe("מוכן למשחק חוזר!");
      expect(readyBtn?.querySelector('svg[aria-hidden="true"]')).not.toBeNull();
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
