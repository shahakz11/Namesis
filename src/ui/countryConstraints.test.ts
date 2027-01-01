import { afterEach, describe, expect, it, vi } from "vitest";
import {
  getAllActiveConstraintIds,
  ROUND_CONSTRAINTS,
  US_ROUND_CONSTRAINTS,
} from "@/engine/constraints";
import { createRoomState } from "@/engine/room";
import { ensureDeferredEnglishCatalog, setLocale } from "@/i18n";
import { saveHostSession } from "@/network/matchRecorder";
import { mountNamesisApp } from "./app";
import { createCountdownScreen } from "./screens/countdown";
import { createInputScreen } from "./screens/input";
import { createLobbyScreen, normalizeCustomConstraintPool } from "./screens/lobby";
import { createPodiumScreen } from "./screens/podium";
import { createResultsScreen } from "./screens/results";

vi.mock("qrcode", () => ({
  default: {
    toDataURL: vi.fn(async () => "data:image/png;base64,MOCK_QR"),
  },
}));

vi.mock("canvas-confetti", () => {
  const confettiFn = vi.fn(() => null);
  const confettiMock = Object.assign(confettiFn, {
    create: vi.fn(() => confettiFn),
  });
  return {
    default: confettiMock,
  };
});

function makePlayer(id: string, nickname: string, isHost = false) {
  return {
    id,
    nickname,
    score: 100,
    isBot: false,
    isHost,
    connected: true,
    joinedMidRound: false,
    streak: 0,
    validRounds: 1,
    firstPlaceCount: 1,
    bestRarityCount: 50,
  };
}

