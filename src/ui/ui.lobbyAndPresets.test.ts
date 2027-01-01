import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  getAllActiveConstraintIds,
  getClassicActiveConstraintIds,
  getSpicyActiveConstraintIds,
  ROUND_CONSTRAINTS,
} from "@/engine/constraints";
import { createRoomState } from "@/engine/room";
import { resetI18nForTests } from "@/i18n";
import { createClientTransport } from "@/network/clientTransport";
import { createHostTransport } from "@/network/hostTransport";
import {
  buildRulePresetUrl,
  extractRulePresetFromUrl,
  loadRulePresets,
} from "@/network/rulePresets";
import { loadPlayerSession } from "@/network/storage/sessions";
import type { RoomState } from "@/types";
import {
  getComputedButtonAccessibleName,
  getVisibleButtonText,
  installUiTestLifecycle,
  makePlayer,
} from "../../tests/helpers/uiTestHarness";
import { mountAnnouncerScope } from "./announcer";
import { mountNamesisApp } from "./app";
import {
  createLobbyScreen,
  normalizeCustomConstraintPool,
  resolveLobbyMode,
} from "./screens/lobby";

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
    const { createHostTransport } = await import("@/network/hostTransport");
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

    // Individual toggle preserves focus and updates pool (expand collapsed rule list first)
    root.querySelector<HTMLButtonElement>("#btn-toggle-custom-rules")?.click();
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
    const { createHostTransport } = await import("@/network/hostTransport");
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
      expect(topNav.className).toContain("flex-wrap lg:flex-nowrap");
      expect(statusStrip.hidden).toBe(true);
      const homeLangSpans = Array.from(langBtn.querySelectorAll("span"));
      expect(homeLangSpans).toHaveLength(4);
      for (const span of homeLangSpans.slice(0, 3)) {
        expect(span.className).not.toContain("hidden lg:inline");
      }
      expect(homeLangSpans[3]?.className).toContain("sr-only");

      // Enter multiplayer host room and start active round
      root.querySelector<HTMLButtonElement>("#btn-create-room")!.click();
      root.querySelector<HTMLButtonElement>("#btn-add-3-bots")!.click();
      root.querySelector<HTMLButtonElement>("#btn-start-game")!.click();

      const exitBtn = root.querySelector<HTMLButtonElement>("#btn-exit-room")!;
      const inviteBtn = root.querySelector<HTMLButtonElement>("#btn-room-invite")!;
      const lockBtn = root.querySelector<HTMLButtonElement>("#btn-header-room-lock")!;
      const helpBtn = root.querySelector<HTMLButtonElement>("#btn-how-to-play")!;
      const muteBtn = root.querySelector<HTMLButtonElement>("#btn-mute")!;

      // All six buttons keep >= 44x44px classes, accessible names, and title attributes
      for (const btn of [exitBtn, inviteBtn, lockBtn, langBtn, helpBtn, muteBtn]) {
        expect(btn.hidden).toBe(false);
        expect(btn.className).toContain("min-h-[44px]");
        expect(btn.className).toContain("min-w-[44px]");
        expect(getComputedButtonAccessibleName(btn)).toBeTruthy();
        expect(btn.getAttribute("title")).toBeTruthy();
      }

      // Exit button collapses text label below lg while keeping directional icon mirroring
      expect(exitBtn.querySelector("span")?.className).toContain("hidden lg:inline");
      expect(exitBtn.querySelector("svg")?.getAttribute("class")).toContain("ltr:scale-x-[-1]");
      expect(inviteBtn.querySelector("span")?.getAttribute("dir")).toBe("ltr");

      // Inside room (Hebrew default): only active HE code stays visible below lg; divider & EN hide below lg
      const [heSpan, dividerSpan, enSpan] = Array.from(langBtn.querySelectorAll("span"));
      expect(heSpan?.className).not.toContain("hidden lg:inline");
      expect(dividerSpan?.className).toContain("hidden lg:inline");
      expect(enSpan?.className).toContain("hidden lg:inline");

      // Switching to English flips visible compact segment to EN while keeping aria-label + title
      langBtn.click();
      await vi.waitFor(() => {
        expect(document.documentElement.lang).toBe("en");
      });
      expect(enSpan?.className).not.toContain("hidden lg:inline");
      expect(dividerSpan?.className).toContain("hidden lg:inline");
      expect(heSpan?.className).toContain("hidden lg:inline");

      // Connecting a spectator reveals #header-spectator-pill inside the responsive secondary status strip
      expect(statusStrip.hidden).toBe(true);
      expect(statusStrip.className).toContain("basis-full");
      expect(statusStrip.className).toContain("lg:basis-auto");
      expect(statusStrip.className).not.toMatch(/\border-/);
      expect(topNav.lastElementChild).toBe(statusStrip);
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

  it("tags #btn-lang-switcher segments with lang='he'/'en' and uses child spans with SC 2.5.3 matching", async () => {
    const dispose = mountNamesisApp(root);
    try {
      const langBtn = root.querySelector<HTMLButtonElement>("#btn-lang-switcher")!;
      const [heSpan, dividerSpan, enSpan, srSpan] = Array.from(langBtn.querySelectorAll("span"));

      expect(langBtn.getAttribute("aria-label")).toBeNull();
      expect(heSpan?.getAttribute("lang")).toBe("he");
      expect(enSpan?.getAttribute("lang")).toBe("en");
      expect(heSpan?.getAttribute("aria-hidden")).toBeNull();
      expect(enSpan?.getAttribute("aria-hidden")).toBeNull();
      expect(dividerSpan?.getAttribute("aria-hidden")).toBe("true");
      expect(srSpan?.className).toContain("sr-only");

      // Hebrew locale: child-span accessible name contains visible text; sr-only & title are pure Hebrew
      const heName = getComputedButtonAccessibleName(langBtn);
      const heSr = srSpan?.textContent ?? "";
      const heTitle = langBtn.getAttribute("title") ?? "";
      expect(heName).toContain(getVisibleButtonText(langBtn));
      expect(/[A-Za-z]/.test(heSr)).toBe(false);
      expect(/[A-Za-z]/.test(heTitle)).toBe(false);

      // Switch to English: child-span accessible name contains visible text; sr-only & title are pure English
      langBtn.click();
      await vi.waitFor(() => {
        expect(document.documentElement.lang).toBe("en");
      });

      expect(langBtn.getAttribute("aria-label")).toBeNull();
      expect(heSpan?.getAttribute("lang")).toBe("he");
      expect(enSpan?.getAttribute("lang")).toBe("en");
      expect(heSpan?.getAttribute("aria-hidden")).toBeNull();
      expect(enSpan?.getAttribute("aria-hidden")).toBeNull();
      expect(dividerSpan?.getAttribute("aria-hidden")).toBe("true");

      const enName = getComputedButtonAccessibleName(langBtn);
      const enSr = srSpan?.textContent ?? "";
      const enTitle = langBtn.getAttribute("title") ?? "";
      expect(enName).toContain(getVisibleButtonText(langBtn));
      expect(/[\u0590-\u05FF]/.test(enSr)).toBe(false);
      expect(/[\u0590-\u05FF]/.test(enTitle)).toBe(false);

      // Restore Hebrew locale
      langBtn.click();
      await vi.waitFor(() => {
        expect(document.documentElement.lang).toBe("he");
      });
    } finally {
      dispose();
    }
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
      expect(
        root.querySelector<HTMLButtonElement>("#btn-copy-custom-preset-link")?.dataset.copied,
      ).toBe("true");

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
      const usLobbyOption = root.querySelector<HTMLButtonElement>("#btn-lobby-country-US");
      expect(
        usLobbyOption?.getAttribute("aria-selected") ?? usLobbyOption?.getAttribute("aria-pressed"),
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
