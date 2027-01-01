import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoomState } from "@/engine/room";
import { resetI18nForTests, setLocale } from "@/i18n";
import { loadHostSession } from "@/network/storage/sessions";
import type { Player, RoomState, RoundResult } from "@/types";
import { mountNamesisApp } from "./app";
import { createCountdownScreen } from "./screens/countdown";
import { createInputScreen } from "./screens/input";
import { createLobbyScreen } from "./screens/lobby";
import { createResultsScreen } from "./screens/results";
import { clearShadowGuess, saveShadowGuess } from "./shadowGuessStore";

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

vi.mock("peerjs", () => ({
  default: class MockPeer {
    readonly id: string;
    destroyed = false;
    disconnected = false;
    constructor(idOrOptions?: string | Record<string, unknown>) {
      this.id = typeof idOrOptions === "string" ? idOrOptions : "mock-peer";
    }
    on(): this {
      return this;
    }
    connect() {
      return {
        open: false,
        send: vi.fn(),
        close: vi.fn(),
        on: vi.fn(),
      };
    }
    reconnect(): void {}
    destroy(): void {
      this.destroyed = true;
    }
  },
}));

class MockBroadcastChannel {
  static channels = new Map<string, Set<MockBroadcastChannel>>();
  readonly name: string;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  constructor(name: string) {
    this.name = name;
    const set = MockBroadcastChannel.channels.get(name) ?? new Set();
    set.add(this);
    MockBroadcastChannel.channels.set(name, set);
  }
  postMessage(data: unknown): void {
    const peers = MockBroadcastChannel.channels.get(this.name);
    if (!peers) return;
    for (const peer of peers) {
      if (peer !== this && peer.onmessage) {
        peer.onmessage({ data: structuredClone(data) } as MessageEvent);
      }
    }
  }
  close(): void {
    MockBroadcastChannel.channels.get(this.name)?.delete(this);
  }
  static reset(): void {
    MockBroadcastChannel.channels.clear();
  }
}

function makePlayer(overrides: Partial<Player> = {}): Player {
  return {
    id: overrides.id ?? "p1",
    nickname: overrides.nickname ?? "Maya",
    score: overrides.score ?? 100,
    isBot: overrides.isBot ?? false,
    isHost: overrides.isHost ?? false,
    connected: overrides.connected ?? true,
    joinedMidRound: overrides.joinedMidRound ?? false,
    streak: overrides.streak ?? 0,
    validRounds: overrides.validRounds ?? 1,
    firstPlaceCount: overrides.firstPlaceCount ?? 0,
    bestRarityCount: overrides.bestRarityCount ?? null,
    ...overrides,
  };
}

function makeRoom(overrides: Partial<RoomState> = {}): RoomState {
  const room = createRoomState("FIN2X", {
    country: "IL",
    roundsCount: 5,
    roundDurationSec: 30,
    finalRoundMultiplier: true,
    ...overrides.settings,
  });
  room.players = overrides.players ?? {
    p1: makePlayer({ id: "p1", nickname: "Maya", isHost: true, score: 340 }),
    p2: makePlayer({ id: "p2", nickname: "Noam", score: 300, streak: 2 }),
    p3: makePlayer({ id: "p3", nickname: "Tamar", score: 180 }),
  };
  return {
    ...room,
    ...overrides,
    settings: {
      ...room.settings,
      ...overrides.settings,
    },
  };
}

