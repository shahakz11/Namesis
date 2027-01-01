import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as roomEngine from "@/engine/room";
import { resetI18nForTests, setLocale, t } from "@/i18n";
import { isCuratedFriendlyNickname } from "@/i18n/friendlyNicknames";
import { DEFAULT_GAME_SETTINGS, type UiLocale } from "@/types";
import {
  createHostBridgeHarness,
  makePlayer,
  makeRoom,
} from "../../tests/helpers/friendlyNicknamesTestHarness";
import { getActiveAnnouncerElement } from "./announcer";
import { roomEngineLoader } from "./loaders/engineLoaders";
import { createLobbyScreen } from "./screens/lobby";
import { createModerationController } from "./session/moderationController";
import { createInitialSessionState } from "./session/types";

describe("Friendly Nicknames end-to-end flow", () => {
  beforeEach(() => {
    document.body.innerHTML = "";
    window.localStorage.clear();
    resetI18nForTests();
  });

  afterEach(() => {
    document.body.innerHTML = "";
    window.localStorage.clear();
    resetI18nForTests();
    vi.restoreAllMocks();
  });

  it("uses singular, plural, and zero copy for reroll button ARIA and SR announcements in EN and HE (clamping negative counts to 0)", async () => {
    const cases: ReadonlyArray<{
      locale: UiLocale;
      ariaPlural: string;
      ariaOne: string;
      ariaZero: string;
      srPlural: string;
      srOne: string;
      srZero: string;
      srNegative: string;
    }> = [
      {
        locale: "en",
        ariaPlural: "Reroll (2) — 2 spins remaining",
        ariaOne: "Reroll (1) — 1 spin remaining",
        ariaZero: "Reroll (0) — no spins remaining",
        srPlural: "Your nickname changed to Brave Fox. 2 spins remaining",
        srOne: "Your nickname changed to Clever Owl. 1 spin remaining",
        srZero: "Your nickname changed to Swift Hawk. No spins remaining",
        srNegative: "Your nickname changed to Quiet Bear. No spins remaining",
      },
      {
        locale: "he",
        ariaPlural: "הגרל שוב (2) — נותרו 2 הגרלות",
        ariaOne: "הגרל שוב (1) — נותרה הגרלה אחת",
        ariaZero: "הגרל שוב (0) — לא נותרו הגרלות",
        srPlural: "הכינוי שלך עודכן ל־Brave Fox. נותרו 2 הגרלות",
        srOne: "הכינוי שלך עודכן ל־Clever Owl. נותרה הגרלה אחת",
        srZero: "הכינוי שלך עודכן ל־Swift Hawk. לא נותרו הגרלות",
        srNegative: "הכינוי שלך עודכן ל־Quiet Bear. לא נותרו הגרלות",
      },
    ];

    for (const c of cases) {
      await setLocale(c.locale, { persist: false });

      const initialRoom = makeRoom({
        settings: { ...DEFAULT_GAME_SETTINGS, friendlyNicknames: true },
        players: {
          host_FRND1: makePlayer({ id: "host_FRND1", nickname: "Host", isHost: true, ready: true }),
          p_guest: makePlayer({
            id: "p_guest",
            nickname: "Initial Nick",
            nicknameRerollsRemaining: 3,
          }),
        },
      });

      const lobby = createLobbyScreen(
        initialRoom,
        "player",
        "p_guest",
        "ready",
        "https://namesis.app/",
        "Initial Nick",
        {
          onUpdateSettings: vi.fn(),
          onToggleHostPlays: vi.fn(),
          onHostNicknameChange: vi.fn(),
          onAddBot: vi.fn(),
          onKickPlayer: vi.fn(),
          onStartGame: vi.fn(),
          onNotify: vi.fn(),
          onRerollNickname: vi.fn(),
        },
      );
      document.body.replaceChildren(lobby.element);

      // Baseline patch sets lastFriendlySelfNickname without announcing
      lobby.patch(initialRoom, "ready");

      // 2 spins remaining (plural)
      const room2 = makeRoom({
        settings: { ...DEFAULT_GAME_SETTINGS, friendlyNicknames: true },
        players: {
          ...initialRoom.players,
          p_guest: makePlayer({
            id: "p_guest",
            nickname: "Brave Fox",
            nicknameRerollsRemaining: 2,
          }),
        },
      });
      lobby.patch(room2, "ready");
      expect(
        lobby.element.querySelector("#btn-reroll-guest-nickname")?.getAttribute("aria-label"),
      ).toBe(c.ariaPlural);
      expect(getActiveAnnouncerElement()?.textContent).toBe(c.srPlural);

      // 1 spin remaining (singular)
      const room1 = makeRoom({
        settings: { ...DEFAULT_GAME_SETTINGS, friendlyNicknames: true },
        players: {
          ...initialRoom.players,
          p_guest: makePlayer({
            id: "p_guest",
            nickname: "Clever Owl",
            nicknameRerollsRemaining: 1,
          }),
        },
      });
      lobby.patch(room1, "ready");
      expect(
        lobby.element.querySelector("#btn-reroll-guest-nickname")?.getAttribute("aria-label"),
      ).toBe(c.ariaOne);
      expect(getActiveAnnouncerElement()?.textContent).toBe(c.srOne);

      // 0 spins remaining (zero)
      const room0 = makeRoom({
        settings: { ...DEFAULT_GAME_SETTINGS, friendlyNicknames: true },
        players: {
          ...initialRoom.players,
          p_guest: makePlayer({
            id: "p_guest",
            nickname: "Swift Hawk",
            nicknameRerollsRemaining: 0,
          }),
        },
      });
      lobby.patch(room0, "ready");
      expect(
        lobby.element.querySelector("#btn-reroll-guest-nickname")?.getAttribute("aria-label"),
      ).toBe(c.ariaZero);
      expect(getActiveAnnouncerElement()?.textContent).toBe(c.srZero);

      // Negative count clamped to 0
      const roomNeg = makeRoom({
        settings: { ...DEFAULT_GAME_SETTINGS, friendlyNicknames: true },
        players: {
          ...initialRoom.players,
          p_guest: makePlayer({
            id: "p_guest",
            nickname: "Quiet Bear",
            nicknameRerollsRemaining: -2,
          }),
        },
      });
      lobby.patch(roomNeg, "ready");
      expect(
        lobby.element.querySelector("#btn-reroll-guest-nickname")?.getAttribute("aria-label"),
      ).toBe(c.ariaZero);
      expect(getActiveAnnouncerElement()?.textContent).toBe(c.srNegative);

      lobby.dispose?.();
    }
  });

  it("moderationController renamePlayerInRoom and rerollPlayerNicknameInRoom validate, disambiguate, lock, broadcast, and toast", async () => {
    await setLocale("en", { persist: false });
    roomEngineLoader.register(roomEngine);

    const state = createInitialSessionState();
    state.screen = "room";
    state.role = "host";
    state.room = makeRoom({
      players: {
        host_FRND1: makePlayer({ id: "host_FRND1", nickname: "Maya", isHost: true, ready: true }),
        p_fox: makePlayer({ id: "p_fox", nickname: "CosmicFox" }),
        p_bad: makePlayer({ id: "p_bad", nickname: "BadName99" }),
        bot_1: makePlayer({ id: "bot_1", nickname: "BotOne", isBot: true }),
      },
    });
    state.guestUiLocales.set("p_bad", "en");

    const broadcastHostRoom = vi.fn();
    const patchLobby = vi.fn();
    const patchActiveRoomView = vi.fn();
    const showToast = vi.fn();
    state.mountedView = {
      key: "lobby",
      screen: "room",
      phase: "lobby",
      round: 0,
      lobby: { patch: patchLobby } as never,
    };

    const moderation = createModerationController({
      state,
      dom: {
        screenMount: document.createElement("div"),
        modalRoot: document.createElement("div"),
        headerBlockedPlayersBtn: document.createElement("button"),
        headerBlockedPlayersLabel: document.createElement("span"),
      },
      services: {
        toastController: {
          showToast,
          syncBottomOffset: vi.fn(),
          getActiveTag: () => null,
          dismiss: vi.fn(),
        } as never,
        publicBaseUrl: "https://example.test",
        isDisposed: () => false,
        getActiveUiLocale: () => "en",
      },
      profile: { updateUrlRoomParam: vi.fn() },
      chrome: { syncHeaderChrome: vi.fn(), syncHeaderStatusStrip: vi.fn() },
      modals: {
        openDeferredModal: vi.fn(),
        getActiveModal: () => null,
        setActiveModal: vi.fn(),
        clearActiveModalState: vi.fn(),
      },
      getEffectiveRoomPeerStatus: () => "ready",
      broadcastHostRoom,
      patchActiveRoomView,
      syncRoomHeaderChrome: vi.fn(),
      deletePendingBotGuess: vi.fn(),
      stopResultsAutoAdvanceIfIneligible: () => false,
      getResultsAutoAdvancePauseReason: () => null,
      clearResultsAutoAdvanceKickPauseReason: vi.fn(),
      maybeAdvanceInputRound: vi.fn(),
    });

    // Ignores host, bots, and short names (< 2 trimmed chars)
    moderation.renamePlayerInRoom("host_FRND1", "NewHost");
    moderation.renamePlayerInRoom("bot_1", "NewBot");
    moderation.renamePlayerInRoom("p_bad", " x ");
    expect(broadcastHostRoom).not.toHaveBeenCalled();
    expect(state.room.players.p_bad?.nickname).toBe("BadName99");

    // Disambiguates colliding custom name, sets nicknameLockedByHost, broadcasts with immediateStorage, patches & toasts
    moderation.renamePlayerInRoom("p_bad", "  CosmicFox  ");
    expect(state.room.players.p_bad?.nickname).toBe("CosmicFox 2");
    expect(state.room.players.p_bad?.nicknameLockedByHost).toBe(true);
    expect(broadcastHostRoom).toHaveBeenCalledWith({ immediateStorage: true });
    expect(patchLobby).toHaveBeenCalledTimes(1);
    expect(showToast).toHaveBeenCalledWith(t("lobby.hostRenameToast", { nickname: "CosmicFox 2" }));

    // Caps custom names at 18 chars
    moderation.renamePlayerInRoom("p_bad", "VeryLongNicknameExceedingLimit");
    expect(state.room.players.p_bad?.nickname.length).toBeLessThanOrEqual(18);

    // Safe-name reroll picks a curated friendly nickname, locks, broadcasts, patches & toasts
    const beforeSafe = state.room.players.p_bad?.nickname;
    moderation.rerollPlayerNicknameInRoom("p_bad");
    const afterSafe = state.room.players.p_bad?.nickname ?? "";
    expect(afterSafe).not.toBe(beforeSafe);
    expect(isCuratedFriendlyNickname(afterSafe, "en")).toBe(true);
    expect(state.room.players.p_bad?.nicknameLockedByHost).toBe(true);
    expect(showToast).toHaveBeenLastCalledWith(
      t("lobby.hostSafeNameToast", { nickname: afterSafe }),
    );

    // Rejects edits outside lobby phase
    state.room.phase = "input";
    const callsBefore = broadcastHostRoom.mock.calls.length;
    moderation.renamePlayerInRoom("p_fox", "BlockedPhase");
    moderation.rerollPlayerNicknameInRoom("p_fox");
    expect(broadcastHostRoom.mock.calls.length).toBe(callsBefore);
  });

  it("hostTransportBridge rejects onClientUpdateNickname when player is locked by host", async () => {
    await setLocale("en", { persist: false });
    const room = makeRoom({
      players: {
        host_FRND1: makePlayer({ id: "host_FRND1", nickname: "Maya", isHost: true, ready: true }),
        p_locked: makePlayer({
          id: "p_locked",
          nickname: "SafeFox",
          nicknameLockedByHost: true,
        }),
      },
    });
    const harness = createHostBridgeHarness(room, "en");
    harness.callbacks.onClientUpdateNickname?.("p_locked", "SneakyEdit");
    expect(room.players.p_locked?.nickname).toBe("SafeFox");
    expect(harness.ctx.broadcastHostRoom).not.toHaveBeenCalled();
  });

  it("lobby roster supports inline host rename, safe-name reroll, mutual exclusivity, focus preservation, and auto-close", async () => {
    await setLocale("en", { persist: false });
    const room = makeRoom({
      players: {
        host_FRND1: makePlayer({ id: "host_FRND1", nickname: "Maya", isHost: true, ready: true }),
        p_fox: makePlayer({ id: "p_fox", nickname: "CosmicFox" }),
        p_bad: makePlayer({ id: "p_bad", nickname: "BadName99" }),
        bot_1: makePlayer({ id: "bot_1", nickname: "BotOne", isBot: true }),
      },
    });

    const onRenamePlayer = vi.fn();
    const onRerollPlayerNickname = vi.fn();
    const lobby = createLobbyScreen(
      room,
      "host",
      "host_FRND1",
      "ready",
      "https://namesis.app/",
      "Maya",
      {
        onUpdateSettings: vi.fn(),
        onToggleHostPlays: vi.fn(),
        onHostNicknameChange: vi.fn(),
        onAddBot: vi.fn(),
        onKickPlayer: vi.fn(),
        onRenamePlayer,
        onRerollPlayerNickname,
        onTransferHost: vi.fn(),
        onStartGame: vi.fn(),
        onNotify: vi.fn(),
      },
      { locale: "en", relayFailoverActive: true },
    );
    document.body.appendChild(lobby.element);

    // Compact 44px rename button appears only on non-host human rows
    expect(lobby.element.querySelector('[data-host-rename-player-id="host_FRND1"]')).toBeNull();
    expect(lobby.element.querySelector('[data-host-rename-player-id="bot_1"]')).toBeNull();
    const badRenameBtn = lobby.element.querySelector<HTMLButtonElement>(
      '[data-host-rename-player-id="p_bad"]',
    );
    expect(badRenameBtn).not.toBeNull();
    expect(badRenameBtn?.className).toContain("min-h-[44px]");
    expect(badRenameBtn?.className).toContain("min-w-[44px]");

    // Clicking rename opens inline editor, focuses input, and hides kick/transfer buttons on that row
    badRenameBtn?.click();
    const input = lobby.element.querySelector<HTMLInputElement>("#inp-host-rename-player");
    expect(input).not.toBeNull();
    expect(input?.value).toBe("BadName99");
    expect(document.activeElement).toBe(input);
    const badRow = lobby.element.querySelector('[data-lobby-player-id="p_bad"]');
    expect(badRow?.querySelector('[data-kick-btn="true"]')).toBeNull();
    expect(badRow?.querySelector('[data-transfer-host-btn="true"]')).toBeNull();

    // Preserves focus and selection when another player joins while editing
    if (input) {
      input.value = "Sunny";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.setSelectionRange(2, 5);
    }
    const roomWithExtra = makeRoom({
      players: {
        ...room.players,
        p_new: makePlayer({ id: "p_new", nickname: "NewGuest" }),
      },
    });
    lobby.patch(roomWithExtra, "ready");
    const restoredInput = lobby.element.querySelector<HTMLInputElement>("#inp-host-rename-player");
    expect(restoredInput).not.toBeNull();
    expect(restoredInput?.value).toBe("Sunny");
    expect(document.activeElement).toBe(restoredInput);
    expect(restoredInput?.selectionStart).toBe(2);
    expect(restoredInput?.selectionEnd).toBe(5);

    // Rejects < 2 trimmed chars and keeps focus on input
    if (restoredInput) {
      restoredInput.value = " a ";
      restoredInput.dispatchEvent(new Event("input", { bubbles: true }));
    }
    lobby.element.querySelector<HTMLButtonElement>('[data-host-rename-save-btn="true"]')?.click();
    expect(onRenamePlayer).not.toHaveBeenCalled();
    expect(lobby.element.querySelector("#host-rename-error")?.hasAttribute("hidden")).toBe(false);
    expect(document.activeElement).toBe(
      lobby.element.querySelector<HTMLInputElement>("#inp-host-rename-player"),
    );

    // Valid Save calls onRenamePlayer, closes editor, and restores focus to row's rename button
    const errorInput = lobby.element.querySelector<HTMLInputElement>("#inp-host-rename-player");
    if (errorInput) {
      errorInput.value = "SunnyFox";
      errorInput.dispatchEvent(new Event("input", { bubbles: true }));
    }
    lobby.element.querySelector<HTMLButtonElement>('[data-host-rename-save-btn="true"]')?.click();
    expect(onRenamePlayer).toHaveBeenCalledWith("p_bad", "SunnyFox");
    expect(lobby.element.querySelector("#inp-host-rename-player")).toBeNull();
    expect(document.activeElement).toBe(
      lobby.element.querySelector<HTMLButtonElement>('[data-host-rename-player-id="p_bad"]'),
    );

    // Reopen and tap Safe name button
    lobby.element.querySelector<HTMLButtonElement>('[data-host-rename-player-id="p_bad"]')?.click();
    lobby.element.querySelector<HTMLButtonElement>('[data-host-safe-name-btn="true"]')?.click();
    expect(onRerollPlayerNickname).toHaveBeenCalledWith("p_bad");
    expect(lobby.element.querySelector("#inp-host-rename-player")).toBeNull();
    expect(document.activeElement).toBe(
      lobby.element.querySelector<HTMLButtonElement>('[data-host-rename-player-id="p_bad"]'),
    );

    // Mutual exclusivity: arming host transfer on another row closes open rename editor
    lobby.element.querySelector<HTMLButtonElement>('[data-host-rename-player-id="p_bad"]')?.click();
    expect(lobby.element.querySelector("#inp-host-rename-player")).not.toBeNull();
    lobby.element
      .querySelector<HTMLButtonElement>('[data-transfer-host-player-id="p_fox"]')
      ?.click();
    expect(lobby.element.querySelector("#inp-host-rename-player")).toBeNull();
    expect(
      lobby.element
        .querySelector('[data-lobby-player-id="p_fox"]')
        ?.getAttribute("data-transfer-armed"),
    ).toBe("true");
    // Rename button hidden on transfer-armed row
    expect(lobby.element.querySelector('[data-host-rename-player-id="p_fox"]')).toBeNull();

    // Auto-closes inline editor when player disconnects
    lobby.element.querySelector<HTMLButtonElement>('[data-host-rename-player-id="p_bad"]')?.click();
    expect(lobby.element.querySelector("#inp-host-rename-player")).not.toBeNull();
    const roomDisconnected = makeRoom({
      players: {
        ...room.players,
        p_bad: makePlayer({ id: "p_bad", nickname: "BadName99", connected: false }),
      },
    });
    lobby.patch(roomDisconnected, "ready");
    expect(lobby.element.querySelector("#inp-host-rename-player")).toBeNull();

    // Auto-closes inline editor when room exits lobby phase
    lobby.patch(room, "ready");
    lobby.element.querySelector<HTMLButtonElement>('[data-host-rename-player-id="p_bad"]')?.click();
    expect(lobby.element.querySelector("#inp-host-rename-player")).not.toBeNull();
    lobby.patch({ ...room, phase: "input" }, "ready");
    expect(lobby.element.querySelector("#inp-host-rename-player")).toBeNull();

    lobby.dispose?.();
    lobby.element.remove();
  });

  it("hides guest self-edit nickname button when nicknameLockedByHost is true", async () => {
    await setLocale("en", { persist: false });
    const unlockedRoom = makeRoom({
      players: {
        host_FRND1: makePlayer({ id: "host_FRND1", nickname: "Maya", isHost: true, ready: true }),
        p_guest: makePlayer({ id: "p_guest", nickname: "Alex" }),
      },
    });

    const lobby = createLobbyScreen(
      unlockedRoom,
      "player",
      "p_guest",
      "ready",
      "https://namesis.app/",
      "Alex",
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
      { locale: "en" },
    );
    document.body.appendChild(lobby.element);

    expect(lobby.element.querySelector("#btn-edit-guest-nickname")).not.toBeNull();

    // Open guest editor, then host locks nickname -> editor closes and button is hidden
    lobby.element.querySelector<HTMLButtonElement>("#btn-edit-guest-nickname")?.click();
    expect(lobby.element.querySelector("#inp-guest-nick")).not.toBeNull();

    const lockedRoom = makeRoom({
      players: {
        host_FRND1: makePlayer({ id: "host_FRND1", nickname: "Maya", isHost: true, ready: true }),
        p_guest: makePlayer({
          id: "p_guest",
          nickname: "SafeFox",
          nicknameLockedByHost: true,
        }),
      },
    });
    lobby.patch(lockedRoom, "ready");
    expect(lobby.element.querySelector("#inp-guest-nick")).toBeNull();
    expect(lobby.element.querySelector("#btn-edit-guest-nickname")).toBeNull();

    lobby.dispose?.();
    lobby.element.remove();
  });
});
