import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoomState } from "@/engine/room";
import { t } from "@/i18n";
import { createHostTransport } from "@/network/hostTransport";
import { AVATAR_COLORS, AVATAR_EMOJIS, type RoomState } from "@/types";
import { installUiTestLifecycle, makePlayer } from "../../tests/helpers/uiTestHarness";
import { mountNamesisApp } from "./app";
import { createAvatarPicker } from "./components/avatarPicker";
import {
  createKickConfirmationController,
  createKickPlayerButton,
  createStandingsKickControls,
  getStandingsKickSignature,
  reconcileStandingsKickRender,
} from "./components/kickPlayerButton";
import {
  getNonValidStatusBadge,
  getRarityTierBadge,
  RARITY_TIER_META,
} from "./components/roundBadges";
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
      '#player-list button[data-kick-btn="true"][aria-label*="יוסי"]',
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
    expect(RARITY_TIER_META.legendary.label).toBe("אגדי");
    expect(RARITY_TIER_META.legendary.glyph).toBe("💎");
    expect(RARITY_TIER_META.legendary.badgeClass).toContain("border-violet-400/55");
    expect(RARITY_TIER_META.legendary.barClass).toContain("from-amber-300");

    const defaultLegendary = getRarityTierBadge("legendary");
    expect(defaultLegendary).toEqual({
      text: "אגדי",
      glyph: "💎",
      iconPosition: "trailing",
      className: "border-violet-400/55 bg-violet-500/20 text-violet-200",
    });

    const podiumLegendary = getRarityTierBadge("legendary", {
      legendaryBorderClass: "border-violet-400/50",
    });
    expect(podiumLegendary).toEqual({
      text: "אגדי",
      glyph: "💎",
      iconPosition: "trailing",
      className: "border-violet-400/50 bg-violet-500/20 text-violet-200",
    });

    const nonLegendary = getRarityTierBadge("rare", {
      legendaryBorderClass: "border-violet-400/50",
    });
    expect(nonLegendary).toEqual({
      text: "נדיר",
      glyph: "🌟",
      iconPosition: "trailing",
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
      text: "כפילות",
      glyph: "💥",
      iconPosition: "leading",
      className: "border-pink-400/45 bg-pink-500/15 text-pink-200",
    });
    expect(
      getNonValidStatusBadge("duplicate", {
        duplicate: {
          text: "כפילות",
          iconPosition: "trailing",
          className: "border-rose-400/45 bg-rose-500/20 text-rose-200",
        },
      }),
    ).toEqual({
      text: "כפילות",
      glyph: "💥",
      iconPosition: "trailing",
      className: "border-rose-400/45 bg-rose-500/20 text-rose-200",
    });
  });
});
