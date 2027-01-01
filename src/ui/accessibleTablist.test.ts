/**
 * Unit and screen-level accessibility tests for `createAccessibleTablist`,
 * Team Mode standings tablists (results & podium), lobby custom preset share
 * disclosure button (`#btn-custom-preset-share-more`), and untimed `#timer-pill`.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getAllActiveConstraintIds } from "@/engine/constraints";
import { createRoomState } from "@/engine/room";
import { resetI18nForTests, setLocale, t } from "@/i18n";
import { createAccessibleTablist } from "./components/accessibleTablist";
import { el } from "./dom";
import { createInputScreen } from "./screens/input";
import { createLobbyScreen } from "./screens/lobby";
import { createPodiumScreen } from "./screens/podium";
import { createLeaderboardCard } from "./screens/results/leaderboardCard";

vi.mock("canvas-confetti", () => {
  const confettiFn = vi.fn(() => null);
  const confettiMock = Object.assign(confettiFn, {
    create: vi.fn(() => confettiFn),
  });
  return {
    default: confettiMock,
  };
});

vi.mock("qrcode", () => ({
  default: {
    toCanvas: vi.fn(async () => undefined),
  },
}));

function buildTeamRoom(phase: "results" | "podium") {
  const room = createRoomState("TEAM01", {
    country: "US",
    hostPlays: true,
    roundsCount: 3,
    teamMode: true,
  });
  room.phase = phase;
  room.round = phase === "podium" ? 3 : 2;
  room.teams = {
    t_alpha: { id: "t_alpha", name: "Alpha", color: "amber" },
    t_beta: { id: "t_beta", name: "Beta", color: "cobalt" },
  };
  room.players["p_host"] = {
    id: "p_host",
    nickname: "Alice",
    score: 240,
    isBot: false,
    isHost: true,
    connected: true,
    streak: 2,
    validRounds: 2,
    firstPlaceCount: 1,
    bestRarityCount: 12,
    joinedMidRound: false,
    teamId: "t_alpha",
  };
  room.players["p_guest"] = {
    id: "p_guest",
    nickname: "Bob",
    score: 180,
    isBot: false,
    isHost: false,
    connected: true,
    streak: 1,
    validRounds: 2,
    firstPlaceCount: 0,
    bestRarityCount: 40,
    joinedMidRound: false,
    teamId: "t_beta",
  };
  room.players["p_bot"] = {
    id: "p_bot",
    nickname: "Cara",
    score: 150,
    isBot: true,
    isHost: false,
    connected: true,
    streak: 0,
    validRounds: 2,
    firstPlaceCount: 0,
    bestRarityCount: 70,
    joinedMidRound: false,
    teamId: "t_alpha",
  };
  room.players["p_bot2"] = {
    id: "p_bot2",
    nickname: "Dan",
    score: 110,
    isBot: true,
    isHost: false,
    connected: true,
    streak: 0,
    validRounds: 2,
    firstPlaceCount: 0,
    bestRarityCount: 95,
    joinedMidRound: false,
    teamId: "t_beta",
  };
  return room;
}

describe("createAccessibleTablist", () => {
  let root: HTMLElement;

  beforeEach(async () => {
    resetI18nForTests();
    await setLocale("en");
    document.documentElement.setAttribute("dir", "ltr");
    root = document.createElement("div");
    document.body.replaceChildren(root);
  });

  afterEach(() => {
    resetI18nForTests();
    document.documentElement.removeAttribute("dir");
    document.body.replaceChildren();
  });

  it("manages multi-panel ARIA wiring, click activation, roving tabindex, and LTR arrow/Home/End navigation", () => {
    const panelA = el("div", { id: "panel-a", text: "Panel A" });
    const panelB = el("div", { id: "panel-b", text: "Panel B" });
    const panelC = el("div", { id: "panel-c", text: "Panel C" });
    const onChange = vi.fn();

    const tablist = createAccessibleTablist<"a" | "b" | "c">({
      id: "test-tablist",
      className: "flex",
      ariaLabel: "Sections",
      value: "a",
      activeTabClass: "tab-active",
      inactiveTabClass: "tab-inactive",
      tabs: [
        { value: "a", id: "tab-a", panel: panelA, content: ["A"] },
        { value: "b", id: "tab-b", panel: panelB, content: ["B"] },
        { value: "c", id: "tab-c", panel: panelC, content: ["C"] },
      ],
      onChange,
    });

    root.append(tablist.element, panelA, panelB, panelC);

    const btnA = tablist.buttons.get("a")!;
    const btnB = tablist.buttons.get("b")!;
    const btnC = tablist.buttons.get("c")!;

    expect(tablist.element.getAttribute("role")).toBe("tablist");
    expect(tablist.element.getAttribute("aria-label")).toBe("Sections");
    expect(btnA.getAttribute("role")).toBe("tab");
    expect(btnA.getAttribute("aria-selected")).toBe("true");
    expect(btnA.getAttribute("aria-controls")).toBe("panel-a");
    expect(btnA.tabIndex).toBe(0);
    expect(btnB.getAttribute("aria-selected")).toBe("false");
    expect(btnB.getAttribute("aria-controls")).toBe("panel-b");
    expect(btnB.tabIndex).toBe(-1);
    expect(panelA.getAttribute("role")).toBe("tabpanel");
    expect(panelA.getAttribute("aria-labelledby")).toBe("tab-a");
    expect(panelA.hidden).toBe(false);
    expect(panelB.hidden).toBe(true);
    expect(panelC.hidden).toBe(true);

    // Clicking active tab does not fire redundant onChange
    btnA.click();
    expect(onChange).not.toHaveBeenCalled();

    // Clicking tab B switches selection and panels
    btnB.click();
    expect(onChange).toHaveBeenCalledWith("b");
    expect(btnB.getAttribute("aria-selected")).toBe("true");
    expect(btnB.tabIndex).toBe(0);
    expect(btnA.tabIndex).toBe(-1);
    expect(panelA.hidden).toBe(true);
    expect(panelB.hidden).toBe(false);

    // LTR ArrowRight moves B -> C and transfers focus
    btnB.focus();
    btnB.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    expect(document.activeElement).toBe(btnC);
    expect(btnC.getAttribute("aria-selected")).toBe("true");
    expect(panelC.hidden).toBe(false);

    // LTR ArrowRight wraps C -> A
    btnC.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    expect(document.activeElement).toBe(btnA);
    expect(btnA.getAttribute("aria-selected")).toBe("true");

    // LTR ArrowLeft wraps A -> C
    btnA.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
    expect(document.activeElement).toBe(btnC);

    // Home -> A, End -> C
    btnC.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true }));
    expect(document.activeElement).toBe(btnA);
    expect(btnA.getAttribute("aria-selected")).toBe("true");

    btnA.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true }));
    expect(document.activeElement).toBe(btnC);
    expect(btnC.getAttribute("aria-selected")).toBe("true");

    // Modified shortcut (Alt+ArrowLeft) is ignored
    onChange.mockClear();
    btnC.dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowLeft", altKey: true, bubbles: true }),
    );
    expect(onChange).not.toHaveBeenCalled();
    expect(btnC.getAttribute("aria-selected")).toBe("true");
  });

  it("reverses ArrowLeft and ArrowRight in RTL direction", () => {
    const rtlContainer = el("div", { attrs: { dir: "rtl" } });
    const sharedPanel = el("div", { id: "rtl-panel" });
    const onChange = vi.fn();

    const tablist = createAccessibleTablist<"first" | "second" | "third">({
      id: "rtl-tablist",
      className: "flex",
      ariaLabel: "RTL Tabs",
      value: "first",
      panel: sharedPanel,
      activeTabClass: "active",
      inactiveTabClass: "inactive",
      tabs: [
        { value: "first", id: "rtl-tab-1", content: ["1"] },
        { value: "second", id: "rtl-tab-2", content: ["2"] },
        { value: "third", id: "rtl-tab-3", content: ["3"] },
      ],
      onChange,
    });

    rtlContainer.append(tablist.element, sharedPanel);
    root.appendChild(rtlContainer);

    const btn1 = tablist.buttons.get("first")!;
    const btn2 = tablist.buttons.get("second")!;
    const btn3 = tablist.buttons.get("third")!;

    expect(sharedPanel.getAttribute("role")).toBe("tabpanel");
    expect(sharedPanel.getAttribute("aria-labelledby")).toBe("rtl-tab-1");
    expect(btn1.getAttribute("aria-controls")).toBe("rtl-panel");
    expect(btn2.getAttribute("aria-controls")).toBe("rtl-panel");

    // In RTL, ArrowLeft advances to the next tab (first -> second)
    btn1.focus();
    btn1.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
    expect(document.activeElement).toBe(btn2);
    expect(sharedPanel.getAttribute("aria-labelledby")).toBe("rtl-tab-2");

    // In RTL, ArrowRight retreats to the previous tab (second -> first)
    btn2.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    expect(document.activeElement).toBe(btn1);
    expect(sharedPanel.getAttribute("aria-labelledby")).toBe("rtl-tab-1");

    // In RTL, ArrowRight from first wraps to third
    btn1.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    expect(document.activeElement).toBe(btn3);
    expect(sharedPanel.getAttribute("aria-labelledby")).toBe("rtl-tab-3");

    // setPanelActive(false) removes tabpanel role and aria-labelledby
    tablist.setPanelActive(false);
    expect(sharedPanel.getAttribute("role")).toBeNull();
    expect(sharedPanel.getAttribute("aria-labelledby")).toBeNull();

    // setValue updates state and moves focus without firing onChange
    onChange.mockClear();
    tablist.setPanelActive(true);
    tablist.setValue("second", { focus: true });
    expect(onChange).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(btn2);
    expect(sharedPanel.getAttribute("role")).toBe("tabpanel");
    expect(sharedPanel.getAttribute("aria-labelledby")).toBe("rtl-tab-2");
  });
});

describe("Screen accessibility fixes (tablist, disclosure, untimed timer)", () => {
  let root: HTMLElement;

  beforeEach(async () => {
    resetI18nForTests();
    await setLocale("en");
    document.documentElement.setAttribute("dir", "ltr");
    root = document.createElement("div");
    document.body.replaceChildren(root);
  });

  afterEach(() => {
    resetI18nForTests();
    document.documentElement.removeAttribute("dir");
    document.body.replaceChildren();
  });

  it("leaderboardCard wires keyboard tablist navigation and conditional tabpanel wrapper without overriding <ol>", () => {
    const teamRoom = buildTeamRoom("results");
    const card = createLeaderboardCard({
      initialRoom: teamRoom,
      localPlayerId: "p_host",
      previousRanks: new Map(),
      canHostKick: false,
      getFallbackFocusTarget: () => null,
      onArmKick: vi.fn(),
    });
    root.appendChild(card.element);

    const teamTab = root.querySelector<HTMLButtonElement>("#btn-results-tab-team")!;
    const individualTab = root.querySelector<HTMLButtonElement>("#btn-results-tab-individual")!;
    const panel = root.querySelector<HTMLElement>("#results-standings-panel")!;
    const list = panel.querySelector<HTMLOListElement>("ol")!;

    expect(teamTab.getAttribute("aria-selected")).toBe("true");
    expect(teamTab.tabIndex).toBe(0);
    expect(individualTab.tabIndex).toBe(-1);
    expect(teamTab.getAttribute("aria-controls")).toBe("results-standings-panel");
    expect(individualTab.getAttribute("aria-controls")).toBe("results-standings-panel");
    expect(panel.getAttribute("role")).toBe("tabpanel");
    expect(panel.getAttribute("aria-labelledby")).toBe("btn-results-tab-team");
    expect(list.getAttribute("role")).toBeNull();
    expect(list.querySelectorAll("li[data-leaderboard-team-id]").length).toBe(2);

    // ArrowRight switches to individual standings and moves focus
    teamTab.focus();
    teamTab.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    expect(document.activeElement).toBe(individualTab);
    expect(individualTab.getAttribute("aria-selected")).toBe("true");
    expect(individualTab.tabIndex).toBe(0);
    expect(teamTab.tabIndex).toBe(-1);
    expect(panel.getAttribute("aria-labelledby")).toBe("btn-results-tab-individual");
    expect(list.querySelectorAll("li[data-leaderboard-player-id]").length).toBe(4);

    // Home returns to team standings
    individualTab.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true }));
    expect(document.activeElement).toBe(teamTab);
    expect(panel.getAttribute("aria-labelledby")).toBe("btn-results-tab-team");

    // When Team Mode is off, wrapper removes role="tabpanel" and aria-labelledby while <ol> remains intact
    const soloRoom = createRoomState("SOLO01", { country: "US", teamMode: false });
    soloRoom.phase = "results";
    soloRoom.players = { p_host: teamRoom.players["p_host"]! };
    card.render(soloRoom);

    expect(root.querySelector<HTMLElement>("#results-standings-tabs")?.hidden).toBe(true);
    expect(panel.getAttribute("role")).toBeNull();
    expect(panel.getAttribute("aria-labelledby")).toBeNull();
    expect(list.getAttribute("role")).toBeNull();

    card.dispose();
  });

  it("podium screen wires keyboard tablist navigation and tabpanel attributes on #podium-grid in Team Mode", () => {
    const teamRoom = buildTeamRoom("podium");
    const view = createPodiumScreen(
      teamRoom,
      "host",
      "p_host",
      "https://example.test",
      {
        onPlayAgain: vi.fn(),
        onReturnHome: vi.fn(),
        onSendReaction: vi.fn(),
        onPlayCue: vi.fn(),
        onNotify: vi.fn(),
      },
      { suppressCelebration: true, locale: "en" },
    );
    root.appendChild(view.element);

    const teamTab = root.querySelector<HTMLButtonElement>("#btn-podium-tab-team")!;
    const individualTab = root.querySelector<HTMLButtonElement>("#btn-podium-tab-individual")!;
    const podiumGrid = root.querySelector<HTMLElement>("#podium-grid")!;
    const standingsCard = root.querySelector<HTMLElement>("#podium-standings-card")!;

    expect(teamTab.getAttribute("aria-selected")).toBe("true");
    expect(teamTab.tabIndex).toBe(0);
    expect(individualTab.tabIndex).toBe(-1);
    expect(teamTab.getAttribute("aria-controls")).toBe("podium-grid");
    expect(individualTab.getAttribute("aria-controls")).toBe("podium-grid");
    expect(podiumGrid.getAttribute("role")).toBe("tabpanel");
    expect(podiumGrid.getAttribute("aria-labelledby")).toBe("btn-podium-tab-team");
    expect(podiumGrid.getAttribute("aria-label")).toBeNull();
    expect(standingsCard.textContent).toContain("Alpha");

    // Keyboard ArrowRight switches to individual podium and standings
    teamTab.focus();
    teamTab.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    expect(document.activeElement).toBe(individualTab);
    expect(individualTab.getAttribute("aria-selected")).toBe("true");
    expect(individualTab.tabIndex).toBe(0);
    expect(teamTab.tabIndex).toBe(-1);
    expect(podiumGrid.getAttribute("aria-labelledby")).toBe("btn-podium-tab-individual");
    expect(podiumGrid.textContent).toContain("Alice");

    // Keyboard Home returns to team view
    individualTab.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true }));
    expect(document.activeElement).toBe(teamTab);
    expect(podiumGrid.getAttribute("aria-labelledby")).toBe("btn-podium-tab-team");

    view.dispose?.();
  });

  it("customRuleDrawer omits aria-haspopup on #btn-custom-preset-share-more while keeping disclosure semantics", () => {
    const room = createRoomState("RULE01", {
      country: "US",
      hostPlays: true,
      constraintMode: "custom",
      customConstraintPool: [...getAllActiveConstraintIds("US")],
    });
    const lobby = createLobbyScreen(
      room,
      "host",
      "p_host",
      "ready",
      "https://example.test",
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
    );
    root.appendChild(lobby.element);

    const moreBtn = root.querySelector<HTMLButtonElement>("#btn-custom-preset-share-more")!;
    const overflow = root.querySelector<HTMLElement>("#custom-preset-share-overflow")!;

    expect(moreBtn.getAttribute("aria-haspopup")).toBeNull();
    expect(moreBtn.getAttribute("aria-expanded")).toBe("false");
    expect(moreBtn.getAttribute("aria-controls")).toBe("custom-preset-share-overflow");

    moreBtn.click();
    expect(moreBtn.getAttribute("aria-expanded")).toBe("true");
    expect(overflow.hidden).toBe(false);

    const waBtn = overflow.querySelector<HTMLButtonElement>("#btn-share-preset-whatsapp")!;
    waBtn.focus();
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(moreBtn.getAttribute("aria-expanded")).toBe("false");
    expect(overflow.hidden).toBe(true);
    expect(document.activeElement).toBe(moreBtn);

    lobby.dispose();
  });

  it("input screen omits aria-label on untimed #timer-pill and exposes untimedAria via .sr-only", () => {
    const room = createRoomState("UNT01", {
      country: "US",
      hostPlays: true,
      roundDurationSec: 0,
    });
    room.phase = "input";
    room.round = 1;
    room.roundTotalDurationMs = 0;
    room.roundRemainingMs = 0;
    room.constraint = "starts_a";
    room.players["p_host"] = {
      id: "p_host",
      nickname: "Alice",
      score: 0,
      isBot: false,
      isHost: true,
      connected: true,
      streak: 0,
      validRounds: 0,
      firstPlaceCount: 0,
      bestRarityCount: null,
      joinedMidRound: false,
    };

    const view = createInputScreen(
      room,
      "host",
      "p_host",
      {
        onSubmitGuess: vi.fn(),
        onFinishRoundEarly: vi.fn(),
        onKickPlayer: vi.fn(),
        onTogglePause: vi.fn(),
        onExtendTimer: vi.fn(),
      },
      { soloMode: true, locale: "en" },
    );
    root.appendChild(view.element);

    const timerPill = root.querySelector<HTMLElement>("#timer-pill")!;
    const srOnly = timerPill.querySelector<HTMLElement>(".sr-only");
    const visibleBadge = timerPill.querySelector<HTMLElement>('span[aria-hidden="true"]');

    expect(timerPill.getAttribute("aria-label")).toBeNull();
    expect(srOnly?.textContent).toBe(t("input.untimedAria"));
    expect(visibleBadge?.textContent).toBe(t("input.untimedBadge"));

    view.dispose();
  });
});