describe("Final Round 2× Double Points UI", () => {
  beforeEach(() => {
    resetI18nForTests();
    clearShadowGuess();
    localStorage.clear();
    sessionStorage.clear();
    history.replaceState({}, "", "/");
    MockBroadcastChannel.reset();
  });

  afterEach(() => {
    clearShadowGuess();
    localStorage.clear();
    sessionStorage.clear();
    MockBroadcastChannel.reset();
    vi.unstubAllGlobals();
    resetI18nForTests();
  });

  it("renders host Final Round 2× switch in lobby, updates settings, and reflects state in guest summary badge", async () => {
    await setLocale("en");
    const room = makeRoom({ phase: "lobby" });
    const onUpdateSettings = vi.fn((patch: Partial<RoomState["settings"]>) => {
      room.settings = { ...room.settings, ...patch };
    });

    const hostLobby = createLobbyScreen(
      room,
      "host",
      "p1",
      "ready",
      "https://namesis.app/",
      "Maya",
      {
        onUpdateSettings,
        onToggleHostPlays: vi.fn(),
        onHostNicknameChange: vi.fn(),
        onAddBot: vi.fn(),
        onKickPlayer: vi.fn(),
        onStartGame: vi.fn(),
        onNotify: vi.fn(),
        onReconnect: vi.fn(),
      },
      { locale: "en" },
    );

    const toggleBtn = hostLobby.element.querySelector<HTMLButtonElement>(
      "#btn-toggle-final-round-multiplier",
    );
    expect(toggleBtn).not.toBeNull();
    expect(toggleBtn?.getAttribute("role")).toBe("switch");
    expect(toggleBtn?.getAttribute("aria-checked")).toBe("true");
    expect(toggleBtn?.textContent).toContain("Final Round");
    expect(toggleBtn?.textContent).toContain("2×");
    const track = toggleBtn?.querySelector<HTMLElement>("[data-switch-track]");
    expect(track?.classList.contains("namesis-switch-track")).toBe(true);
    expect(track?.dataset["checked"]).toBe("true");

    // Guest sees read-only 2× badge when enabled
    const guestLobby = createLobbyScreen(
      room,
      "player",
      "p2",
      "ready",
      "https://namesis.app/",
      "Maya",
      {
        onUpdateSettings: vi.fn(),
        onToggleHostPlays: vi.fn(),
        onHostNicknameChange: vi.fn(),
        onAddBot: vi.fn(),
        onKickPlayer: vi.fn(),
        onStartGame: vi.fn(),
        onNotify: vi.fn(),
        onReconnect: vi.fn(),
      },
      { locale: "en" },
    );
    expect(
      guestLobby.element.querySelector("#guest-final-round-multiplier-badge")?.textContent,
    ).toContain("2×");

    // Host toggles off Final Round 2×
    toggleBtn?.click();
    expect(onUpdateSettings).toHaveBeenCalledWith({ finalRoundMultiplier: false });
    hostLobby.patch(room, "ready");
    expect(toggleBtn?.getAttribute("aria-checked")).toBe("false");
    expect(track?.dataset["checked"]).toBe("false");

    // Guest badge updates to reflect disabled rule
    guestLobby.patch(room, "ready");
    expect(guestLobby.element.querySelector("#guest-final-round-multiplier-badge")).toBeNull();

    hostLobby.dispose();
    guestLobby.dispose();
  });

  it("shows FINAL ROUND · 2× POINTS on countdown and input screens only on the final round when enabled, preserving #inp-guess stability", async () => {
    await setLocale("en");

    // Round 4 of 5: NO 2× pill/banner
    const midRoom = makeRoom({ phase: "countdown", round: 4 });
    const midCountdown = createCountdownScreen(midRoom, 3, { locale: "en" });
    expect(midCountdown.element.querySelector("#countdown-double-points-pill")).toBeNull();

    const midInput = createInputScreen(
      { ...midRoom, phase: "input", roundRemainingMs: 25_000 },
      "player",
      "p2",
      {
        onSubmitGuess: vi.fn(),
        onFinishRoundEarly: vi.fn(),
        onKickPlayer: vi.fn(),
      },
      { locale: "en" },
    );
    expect(midInput.element.querySelector("#input-double-points-banner")).toBeNull();
    midInput.dispose();

    // Round 5 of 5 with finalRoundMultiplier: true -> shows pill & banner
    const finalRoom = makeRoom({
      phase: "input",
      round: 5,
      roundRemainingMs: 25_000,
      roundTotalDurationMs: 30_000,
    });
    const finalCountdown = createCountdownScreen(finalRoom, 3, { locale: "en" });
    const countdownPill = finalCountdown.element.querySelector("#countdown-double-points-pill");
    expect(countdownPill).not.toBeNull();
    expect(countdownPill?.textContent).toContain("FINAL ROUND");
    expect(countdownPill?.textContent).toContain("2×");
    expect(countdownPill?.querySelector('bdi[dir="ltr"]')?.textContent).toBe("2×");

    const finalInput = createInputScreen(
      finalRoom,
      "player",
      "p2",
      {
        onSubmitGuess: vi.fn(),
        onFinishRoundEarly: vi.fn(),
        onKickPlayer: vi.fn(),
      },
      { locale: "en" },
    );
    const inputBanner = finalInput.element.querySelector("#input-double-points-banner");
    expect(inputBanner).not.toBeNull();
    expect(inputBanner?.textContent).toContain("FINAL ROUND");
    expect(inputBanner?.textContent).toContain("2×");

    // Verify #inp-guess DOM stability across timer ticks and patchRoom
    const guessBefore = finalInput.element.querySelector("#inp-guess");
    expect(guessBefore).not.toBeNull();
    finalInput.updateTimer(15_000, 30_000);
    finalInput.patchRoom({ ...finalRoom, submittedPlayerIds: ["p1"], roundRemainingMs: 15_000 });
    expect(finalInput.element.querySelector("#inp-guess")).toBe(guessBefore);
    finalInput.dispose();

    // Round 5 of 5 with finalRoundMultiplier: false -> NO pill/banner
    const disabledRoom = makeRoom({
      phase: "input",
      round: 5,
      settings: { ...finalRoom.settings, finalRoundMultiplier: false },
    });
    expect(
      createCountdownScreen(disabledRoom, 3, { locale: "en" }).element.querySelector(
        "#countdown-double-points-pill",
      ),
    ).toBeNull();
    const disabledInput = createInputScreen(
      disabledRoom,
      "player",
      "p2",
      {
        onSubmitGuess: vi.fn(),
        onFinishRoundEarly: vi.fn(),
        onKickPlayer: vi.fn(),
      },
      { locale: "en" },
    );
    expect(disabledInput.element.querySelector("#input-double-points-banner")).toBeNull();
    disabledInput.dispose();

    // Daily Challenge Round 5 -> NO pill/banner even if option is passed
    expect(
      createCountdownScreen(finalRoom, 3, {
        locale: "en",
        dailyChallenge: true,
      }).element.querySelector("#countdown-double-points-pill"),
    ).toBeNull();
    const dailyInput = createInputScreen(
      finalRoom,
      "player",
      "p2",
      {
        onSubmitGuess: vi.fn(),
        onFinishRoundEarly: vi.fn(),
        onKickPlayer: vi.fn(),
      },
      { locale: "en", dailyChallenge: true },
    );
    expect(dailyInput.element.querySelector("#input-double-points-banner")).toBeNull();
    dailyInput.dispose();
  });

  it("renders 2× FINAL ROUND header badge and multiplier math breakdowns on Results screen while keeping zero scores neutral and legacy results 1×", async () => {
    await setLocale("en");
    const doubledResults: RoundResult[] = [
      {
        playerId: "p1",
        nickname: "Maya",
        submittedName: "מלכיאל",
        canonicalName: "מלכיאל",
        count: 9,
        status: "valid",
        rank: 1,
        basePoints: 100,
        rarityBonus: 20,
        multiplier: 2,
        points: 240,
        rarityTier: "legendary",
        rarityPct: 98,
        source: "local_db",
      },
      {
        playerId: "p2",
        nickname: "Noam",
        submittedName: "מיטל",
        canonicalName: "מיטל",
        count: 1420,
        status: "valid",
        rank: 2,
        basePoints: 70,
        rarityBonus: 0,
        multiplier: 2,
        points: 140,
        rarityTier: "rare",
        rarityPct: 68,
        source: "local_db",
      },
      {
        playerId: "p3",
        nickname: "Tamar",
        submittedName: "מיכל",
        canonicalName: "מיכל",
        count: 5000,
        status: "duplicate",
        rank: null,
        basePoints: 0,
        rarityBonus: 0,
        multiplier: 2,
        points: 0,
        rarityTier: "familiar",
        rarityPct: 45,
        source: "local_db",
      },
    ];

    const room = makeRoom({
      phase: "results",
      round: 5,
      roundResults: { 5: doubledResults },
    });

    const view = createResultsScreen(
      room,
      "host",
      "p1",
      new Map([
        ["p2", 1],
        ["p1", 2],
        ["p3", 3],
      ]),
      {
        onNextRound: vi.fn(),
        onPlayCue: vi.fn(),
      },
      { locale: "en" },
    );

    const headerBadge = view.element.querySelector("#results-double-points-badge");
    expect(headerBadge).not.toBeNull();
    expect(headerBadge?.textContent).toContain("2×");
    expect(headerBadge?.textContent).toContain("FINAL ROUND");

    const p1Card = view.element.querySelector('[data-result-player-id="p1"]');
    expect(p1Card?.textContent).toContain("+240");
    expect(p1Card?.querySelector('[data-multiplier-breakdown="true"]')?.textContent).toBe(
      "(100 + 20 💎) × 2",
    );

    const p2Card = view.element.querySelector('[data-result-player-id="p2"]');
    expect(p2Card?.textContent).toContain("+140");
    expect(p2Card?.querySelector('[data-multiplier-breakdown="true"]')?.textContent).toBe("70 × 2");

    const p3Card = view.element.querySelector('[data-result-player-id="p3"]');
    expect(p3Card?.querySelector('[data-multiplier-breakdown="true"]')).toBeNull();
    expect(p3Card?.textContent).not.toContain("+0");

    view.dispose();

    // Backward compatibility: omitted RoundResult.multiplier is treated as 1×
    const legacyResults: RoundResult[] = [
      {
        playerId: "p1",
        nickname: "Maya",
        submittedName: "מלכיאל",
        canonicalName: "מלכיאל",
        count: 9,
        status: "valid",
        rank: 1,
        basePoints: 100,
        rarityBonus: 20,
        points: 120,
        rarityTier: "legendary",
        rarityPct: 98,
        source: "local_db",
      },
    ];
    const legacyRoom = makeRoom({
      phase: "results",
      round: 5,
      roundResults: { 5: legacyResults },
    });
    const legacyView = createResultsScreen(
      legacyRoom,
      "host",
      "p1",
      new Map(),
      {
        onNextRound: vi.fn(),
        onPlayCue: vi.fn(),
      },
      { locale: "en" },
    );
    expect(legacyView.element.querySelector("#results-double-points-badge")).toBeNull();
    expect(legacyView.element.querySelector('[data-multiplier-breakdown="true"]')).toBeNull();
    expect(legacyView.element.textContent).toContain("100 + 20 💎");
    legacyView.dispose();
  });

  it("renders doubled shadow guess scores and LTR <bdi> × 2 breakdowns on Results screen in EN (LTR) and HE (RTL) with and without rarityBonus", async () => {
    const doubledResults: RoundResult[] = [
      {
        playerId: "p1",
        nickname: "Maya",
        submittedName: "אוריאל",
        canonicalName: "אוריאל",
        count: 420,
        status: "valid",
        rank: 1,
        basePoints: 100,
        rarityBonus: 0,
        multiplier: 2,
        points: 200,
        rarityTier: "rare",
        rarityPct: 76,
        source: "local_db",
      },
      {
        playerId: "p2",
        nickname: "Noam",
        submittedName: "תמר",
        canonicalName: "תמר",
        count: 12000,
        status: "valid",
        rank: 2,
        basePoints: 70,
        rarityBonus: 0,
        multiplier: 2,
        points: 140,
        rarityTier: "familiar",
        rarityPct: 45,
        source: "local_db",
      },
    ];

    for (const locale of ["en", "he"] as const) {
      await setLocale(locale);
      document.documentElement.dir = locale === "he" ? "rtl" : "ltr";

      // 1. Ultra-rare shadow guess (count 5 -> rarityBonus 20): (100 + 20 💎) × 2 = +240
      saveShadowGuess("FIN2X", 5, "רועיאל");
      const bonusRoom = makeRoom({
        phase: "results",
        round: 5,
        constraint: "none",
        roundResults: { 5: doubledResults },
      });
      const bonusView = createResultsScreen(
        bonusRoom,
        "spectator",
        null,
        new Map(),
        { onNextRound: vi.fn(), onPlayCue: vi.fn() },
        { locale },
      );

      await vi.waitFor(() => {
        const card = bonusView.element.querySelector<HTMLElement>("#shadow-results-card");
        expect(card?.dataset["shadowStatus"]).toBe("valid");
      });
      const bonusCard = bonusView.element.querySelector<HTMLElement>("#shadow-results-card")!;
      expect(bonusCard.querySelector('[data-shadow-points="240"]')?.textContent).toBe("+240");
      const bonusBreakdown = bonusCard.querySelector('[data-multiplier-breakdown="true"]');
      expect(bonusBreakdown?.textContent).toBe("(100 + 20 💎) × 2");
      expect(bonusBreakdown?.querySelector('bdi[dir="ltr"]')?.textContent).toBe(
        "(100 + 20 💎) × 2",
      );
      bonusView.dispose();

      // 2. Non-ultra-rare shadow guess (מלכיאל count 325 -> rank 1, rarityBonus 0): 100 × 2 = +200
      saveShadowGuess("FIN2X", 5, "מלכיאל");
      const plainView = createResultsScreen(
        bonusRoom,
        "spectator",
        null,
        new Map(),
        { onNextRound: vi.fn(), onPlayCue: vi.fn() },
        { locale },
      );

      await vi.waitFor(() => {
        const card = plainView.element.querySelector<HTMLElement>("#shadow-results-card");
        expect(card?.dataset["shadowStatus"]).toBe("valid");
      });
      const plainCard = plainView.element.querySelector<HTMLElement>("#shadow-results-card")!;
      expect(plainCard.querySelector('[data-shadow-points="200"]')?.textContent).toBe("+200");
      const plainBreakdown = plainCard.querySelector('[data-multiplier-breakdown="true"]');
      expect(plainBreakdown?.textContent).toBe("100 × 2");
      expect(plainBreakdown?.querySelector('bdi[dir="ltr"]')?.textContent).toBe("100 × 2");
      plainView.dispose();
    }
  });

  it("keeps zero-point shadow outcomes neutral and standard 1× / Daily Challenge rounds unmultiplied", async () => {
    await setLocale("en");
    const doubledResults: RoundResult[] = [
      {
        playerId: "p1",
        nickname: "Maya",
        submittedName: "אוריאל",
        canonicalName: "אוריאל",
        count: 420,
        status: "valid",
        rank: 1,
        basePoints: 100,
        rarityBonus: 0,
        multiplier: 2,
        points: 200,
        rarityTier: "rare",
        rarityPct: 76,
        source: "local_db",
      },
    ];

    // Duplicate shadow guess on 2× final round -> neutral 0 with no multiplier breakdown
    saveShadowGuess("FIN2X", 5, "אוריאל");
    const dupRoom = makeRoom({
      phase: "results",
      round: 5,
      constraint: "none",
      roundResults: { 5: doubledResults },
    });
    const dupView = createResultsScreen(
      dupRoom,
      "spectator",
      null,
      new Map(),
      { onNextRound: vi.fn(), onPlayCue: vi.fn() },
      { locale: "en" },
    );
    await vi.waitFor(() => {
      const card = dupView.element.querySelector<HTMLElement>("#shadow-results-card");
      expect(card?.dataset["shadowStatus"]).toBe("duplicate");
    });
    const dupCard = dupView.element.querySelector<HTMLElement>("#shadow-results-card")!;
    expect(dupCard.querySelector('[data-shadow-points="0"]')?.textContent).toBe("0");
    expect(dupCard.querySelector('[data-multiplier-breakdown="true"]')).toBeNull();
    dupView.dispose();

    // Standard 1× round (Round 4 of 5) -> unmultiplied +120 with no × 2 breakdown
    saveShadowGuess("FIN2X", 4, "רועיאל");
    const standardRoom = makeRoom({
      phase: "results",
      round: 4,
      constraint: "none",
      roundResults: {
        4: [
          {
            ...doubledResults[0]!,
            multiplier: 1,
            points: 100,
          },
        ],
      },
    });
    const standardView = createResultsScreen(
      standardRoom,
      "spectator",
      null,
      new Map(),
      { onNextRound: vi.fn(), onPlayCue: vi.fn() },
      { locale: "en" },
    );
    await vi.waitFor(() => {
      const card = standardView.element.querySelector<HTMLElement>("#shadow-results-card");
      expect(card?.dataset["shadowStatus"]).toBe("valid");
    });
    const standardCard = standardView.element.querySelector<HTMLElement>("#shadow-results-card")!;
    expect(standardCard.querySelector('[data-shadow-points="120"]')?.textContent).toBe("+120");
    expect(standardCard.querySelector('[data-multiplier-breakdown="true"]')).toBeNull();
    expect(standardCard.textContent).toContain("100 + 20 💎");
    standardView.dispose();

    // Daily Challenge final round (empty results fallback) -> forced 1×, no × 2 breakdown
    saveShadowGuess("FIN2X", 5, "רועיאל");
    const dailyRoom = makeRoom({
      phase: "results",
      round: 5,
      constraint: "none",
      roundResults: { 5: [] },
    });
    const dailyView = createResultsScreen(
      dailyRoom,
      "spectator",
      null,
      new Map(),
      { onNextRound: vi.fn(), onPlayCue: vi.fn() },
      { locale: "en", dailyChallenge: true },
    );
    await vi.waitFor(() => {
      const card = dailyView.element.querySelector<HTMLElement>("#shadow-results-card");
      expect(card?.dataset["shadowStatus"]).toBe("valid");
    });
    const dailyCard = dailyView.element.querySelector<HTMLElement>("#shadow-results-card")!;
    expect(dailyCard.querySelector('[data-shadow-points="120"]')?.textContent).toBe("+120");
    expect(dailyCard.querySelector('[data-multiplier-breakdown="true"]')).toBeNull();
    dailyView.dispose();
  });

  it("resets guest ready status and notifies guest when host toggles finalRoundMultiplier in the lobby", async () => {
    await setLocale("en");
    vi.stubGlobal("BroadcastChannel", MockBroadcastChannel);

    const hostRoot = document.createElement("div");
    const guestRoot = document.createElement("div");
    document.body.append(hostRoot, guestRoot);

    const disposeHost = mountNamesisApp(hostRoot);
    const disposeGuest = mountNamesisApp(guestRoot);

    try {
      // Host creates a room
      const createBtn = await vi.waitFor(() => {
        const btn = hostRoot.querySelector<HTMLButtonElement>("#btn-create-room");
        expect(btn).not.toBeNull();
        return btn!;
      });
      createBtn.click();

      const roomCode = await vi.waitFor(() => {
        expect(hostRoot.querySelector("#btn-toggle-final-round-multiplier")).not.toBeNull();
        const code = loadHostSession()?.roomCode ?? "";
        expect(code).toMatch(/^[A-HJ-NP-Z2-9]{5}$/);
        return code;
      });

      // Guest joins the room
      const codeInput = await vi.waitFor(() => {
        const inp = guestRoot.querySelector<HTMLInputElement>("#inp-room");
        expect(inp).not.toBeNull();
        return inp!;
      });
      const nickInput = guestRoot.querySelector<HTMLInputElement>("#inp-nick")!;
      codeInput.value = roomCode;
      codeInput.dispatchEvent(new Event("input", { bubbles: true }));
      nickInput.value = "Noam";
      nickInput.dispatchEvent(new Event("input", { bubbles: true }));
      guestRoot.querySelector<HTMLButtonElement>("#btn-join-room")!.click();

      // Guest taps Ready
      const readyBtn = await vi.waitFor(() => {
        const btn = guestRoot.querySelector<HTMLButtonElement>("#btn-toggle-ready");
        expect(btn).not.toBeNull();
        return btn!;
      });
      readyBtn.click();

      await vi.waitFor(() => {
        expect(
          guestRoot
            .querySelector<HTMLButtonElement>("#btn-toggle-ready")
            ?.getAttribute("aria-pressed"),
        ).toBe("true");
      });

      // Host toggles Final Round 2× OFF -> resets guest readiness and notifies guest
      const multiplierToggle = hostRoot.querySelector<HTMLButtonElement>(
        "#btn-toggle-final-round-multiplier",
      )!;
      expect(multiplierToggle.getAttribute("aria-checked")).toBe("true");
      multiplierToggle.click();

      await vi.waitFor(() => {
        expect(multiplierToggle.getAttribute("aria-checked")).toBe("false");
        expect(
          guestRoot
            .querySelector<HTMLButtonElement>("#btn-toggle-ready")
            ?.getAttribute("aria-pressed"),
        ).toBe("false");
      });

      // Guest receives rules-updated ready reset toast (toasts mount on document.body)
      await vi.waitFor(() => {
        expect(document.body.textContent).toContain("Host updated the match rules");
      });

      // Guest taps Ready again, then host toggles Final Round 2× back ON -> resets guest readiness again
      guestRoot.querySelector<HTMLButtonElement>("#btn-toggle-ready")!.click();
      await vi.waitFor(() => {
        expect(
          guestRoot
            .querySelector<HTMLButtonElement>("#btn-toggle-ready")
            ?.getAttribute("aria-pressed"),
        ).toBe("true");
      });

      multiplierToggle.click();
      await vi.waitFor(() => {
        expect(multiplierToggle.getAttribute("aria-checked")).toBe("true");
        expect(
          guestRoot
            .querySelector<HTMLButtonElement>("#btn-toggle-ready")
            ?.getAttribute("aria-pressed"),
        ).toBe("false");
      });
    } finally {
      disposeGuest();
      disposeHost();
      hostRoot.remove();
      guestRoot.remove();
    }
  });
});
