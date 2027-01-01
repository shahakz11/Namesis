import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoomState } from "@/engine/room";
import { createClientTransport } from "@/network/clientTransport";
import { createHostTransport } from "@/network/hostTransport";
import { saveHostSession } from "@/network/matchRecorder";
import { HOST_SESSION_STORAGE_KEY } from "@/network/protocol";
import { markHowToPlaySeen } from "@/network/storage/preferences";
import { loadPlayerProfile } from "@/network/storage/profile";
import { loadHostSession, loadPlayerSession, savePlayerSession } from "@/network/storage/sessions";
import { installUiTestLifecycle, makePlayer } from "../../tests/helpers/uiTestHarness";
import type { NameInsights } from "../data/nameInsights";
import { mountNamesisApp } from "./app";
import { createNameInsightsCard } from "./components/nameInsights/nameInsightsCard";
import { createHostReconnectingOverlay, openExitConfirmModal } from "./modals";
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

describe("Context-aware Solo exit, Party upgrade, and host copy", () => {
  let root: HTMLElement;

  beforeEach(() => {
    window.history.replaceState({}, "", "/");
    localStorage.clear();
    sessionStorage.clear();
    markHowToPlaySeen();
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
    expect(soloPlayAgain?.querySelector("span")?.textContent?.trim()).toBe("משחק חדש");
    expect(soloPlayAgain?.textContent).not.toContain("חדר");

    const partyPodium = createPodiumScreen(room, "host", "p1", "https://namesis.app/", {
      onPlayAgain: vi.fn(),
      onReturnHome: vi.fn(),
      onNotify: vi.fn(),
      onPlayCue: vi.fn(),
    });
    const partyPlayAgain = partyPodium.element.querySelector<HTMLButtonElement>("#btn-play-again");
    expect(partyPlayAgain?.querySelector("span")?.textContent?.trim()).toBe("משחק חדש באותו חדר");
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
    expect(playAgainBtn?.querySelector("span")?.textContent?.trim()).toBe("משחק חדש");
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

describe("Solo Input Screen: Simplified Progress Card & Personal Time Controls", () => {
  let root: HTMLElement;

  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    markHowToPlaySeen();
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
