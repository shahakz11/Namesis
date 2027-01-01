import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoomState } from "@/engine/room";
import { createClientTransport } from "@/network/clientTransport";
import { createHostTransport } from "@/network/hostTransport";
import { PLAYER_AVATAR_STORAGE_KEY } from "@/network/protocol";
import { loadPlayerAvatar, savePlayerAvatar } from "@/network/storage/profile";
import { REACTION_EMOJIS } from "@/types";
import {
  assertButtonAriaLabelsMatchVisibleText,
  installUiTestLifecycle,
  makePlayer,
} from "../../tests/helpers/uiTestHarness";
import { getActiveAnnouncerElement, mountAnnouncerScope } from "./announcer";
import { mountNamesisApp } from "./app";
import { formatAvatarTriggerLabel } from "./components/avatarPicker";
import {
  createReactionOverlay,
  MAX_CONCURRENT_REACTION_NODES,
  REACTION_ANNOUNCE_THROTTLE_MS,
  REACTION_LABELS,
} from "./components/reactions";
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
    const randomBtn = root.querySelector<HTMLButtonElement>("#btn-home-avatar-random");
    const drawer = root.querySelector<HTMLElement>("#home-avatar-picker")!;

    expect(toggleBtn.className).toContain("min-h-[48px]");
    expect(toggleBtn.querySelector('[data-avatar-edit-cue="true"]')).not.toBeNull();
    expect(randomBtn).toBeNull();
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
    const soloRandom = root.querySelector<HTMLButtonElement>("#btn-solo-avatar-random");
    expect(soloToggle).not.toBeNull();
    expect(soloToggle.querySelector('[data-avatar-edit-cue="true"]')).not.toBeNull();
    expect(soloRandom).toBeNull();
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