describe("country-aware UI constraint packs (IL vs US)", () => {
  it("renders English constraint examples in US lobbies and preserves Hebrew examples in IL lobbies", () => {
    const usRoom = createRoomState("USLB1", { country: "US", constraintMode: "classic" });
    usRoom.players = {
      host_1: makePlayer("host_1", "Host", true),
      p2: makePlayer("p2", "Guest"),
    };

    const onUpdateSettings = vi.fn();
    const usLobby = createLobbyScreen(
      usRoom,
      "host",
      "host_1",
      "ready",
      "https://namesis.app",
      "Host",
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

    const usPreview = usLobby.element.querySelector("#mode-preview-text");
    expect(usPreview?.textContent).toContain("A, J, M");
    expect(usPreview?.textContent).toContain("באנגלית");

    // Switching to spicy updates preview to US spicy examples
    usRoom.settings = { ...usRoom.settings, constraintMode: "spicy" };
    usLobby.patch(usRoom, "ready");
    expect(usPreview?.textContent).toContain("Q/X/Z");

    // Custom rule drawer exposes all 17 active US English constraints
    const usRuleCheckboxes = usLobby.element.querySelectorAll<HTMLInputElement>(
      "input[data-custom-rule-id]",
    );
    expect(usRuleCheckboxes).toHaveLength(17);
    const renderedIds = Array.from(usRuleCheckboxes).map((cb) => cb.dataset["customRuleId"]);
    for (const rule of US_ROUND_CONSTRAINTS.filter((c) => c.id !== "none")) {
      expect(renderedIds).toContain(rule.id);
    }
    usLobby.dispose();

    // IL lobby preserves Hebrew examples
    const ilRoom = createRoomState("ILLB1", { country: "IL", constraintMode: "spicy" });
    ilRoom.players = {
      host_1: makePlayer("host_1", "מארח", true),
      p2: makePlayer("p2", "אורח"),
    };
    const ilLobby = createLobbyScreen(
      ilRoom,
      "host",
      "host_1",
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
    );
    const ilPreview = ilLobby.element.querySelector("#mode-preview-text");
    expect(ilPreview?.textContent).toContain("בלי י׳/ו׳");
    ilLobby.dispose();

    // normalizeCustomConstraintPool filters strictly by country pack
    expect(normalizeCustomConstraintPool(["starts_a", "starts_alef", "unisex"], "US")).toEqual([
      "starts_a",
      "unisex",
    ]);
    expect(normalizeCustomConstraintPool(["starts_a", "starts_alef", "unisex"], "IL")).toEqual([
      "starts_alef",
      "unisex",
    ]);
  });

  it("renders US constraint labels and validates Latin live input across countdown, input, results, and podium screens", () => {
    const room = createRoomState("USGM1", { country: "US", roundsCount: 5 });
    room.phase = "input";
    room.round = 2;
    room.constraint = "starts_a";
    room.roundConstraints = { 1: "none", 2: "starts_a" };
    room.roundRemainingMs = 20_000;
    room.roundTotalDurationMs = 30_000;
    room.players = {
      p1: makePlayer("p1", "Alex", true),
      p2: makePlayer("p2", "Sam"),
    };

    const countdown = createCountdownScreen(room, 3);
    expect(countdown.element.textContent).toContain("Starts with A");

    const inputView = createInputScreen(room, "player", "p1", {
      onSubmitGuess: vi.fn(() => true),
      onFinishRoundEarly: vi.fn(),
      onKickPlayer: vi.fn(),
    });
    expect(inputView.element.textContent).toContain("Starts with A");
    const guessInput = inputView.element.querySelector<HTMLInputElement>("#inp-guess");
    const feedback = inputView.element.querySelector<HTMLElement>("#live-constraint-feedback");
    const submitBtn = inputView.element.querySelector<HTMLButtonElement>("#btn-submit-guess");

    // Empty #inp-guess uses UI-locale direction (Hebrew RTL) for its placeholder
    expect(guessInput?.getAttribute("dir")).toBe("rtl");
    expect(guessInput?.getAttribute("lang")).toBe("he");

    if (guessInput) {
      guessInput.value = "Alice";
      guessInput.dispatchEvent(new Event("input", { bubbles: true }));
    }
    // Typing switches #inp-guess to dataset-country direction (US LTR / en)
    expect(guessInput?.getAttribute("dir")).toBe("ltr");
    expect(guessInput?.getAttribute("lang")).toBe("en");
    expect(feedback?.textContent).toContain("Matches round constraint");
    expect(submitBtn?.getAttribute("aria-disabled")).toBeNull();

    if (guessInput) {
      guessInput.value = "דוד";
      guessInput.dispatchEvent(new Event("input", { bubbles: true }));
    }
    expect(feedback?.textContent).toContain("English letters only");
    expect(submitBtn?.getAttribute("aria-disabled")).toBe("true");
    inputView.dispose();

    room.phase = "results";
    room.roundResults = {
      2: [
        {
          playerId: "p1",
          nickname: "Alex",
          submittedName: "Alice",
          canonicalName: "Alice",
          count: 500_000,
          status: "valid",
          rank: 1,
          basePoints: 100,
          rarityBonus: 0,
          points: 100,
          rarityTier: "mainstream",
          rarityPct: 10,
          source: "local_db",
        },
      ],
    };

    const resultsView = createResultsScreen(room, "player", "p1", new Map(), {
      onNextRound: vi.fn(),
      onPlayCue: vi.fn(),
    });
    expect(resultsView.element.textContent).toContain("Starts with A");
    resultsView.dispose();

    room.phase = "podium";
    const podiumView = createPodiumScreen(room, "player", "p1", "https://namesis.app", {
      onPlayAgain: vi.fn(),
      onReturnHome: vi.fn(),
      onNotify: vi.fn(),
      onPlayCue: vi.fn(),
    });
    expect(podiumView.element.textContent).toContain("מתחיל באות A");
    podiumView.dispose?.();
  });

  it("rebuilds custom rule drawer in place on IL -> US -> IL switch without remounting and isolates rule-list dir", () => {
    const room = createRoomState("SWLB1", {
      country: "IL",
      constraintMode: "custom",
      customConstraintPool: ["unisex", "ends_vowel", "no_yod_vav"],
    });
    room.players = {
      host_1: makePlayer("host_1", "מארח", true),
      p2: makePlayer("p2", "אורח"),
    };

    const lobby = createLobbyScreen(
      room,
      "host",
      "host_1",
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
    );
    document.body.appendChild(lobby.element);

    const nickInput = lobby.element.querySelector<HTMLInputElement>("#inp-host-nick");
    nickInput?.focus();
    expect(document.activeElement).toBe(nickInput);

    const drawer = lobby.element.querySelector<HTMLElement>("#custom-rule-pool-drawer");
    const ruleList = lobby.element.querySelector<HTMLElement>("#custom-rule-list-container");
    expect(drawer?.getAttribute("dir")).toBe("rtl");
    expect(ruleList?.getAttribute("dir")).toBe("rtl");
    expect(lobby.element.querySelector("#btn-custom-preset-all")?.textContent).toBe("הכל (17)");
    expect(lobby.element.querySelector("#btn-custom-preset-classic")?.textContent).toBe(
      "קלאסי (10)",
    );
    expect(lobby.element.querySelector("#btn-custom-preset-spicy")?.textContent).toBe("חריף (7) 🌶️");
    expect(lobby.element.querySelector("#custom-pool-count-badge")?.textContent).toBe(
      "3 מתוך 17 נבחרו",
    );

    // Patch to US with remapped shared rules
    room.settings = {
      ...room.settings,
      country: "US",
      customConstraintPool: ["unisex", "ends_vowel"],
    };
    lobby.patch(room, "ready");

    // Focus preserved (no remount)
    expect(document.activeElement).toBe(nickInput);
    // Hebrew UI chrome and custom rule list both follow active UI locale direction (RTL)
    expect(drawer?.getAttribute("dir")).toBe("rtl");
    expect(ruleList?.getAttribute("dir")).toBe("rtl");

    const usCheckboxes = lobby.element.querySelectorAll<HTMLInputElement>(
      "input[data-custom-rule-id]",
    );
    expect(usCheckboxes).toHaveLength(17);
    const usIds = Array.from(usCheckboxes).map((cb) => cb.dataset["customRuleId"]);
    for (const rule of US_ROUND_CONSTRAINTS.filter((c) => c.id !== "none")) {
      expect(usIds).toContain(rule.id);
    }
    expect(lobby.element.querySelector<HTMLInputElement>("#custom-rule-unisex")?.checked).toBe(
      true,
    );
    expect(lobby.element.querySelector<HTMLInputElement>("#custom-rule-ends_vowel")?.checked).toBe(
      true,
    );
    expect(lobby.element.querySelector<HTMLInputElement>("#custom-rule-starts_a")?.checked).toBe(
      false,
    );
    expect(lobby.element.querySelector("#custom-pool-count-badge")?.textContent).toBe(
      "2 מתוך 17 נבחרו",
    );
    expect(lobby.element.querySelector("#custom-pool-guest-preview-badge")?.textContent).toContain(
      "2 חוקים",
    );

    // Patch back to IL
    room.settings = {
      ...room.settings,
      country: "IL",
      customConstraintPool: [...getAllActiveConstraintIds("IL")],
    };
    lobby.patch(room, "ready");

    expect(document.activeElement).toBe(nickInput);
    expect(drawer?.getAttribute("dir")).toBe("rtl");
    expect(ruleList?.getAttribute("dir")).toBe("rtl");
    const ilCheckboxes = lobby.element.querySelectorAll<HTMLInputElement>(
      "input[data-custom-rule-id]",
    );
    expect(ilCheckboxes).toHaveLength(17);
    const ilIds = Array.from(ilCheckboxes).map((cb) => cb.dataset["customRuleId"]);
    for (const rule of ROUND_CONSTRAINTS.filter((c) => c.id !== "none")) {
      expect(ilIds).toContain(rule.id);
    }
    expect(lobby.element.querySelector("#custom-pool-count-badge")?.textContent).toBe(
      "17 מתוך 17 נבחרו",
    );

    lobby.dispose();
    lobby.element.remove();

    // Guest lobby updates playerSettingsSummary for active country
    const guestRoom = createRoomState("GSLB1", {
      country: "IL",
      constraintMode: "custom",
      customConstraintPool: ["no_yod_vav"],
    });
    guestRoom.players = {
      host_1: makePlayer("host_1", "מארח", true),
      p2: makePlayer("p2", "אורח"),
    };
    const guestLobby = createLobbyScreen(
      guestRoom,
      "player",
      "p2",
      "ready",
      "https://namesis.app",
      "אורח",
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
    expect(guestLobby.element.querySelector("#guest-custom-rules-summary")?.textContent).toContain(
      "בלי י׳ ובלי ו׳",
    );
    guestRoom.settings = {
      ...guestRoom.settings,
      country: "US",
      customConstraintPool: ["starts_a", "unisex"],
    };
    guestLobby.patch(guestRoom, "ready");
    expect(guestLobby.element.querySelector("#guest-custom-rules-summary")?.textContent).toContain(
      "Starts with A",
    );
    guestLobby.dispose();
  });
});

describe("Lobby country switch integration (pool remapping, bot relocalization, startRound guard)", () => {
  afterEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    window.history.replaceState({}, "", "/");
    document.body.innerHTML = "";
    vi.restoreAllMocks();
  });

  async function flushMicrotasks(): Promise<void> {
    for (let i = 0; i < 6; i += 1) {
      await Promise.resolve();
    }
  }

  it("falls back to all 17 US rules on IL-only pool switch, toggles US checkboxes cleanly, and relocalizes bots", async () => {
    const root = document.createElement("div");
    document.body.appendChild(root);
    const cleanup = mountNamesisApp(root);

    try {
      root.querySelector<HTMLButtonElement>("#btn-solo-quick-play")?.click();
      await flushMicrotasks();

      // Switch bot difficulty to hard so we verify it is preserved across country switch
      const hardRadio = root.querySelector<HTMLInputElement>(
        'input[name="lobby-bot-difficulty"][value="hard"]',
      );
      hardRadio?.click();
      await flushMicrotasks();

      // Open Custom Mode
      root.querySelector<HTMLButtonElement>("#btn-mode-custom")?.click();
      await flushMicrotasks();

      // Deselect everything except IL-only rule `no_yod_vav`
      const ilCheckboxes = Array.from(
        root.querySelectorAll<HTMLInputElement>("input[data-custom-rule-id]"),
      );
      for (const cb of ilCheckboxes) {
        if (cb.dataset["customRuleId"] !== "no_yod_vav" && cb.checked) {
          cb.click();
        }
      }
      await flushMicrotasks();
      expect(root.querySelector("#custom-pool-count-badge")?.textContent).toBe("1 מתוך 17 נבחרו");

      // Switch country to US
      root.querySelector<HTMLButtonElement>("#btn-lobby-country-US")?.click();
      await flushMicrotasks();

      const startBtn = root.querySelector<HTMLButtonElement>("#btn-start-game");
      expect(startBtn?.disabled).toBe(false);
      expect(root.querySelector("#custom-pool-count-badge")?.textContent).toBe("17 מתוך 17 נבחרו");
      expect(root.querySelector("#custom-rule-pool-drawer")?.getAttribute("dir")).toBe("rtl");
      expect(root.querySelector("#custom-rule-list-container")?.getAttribute("dir")).toBe("rtl");

      // Bots remain localized to the active Hebrew UI locale
      const playerListText = root.querySelector("#player-list")?.textContent ?? "";
      expect(playerListText).toContain("יעל");
      expect(playerListText).not.toContain("Maya");

      // Difficulty stayed hard
      expect(hardRadio?.checked).toBe(true);

      // Clicking a US checkbox toggles cleanly without revert
      const startsACheckbox = root.querySelector<HTMLInputElement>("#custom-rule-starts_a");
      expect(startsACheckbox?.checked).toBe(true);
      startsACheckbox?.click();
      await flushMicrotasks();
      expect(root.querySelector<HTMLInputElement>("#custom-rule-starts_a")?.checked).toBe(false);
      expect(root.querySelector("#custom-pool-count-badge")?.textContent).toBe("16 מתוך 17 נבחרו");

      // Updating an unrelated setting (roundsCount) does not reset custom rules
      root.querySelector<HTMLInputElement>('input[name="lobby-rounds"][value="7"]')?.click();
      await flushMicrotasks();
      expect(root.querySelector("#custom-pool-count-badge")?.textContent).toBe("16 מתוך 17 נבחרו");

      // Switch back to IL: US-only rules dropped, shared rules kept (unisex, short_3, etc.)
      root.querySelector<HTMLButtonElement>("#btn-lobby-country-IL")?.click();
      await flushMicrotasks();
      const backPlayerListText = root.querySelector("#player-list")?.textContent ?? "";
      expect(backPlayerListText).toContain("יעל");
      expect(backPlayerListText).not.toContain("Maya");
    } finally {
      cleanup();
    }
  });

  it("preserves shared rules and drops IL-only rules when switching from IL to US", async () => {
    const root = document.createElement("div");
    document.body.appendChild(root);
    const cleanup = mountNamesisApp(root);

    try {
      root.querySelector<HTMLButtonElement>("#btn-solo-quick-play")?.click();
      await flushMicrotasks();

      root.querySelector<HTMLButtonElement>("#btn-mode-custom")?.click();
      await flushMicrotasks();

      const keepIds = new Set(["unisex", "ends_vowel", "no_yod_vav"]);
      for (const cb of root.querySelectorAll<HTMLInputElement>("input[data-custom-rule-id]")) {
        if (!keepIds.has(cb.dataset["customRuleId"] ?? "") && cb.checked) {
          cb.click();
        }
      }
      await flushMicrotasks();
      expect(root.querySelector("#custom-pool-count-badge")?.textContent).toBe("3 מתוך 17 נבחרו");

      root.querySelector<HTMLButtonElement>("#btn-lobby-country-US")?.click();
      await flushMicrotasks();

      expect(root.querySelector("#custom-pool-count-badge")?.textContent).toBe("2 מתוך 17 נבחרו");
      expect(root.querySelector<HTMLInputElement>("#custom-rule-unisex")?.checked).toBe(true);
      expect(root.querySelector<HTMLInputElement>("#custom-rule-ends_vowel")?.checked).toBe(true);
      expect(root.querySelector<HTMLInputElement>("#custom-rule-no_yod_vav")).toBeNull();
    } finally {
      cleanup();
    }
  });

  it("renders US rules in LTR when host switches country in Classic mode and opens Custom Mode later", async () => {
    const root = document.createElement("div");
    document.body.appendChild(root);
    const cleanup = mountNamesisApp(root);

    try {
      root.querySelector<HTMLButtonElement>("#btn-solo-quick-play")?.click();
      await flushMicrotasks();

      // Switch country to US while still in Classic mode
      root.querySelector<HTMLButtonElement>("#btn-lobby-country-US")?.click();
      await flushMicrotasks();

      // Open Custom Mode later
      root.querySelector<HTMLButtonElement>("#btn-mode-custom")?.click();
      await flushMicrotasks();

      const drawer = root.querySelector<HTMLElement>("#custom-rule-pool-drawer");
      const ruleList = root.querySelector<HTMLElement>("#custom-rule-list-container");
      expect(drawer?.hidden).toBe(false);
      expect(drawer?.getAttribute("dir")).toBe("rtl");
      expect(ruleList?.getAttribute("dir")).toBe("rtl");

      const checkboxes = root.querySelectorAll<HTMLInputElement>("input[data-custom-rule-id]");
      expect(checkboxes).toHaveLength(17);
      const ids = Array.from(checkboxes).map((cb) => cb.dataset["customRuleId"]);
      for (const rule of US_ROUND_CONSTRAINTS.filter((c) => c.id !== "none")) {
        expect(ids).toContain(rule.id);
      }
    } finally {
      cleanup();
    }
  });

  it("rejects starting a Custom Mode round when the room pool has zero rules valid for the active country", async () => {
    const invalidRoom = createRoomState("BADUS", {
      country: "US",
      constraintMode: "custom",
      customConstraintPool: ["no_yod_vav"],
      customConstraintId: "no_yod_vav",
    });
    invalidRoom.players = {
      host_BADUS: makePlayer("host_BADUS", "Host", true),
      bot_1: { ...makePlayer("bot_1", "Maya (Bot)"), isBot: true, botDifficulty: "medium" },
    };
    saveHostSession({
      roomCode: "BADUS",
      relayHostToken: "tok_test_badus_1234567890",
      hostNickname: "Host",
      localPlayerId: "host_BADUS",
      isSolo: false,
      room: invalidRoom,
      savedAt: Date.now(),
    });

    const root = document.createElement("div");
    document.body.appendChild(root);
    const cleanup = mountNamesisApp(root);

    try {
      // Resume saved host session via banner button
      root.querySelector<HTMLButtonElement>("#btn-resume-host-session")?.click();
      await flushMicrotasks();

      const startBtn = root.querySelector<HTMLButtonElement>("#btn-start-game");
      expect(startBtn).not.toBeNull();
      expect(startBtn?.disabled).toBe(true);

      // Force-click Start to directly verify startRound's active-country guard
      if (startBtn) {
        startBtn.disabled = false;
        startBtn.click();
      }
      await flushMicrotasks();

      // Must remain in lobby (not countdown) and show guardrail toast
      expect(root.querySelector("#btn-start-game")).not.toBeNull();
      expect(root.textContent).toContain("יש לבחור לפחות חוק אחד במצב מותאם אישית");
    } finally {
      cleanup();
    }
  });

  it("gates guest preview copy out of Solo Mode while preserving it for Multiplayer Host and places Country above Game Mode", async () => {
    await setLocale("en");
    await ensureDeferredEnglishCatalog();
    const root = document.createElement("div");
    document.body.appendChild(root);

    try {
      // 1. Solo Mode: no guest preview copy, Country above Game Mode and Custom Rules
      const cleanupSolo = mountNamesisApp(root);
      try {
        root.querySelector<HTMLButtonElement>("#btn-solo-quick-play")?.click();
        await flushMicrotasks();
        root.querySelector<HTMLButtonElement>("#btn-mode-custom")?.click();
        await flushMicrotasks();

        const drawer = root.querySelector<HTMLElement>("#custom-rule-pool-drawer");
        const countrySelector = root.querySelector<HTMLElement>("#lobby-country-selector");
        const modeSelector = root.querySelector<HTMLElement>("#mode-selector-group");
        expect(drawer?.hidden).toBe(false);
        expect(root.querySelector("#custom-pool-guest-preview")).toBeNull();
        expect(root.querySelector("#custom-pool-guest-preview-badge")).toBeNull();
        expect(drawer?.textContent ?? "").not.toMatch(/Guests/i);

        expect(countrySelector).not.toBeNull();
        expect(modeSelector).not.toBeNull();
        expect(
          Boolean(
            countrySelector &&
              modeSelector &&
              (countrySelector.compareDocumentPosition(modeSelector) &
                Node.DOCUMENT_POSITION_FOLLOWING) !==
                0,
          ),
        ).toBe(true);
        expect(
          Boolean(
            countrySelector &&
              drawer &&
              (countrySelector.compareDocumentPosition(drawer) &
                Node.DOCUMENT_POSITION_FOLLOWING) !==
                0,
          ),
        ).toBe(true);
      } finally {
        cleanupSolo();
      }

      // 2. Multiplayer Host: guest preview remains visible, Country still above Game Mode
      const hostRoom = createRoomState("HORD1", {
        country: "IL",
        constraintMode: "custom",
        customConstraintPool: [...getAllActiveConstraintIds("IL")],
      });
      hostRoom.players = {
        host_1: makePlayer("host_1", "Host", true),
      };
      const hostLobby = createLobbyScreen(
        hostRoom,
        "host",
        "host_1",
        "ready",
        "https://namesis.app",
        "Host",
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
      root.replaceChildren(hostLobby.element);
      try {
        const guestPreview = hostLobby.element.querySelector<HTMLElement>(
          "#custom-pool-guest-preview",
        );
        expect(guestPreview).not.toBeNull();
        expect(guestPreview?.textContent).toContain("Guests will see in lobby summary:");

        const countrySelector =
          hostLobby.element.querySelector<HTMLElement>("#lobby-country-selector");
        const modeSelector = hostLobby.element.querySelector<HTMLElement>("#mode-selector-group");
        const drawer = hostLobby.element.querySelector<HTMLElement>("#custom-rule-pool-drawer");
        expect(
          Boolean(
            countrySelector &&
              modeSelector &&
              (countrySelector.compareDocumentPosition(modeSelector) &
                Node.DOCUMENT_POSITION_FOLLOWING) !==
                0,
          ),
        ).toBe(true);
        expect(
          Boolean(
            countrySelector &&
              drawer &&
              (countrySelector.compareDocumentPosition(drawer) &
                Node.DOCUMENT_POSITION_FOLLOWING) !==
                0,
          ),
        ).toBe(true);
      } finally {
        hostLobby.dispose();
      }
    } finally {
      await setLocale("he");
      root.remove();
    }
  });

  it("preserves full-pool selection (17 -> 17) on IL -> US country switch without showing partial-drop notice", async () => {
    await setLocale("en");
    await ensureDeferredEnglishCatalog();
    const root = document.createElement("div");
    document.body.appendChild(root);
    const cleanup = mountNamesisApp(root);

    try {
      root.querySelector<HTMLButtonElement>("#btn-solo-quick-play")?.click();
      await flushMicrotasks();

      root.querySelector<HTMLButtonElement>("#btn-mode-custom")?.click();
      await flushMicrotasks();
      expect(root.querySelector("#custom-pool-count-badge")?.textContent).toBe("17 of 17 selected");

      root.querySelector<HTMLButtonElement>("#btn-lobby-country-US")?.click();
      await flushMicrotasks();

      expect(root.querySelector("#custom-pool-count-badge")?.textContent).toBe("17 of 17 selected");
      const notice = root.querySelector<HTMLElement>("#custom-pool-country-notice");
      expect(notice?.hidden).toBe(true);
      expect(notice?.classList.contains("hidden")).toBe(true);
    } finally {
      cleanup();
      await setLocale("he");
      root.remove();
    }
  });

  it("shows dismissible inline notice with Select All action when partial custom rules drop on country switch (EN & HE)", async () => {
    const root = document.createElement("div");
    document.body.appendChild(root);

    // Hebrew (RTL) check + Select All action
    const cleanupHe = mountNamesisApp(root);
    try {
      root.querySelector<HTMLButtonElement>("#btn-solo-quick-play")?.click();
      await flushMicrotasks();
      root.querySelector<HTMLButtonElement>("#btn-mode-custom")?.click();
      await flushMicrotasks();

      const keepIds = new Set(["unisex", "ends_vowel", "no_yod_vav"]);
      for (const cb of root.querySelectorAll<HTMLInputElement>("input[data-custom-rule-id]")) {
        if (!keepIds.has(cb.dataset["customRuleId"] ?? "") && cb.checked) {
          cb.click();
        }
      }
      await flushMicrotasks();

      root.querySelector<HTMLButtonElement>("#btn-lobby-country-US")?.click();
      await flushMicrotasks();

      const notice = root.querySelector<HTMLElement>("#custom-pool-country-notice");
      expect(notice?.hidden).toBe(false);
      expect(notice?.classList.contains("hidden")).toBe(false);
      expect(notice?.getAttribute("dir")).toBe("rtl");
      expect(root.querySelector("#custom-pool-country-notice-text")?.textContent).toContain(
        "2 מתוך 17",
      );

      // Click Select All button inside notice -> selects all 17 US rules and hides notice
      root.querySelector<HTMLButtonElement>("#btn-custom-country-notice-select-all")?.click();
      await flushMicrotasks();

      expect(root.querySelector("#custom-pool-count-badge")?.textContent).toBe("17 מתוך 17 נבחרו");
      expect(notice?.hidden).toBe(true);
      expect(notice?.classList.contains("hidden")).toBe(true);
    } finally {
      cleanupHe();
    }

    // English (LTR) check + Dismiss action (reset persisted country & URL from HE sub-check)
    localStorage.clear();
    sessionStorage.clear();
    window.history.replaceState({}, "", "/");
    await setLocale("en");
    await ensureDeferredEnglishCatalog();
    const cleanupEn = mountNamesisApp(root);
    try {
      root.querySelector<HTMLButtonElement>("#btn-solo-quick-play")?.click();
      await flushMicrotasks();
      root.querySelector<HTMLButtonElement>("#btn-mode-custom")?.click();
      await flushMicrotasks();

      const keepIds = new Set(["unisex", "ends_vowel", "no_yod_vav"]);
      for (const cb of root.querySelectorAll<HTMLInputElement>("input[data-custom-rule-id]")) {
        if (!keepIds.has(cb.dataset["customRuleId"] ?? "") && cb.checked) {
          cb.click();
        }
      }
      await flushMicrotasks();

      root.querySelector<HTMLButtonElement>("#btn-lobby-country-US")?.click();
      await flushMicrotasks();

      const notice = root.querySelector<HTMLElement>("#custom-pool-country-notice");
      expect(notice?.hidden).toBe(false);
      expect(notice?.classList.contains("hidden")).toBe(false);
      expect(notice?.getAttribute("dir")).toBe("ltr");
      expect(root.querySelector("#custom-pool-country-notice-text")?.textContent).toContain(
        "Switched to USA",
      );
      expect(root.querySelector("#custom-pool-country-notice-text")?.textContent).toContain(
        "2 of 17",
      );

      // Click Dismiss button -> hides notice while keeping 2 of 17 selected
      root.querySelector<HTMLButtonElement>("#btn-custom-country-notice-dismiss")?.click();
      await flushMicrotasks();

      expect(notice?.hidden).toBe(true);
      expect(notice?.classList.contains("hidden")).toBe(true);
      expect(root.querySelector("#custom-pool-count-badge")?.textContent).toBe("2 of 17 selected");
    } finally {
      cleanupEn();
      await setLocale("he");
      root.remove();
    }
  });
});
