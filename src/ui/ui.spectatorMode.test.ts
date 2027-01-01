import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoomState } from "@/engine/room";
import { t } from "@/i18n";
import { createClientTransport } from "@/network/clientTransport";
import { createHostTransport } from "@/network/hostTransport";
import { loadPlayerSession } from "@/network/storage/sessions";
import { installUiTestLifecycle, makePlayer } from "../../tests/helpers/uiTestHarness";
import { mountNamesisApp, SEAT_CLAIM_TIMEOUT_MS } from "./app";
import { createHomeScreen } from "./screens/home";
import { createInputScreen } from "./screens/input";
import { createLobbyScreen } from "./screens/lobby";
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

      // Countdown phase rejects claim with CLAIM_SEAT_REJECTED
      root.querySelector<HTMLButtonElement>("#btn-start-game")!.click();
      const nonLobbyRes = capturedHostCallbacks!.onClientClaimSeat?.("spec_full", "צופה מלא");
      expect(nonLobbyRes).toMatchObject({ accepted: false, reasonCode: "CLAIM_SEAT_REJECTED" });
      expect(nonLobbyRes?.reason).toContain("לא ניתן לתפוס מושב כרגע");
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
