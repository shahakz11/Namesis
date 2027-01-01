import QRCode from "qrcode";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoomState } from "@/engine/room";
import { createClientTransport } from "@/network/clientTransport";
import type { RoomState } from "@/types";
import {
  installUiTestLifecycle,
  MOCK_INSIGHTS_MAP,
  makePlayer,
} from "../../tests/helpers/uiTestHarness";
import type { NameInsights } from "../data/nameInsights";
import { mountNamesisApp } from "./app";
import { buildNameInsightsBody } from "./components/nameInsights/nameInsightsCard";
import { openDailySummaryModal, openRoomInviteModal } from "./modals";
import { createInputScreen } from "./screens/input";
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

describe("Winner Name Insights Decades, USA SSA & Sync Controls", () => {
  let root: HTMLElement;

  beforeEach(() => {
    root = document.createElement("div");
    document.body.appendChild(root);
  });

  afterEach(() => {
    root.remove();
  });

  it('isolates sub-1% shares in <bdi dir="ltr"> and renders <1% instead of 0% for non-zero gender counts', () => {
    const skewedSample: NameInsights = {
      name: "דוד",
      total: 97354,
      gender: { male: 97334, female: 20 },
      sectors: { jewish: 97000, muslim: 200, christian: 100, druze: 54 },
      decades: [
        { label: "שנות ה-50", shortLabel: "50׳", startYear: 1949, endYear: 1959, count: 12000 },
        { label: "שנות ה-60", shortLabel: "60׳", startYear: 1960, endYear: 1969, count: 14000 },
      ],
      peakYear: 1962,
      peakYearCount: 1800,
    };

    const body = buildNameInsightsBody(skewedSample);
    root.appendChild(body);

    // Non-zero sub-1% gender count renders <1% instead of 0%
    expect(body.textContent).toContain("בנים 100% (97,334)");
    expect(body.textContent).toContain("בנות <1% (20)");
    expect(body.textContent).not.toContain("בנות 0% (20)");

    // Gender bar aria-label uses formatted share strings directly without duplicate percent words
    const genderBar = body.querySelector('[data-gender-segment="male"]')?.parentElement;
    expect(genderBar?.getAttribute("role")).toBe("img");
    expect(genderBar?.getAttribute("aria-label")).toBe("פיצול מגדרי: בנים 100%, בנות <1%");

    // Both gender rows and sector chips wrap percentages in <bdi dir="ltr">
    const genderBdis = Array.from(
      genderBar?.nextElementSibling?.querySelectorAll<HTMLElement>("bdi") ?? [],
    );
    expect(genderBdis.map((el) => ({ dir: el.getAttribute("dir"), text: el.textContent }))).toEqual(
      [
        { dir: "ltr", text: "100%" },
        { dir: "ltr", text: "<1%" },
      ],
    );

    const muslimBdi = body.querySelector<HTMLElement>('[data-sector-chip="muslim"] bdi');
    const christianBdi = body.querySelector<HTMLElement>('[data-sector-chip="christian"] bdi');
    const druzeBdi = body.querySelector<HTMLElement>('[data-sector-chip="druze"] bdi');
    expect(muslimBdi?.getAttribute("dir")).toBe("ltr");
    expect(muslimBdi?.textContent).toBe("<1%");
    expect(christianBdi?.getAttribute("dir")).toBe("ltr");
    expect(christianBdi?.textContent).toBe("<1%");
    expect(druzeBdi?.getAttribute("dir")).toBe("ltr");
    expect(druzeBdi?.textContent).toBe("<1%");
  });

  it("clamps the בעשור peak decade label inside the 0..360 SVG viewBox across all 8 decade positions", () => {
    const baseDecades = MOCK_INSIGHTS_MAP["עתליה"]!.decades;

    for (let peakIdx = 0; peakIdx < baseDecades.length; peakIdx += 1) {
      const decades = baseDecades.map((d, idx) => ({
        ...d,
        count: idx === peakIdx ? 2458 : 100,
      }));

      const body = buildNameInsightsBody({
        ...MOCK_INSIGHTS_MAP["עתליה"]!,
        decades,
      });
      const peakLabel = body.querySelector<SVGTextElement>("[data-peak-decade-label]");
      expect(peakLabel).not.toBeNull();
      expect(peakLabel?.textContent).toBe("2,458 בעשור");

      const x = Number(peakLabel?.getAttribute("x"));
      expect(x).toBeGreaterThanOrEqual(54);
      expect(x).toBeLessThanOrEqual(306);
    }
  });

  it("renders USA SSA insights in Results and Podium with gender split, peak year, 1880–2025 chart, SSA attribution, and zero sector or CBS/למ״ס copy", async () => {
    const usDecades: NameInsights["decades"] = [
      { label: "1880s", shortLabel: "1880s", startYear: 1880, endYear: 1889, count: 91668 },
      { label: "1890s", shortLabel: "1890s", startYear: 1890, endYear: 1899, count: 131136 },
      { label: "1900s", shortLabel: "1900s", startYear: 1900, endYear: 1909, count: 161500 },
      { label: "1910s", shortLabel: "1910s", startYear: 1910, endYear: 1919, count: 478641 },
      { label: "1920s", shortLabel: "1920s", startYear: 1920, endYear: 1929, count: 701742 },
      { label: "1930s", shortLabel: "1930s", startYear: 1930, endYear: 1939, count: 572959 },
      { label: "1940s", shortLabel: "1940s", startYear: 1940, endYear: 1949, count: 640044 },
      { label: "1950s", shortLabel: "1950s", startYear: 1950, endYear: 1959, count: 625525 },
      { label: "1960s", shortLabel: "1960s", startYear: 1960, endYear: 1969, count: 356013 },
      { label: "1970s", shortLabel: "1970s", startYear: 1970, endYear: 1979, count: 127700 },
      { label: "1980s", shortLabel: "1980s", startYear: 1980, endYear: 1989, count: 94156 },
      { label: "1990s", shortLabel: "1990s", startYear: 1990, endYear: 1999, count: 72169 },
      { label: "2000s", shortLabel: "2000s", startYear: 2000, endYear: 2009, count: 48673 },
      { label: "2010s", shortLabel: "2010s", startYear: 2010, endYear: 2019, count: 25667 },
      { label: "2020s", shortLabel: "2020s", startYear: 2020, endYear: 2025, count: 12961 },
    ];
    const maryInsights: NameInsights = {
      name: "Mary",
      country: "US",
      total: 4140554,
      gender: { male: 15165, female: 4125389 },
      decades: usDecades,
      peakYear: 1921,
      peakYearCount: 73985,
    };

    const { loadNameInsights: mockedLoad, preloadNameInsights: mockedPreload } = await import(
      "@/data/nameInsights"
    );
    vi.mocked(mockedLoad).mockClear();
    vi.mocked(mockedPreload).mockClear();
    vi.mocked(mockedLoad).mockImplementation(async (name, country) => {
      if (name === "Mary" && country === "US") return maryInsights;
      return MOCK_INSIGHTS_MAP[name] ?? null;
    });

    // Results screen for a US room
    const usRoom = createRoomState("USINS", { hostPlays: false, country: "US" });
    usRoom.players["p1"] = makePlayer({ id: "p1", nickname: "Alice", score: 100 });
    usRoom.roundResults[1] = [
      {
        playerId: "p1",
        nickname: "Alice",
        submittedName: "Mary",
        canonicalName: "Mary",
        count: 4140554,
        status: "valid",
        rank: 1,
        basePoints: 100,
        rarityBonus: 0,
        points: 100,
        rarityTier: null,
        rarityPct: 99,
        source: "local_db",
      },
    ];

    const resultsView = createResultsScreen(usRoom, "host", null, new Map(), {
      onNextRound: vi.fn(),
      onPlayCue: vi.fn(),
    });
    root.replaceChildren(resultsView.element);
    await Promise.resolve();
    await Promise.resolve();

    expect(mockedPreload).toHaveBeenCalledWith("Mary", "US");
    expect(mockedLoad).toHaveBeenCalledWith("Mary", "US");

    const resultsCard = root.querySelector<HTMLElement>("#winner-insights-card");
    expect(resultsCard).not.toBeNull();
    expect(resultsCard?.querySelector("[data-insights-sector-section]")).toBeNull();
    expect(resultsCard?.querySelector("[data-sector-chip]")).toBeNull();
    expect(resultsCard?.querySelector("[data-insights-trend-section]")).not.toBeNull();
    expect(resultsCard?.textContent).toContain("4,140,554");
    expect(resultsCard?.textContent).toContain("1921");
    expect(resultsCard?.textContent).toContain("1880");
    expect(resultsCard?.textContent).toContain("2025");
    expect(resultsCard?.textContent).toContain("נתוני הביטוח הלאומי האמריקאי (SSA)");
    expect(resultsCard?.textContent).toContain("מקור: SSA (1880–2025)");
    expect(resultsCard?.textContent).not.toContain("למ״ס");
    expect(resultsCard?.textContent).not.toContain("CBS");
    resultsView.dispose();

    // Podium screen for a US room
    vi.mocked(mockedLoad).mockClear();
    vi.mocked(mockedPreload).mockClear();
    usRoom.phase = "podium";
    usRoom.rarestOverall = {
      playerId: "p1",
      name: "Mary",
      count: 4140554,
      nickname: "Alice",
      round: 1,
    };
    const podiumView = createPodiumScreen(usRoom, "host", null, "https://namesis.app/?room=USINS", {
      onPlayAgain: vi.fn(),
      onReturnHome: vi.fn(),
      onNotify: vi.fn(),
      onPlayCue: vi.fn(),
    });
    root.replaceChildren(podiumView.element);
    await Promise.resolve();
    await Promise.resolve();

    const inspectBtn = root.querySelector<HTMLButtonElement>('[data-podium-inspect-name="Mary"]');
    expect(inspectBtn).not.toBeNull();
    expect(inspectBtn?.textContent).toContain("נתוני SSA");
    expect(inspectBtn?.textContent).not.toContain("למ״ס");
    inspectBtn?.click();
    await Promise.resolve();
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));

    expect(mockedLoad).toHaveBeenCalledWith("Mary", "US");
    const podiumCard = root.querySelector<HTMLElement>("#podium-insights-card");
    expect(podiumCard).not.toBeNull();
    expect(podiumCard?.querySelector("[data-insights-sector-section]")).toBeNull();
    expect(podiumCard?.querySelector("[data-sector-chip]")).toBeNull();
    expect(podiumCard?.textContent).toContain("נתוני הביטוח הלאומי האמריקאי (SSA)");
    expect(podiumCard?.textContent).not.toContain("למ״ס");
    expect(podiumCard?.textContent).not.toContain("CBS");
    podiumView.dispose?.();
  });

  it("renders ET (US Eastern) timezone label in openDailySummaryModal for USA country", () => {
    const modal = openDailySummaryModal(root, {
      country: "US",
      result: {
        dateKey: "2026-04-01",
        puzzleNumber: 42,
        score: 240,
        rank: 1,
        rounds: ["legendary", "very_rare", "rare", "miss", "legendary"],
        completedAt: Date.UTC(2026, 3, 1, 15, 0, 0),
      },
      currentStreak: 3,
      bestStreak: 5,
      shareUrl: "https://namesis.app/",
      onNotify: vi.fn(),
    });

    expect(root.textContent).toContain("ET (US Eastern)");
    expect(root.textContent).not.toContain("שעון ישראל");
    modal.close();
  });

  it("ticks non-host client timer smoothly in BOTH countdown and input even with repeated stale SYNC_ROOM updates", () => {
    vi.useFakeTimers();
    const baseNow = 1_700_000_000_000;
    vi.setSystemTime(baseNow);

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

    const cleanup = mountNamesisApp(root);

    // Join room as non-host player
    const codeInput = root.querySelector<HTMLInputElement>("#inp-room")!;
    const nickInput = root.querySelector<HTMLInputElement>("#inp-nick")!;
    const joinForm = codeInput.closest("form")!;
    codeInput.value = "TMR99";
    nickInput.value = "יעל";
    joinForm.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));

    expect(capturedCallbacks).not.toBeNull();

    const makeSyncedRoom = (overrides: Partial<RoomState>): RoomState => {
      const r = createRoomState("TMR99", {
        hostPlays: false,
        countdownSec: 3,
        roundDurationSec: 30,
      });
      r.players["p_yael"] = makePlayer({ id: "p_yael", nickname: "יעל" });
      r.players["p_other"] = makePlayer({ id: "p_other", nickname: "תומר" });
      return { ...r, ...overrides };
    };

    // 1. Enter lobby via JOIN_ACK
    capturedCallbacks!.onJoinAck({
      type: "JOIN_ACK",
      accepted: true,
      playerId: "p_yael",
      assignedNickname: "יעל",
      room: makeSyncedRoom({ phase: "lobby", version: 1 }),
    });

    // 2. Host starts 3s countdown
    const countdownStart = Date.now();
    const countdownRoom = makeSyncedRoom({
      phase: "countdown",
      round: 1,
      roundToken: 1,
      version: 2,
      roundRemainingMs: 3000,
      roundEndsAt: countdownStart + 3000,
    });
    capturedCallbacks!.onRoomSync(countdownRoom, countdownStart);

    expect(root.querySelector("#countdown-number")?.textContent).toBe("3");

    // Simulate relay polling delivering the SAME stale roundRemainingMs=3000 every 750ms
    vi.advanceTimersByTime(750);
    capturedCallbacks!.onRoomSync(countdownRoom, Date.now());
    vi.advanceTimersByTime(450); // 1200ms elapsed -> ~1.8s left -> "2"
    expect(root.querySelector("#countdown-number")?.textContent).toBe("2");

    vi.advanceTimersByTime(300); // 1500ms elapsed
    capturedCallbacks!.onRoomSync(countdownRoom, Date.now());
    vi.advanceTimersByTime(700); // 2200ms elapsed -> ~0.8s left -> "1"
    expect(root.querySelector("#countdown-number")?.textContent).toBe("1");

    // 3. Host transitions to 30s input phase
    const inputStart = Date.now();
    const inputRoom = makeSyncedRoom({
      phase: "input",
      round: 1,
      roundToken: 1,
      version: 3,
      roundRemainingMs: 30_000,
      roundEndsAt: inputStart + 30_000,
    });
    capturedCallbacks!.onRoomSync(inputRoom, inputStart);

    const guessInput = root.querySelector<HTMLInputElement>("#inp-guess")!;
    expect(guessInput).not.toBeNull();
    guessInput.focus();
    guessInput.value = "עתליה";
    expect(root.querySelector("#timer-seconds")?.textContent).toBe("30");

    // Simulate 4 relay polls (every 750ms = 3000ms) with stale roundRemainingMs=30000
    for (let i = 0; i < 4; i++) {
      vi.advanceTimersByTime(750);
      capturedCallbacks!.onRoomSync(inputRoom, Date.now());
    }
    vi.advanceTimersByTime(200); // 3200ms elapsed -> 26.8s left -> "27"

    expect(root.querySelector("#timer-seconds")?.textContent).toBe("27");
    expect(root.querySelector<HTMLInputElement>("#inp-guess")).toBe(guessInput);
    expect(guessInput.value).toBe("עתליה");
    expect(document.activeElement).toBe(guessInput);

    cleanup();
    vi.useRealTimers();
  });

  it("skips DOM list rebuilds (replaceChildren) on equal-version SYNC_ROOM packets in lobby and input phases", () => {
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

    const cleanup = mountNamesisApp(root);

    const codeInput = root.querySelector<HTMLInputElement>("#inp-room")!;
    const nickInput = root.querySelector<HTMLInputElement>("#inp-nick")!;
    const joinForm = codeInput.closest("form")!;
    codeInput.value = "NODOM";
    nickInput.value = "יעל";
    joinForm.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));

    expect(capturedCallbacks).not.toBeNull();

    const baseUpdatedAt = 1_700_000_000_000;
    const makeSyncedRoom = (overrides: Partial<RoomState>): RoomState => {
      const r = createRoomState("NODOM", { hostPlays: false });
      r.players["p_yael"] = makePlayer({ id: "p_yael", nickname: "יעל" });
      r.players["p_other"] = makePlayer({ id: "p_other", nickname: "תומר" });
      r.updatedAt = baseUpdatedAt;
      return { ...r, ...overrides };
    };

    // 1. Mount lobby at version 1
    const lobbyV1 = makeSyncedRoom({ phase: "lobby", version: 1 });
    capturedCallbacks!.onJoinAck({
      type: "JOIN_ACK",
      accepted: true,
      playerId: "p_yael",
      assignedNickname: "יעל",
      room: lobbyV1,
    });

    const playerList = root.querySelector("#player-list")!;
    expect(playerList).not.toBeNull();
    const lobbyReplaceSpy = vi.spyOn(playerList, "replaceChildren");

    // Equal-version SYNC_ROOM packets must NOT rebuild lobby player list
    for (let i = 0; i < 5; i += 1) {
      capturedCallbacks!.onRoomSync({ ...lobbyV1 }, baseUpdatedAt + i * 750);
    }
    expect(lobbyReplaceSpy).toHaveBeenCalledTimes(0);

    // Version bump MUST still update lobby player list
    const lobbyV2 = makeSyncedRoom({ phase: "lobby", version: 2, updatedAt: baseUpdatedAt + 1000 });
    lobbyV2.players["p_third"] = makePlayer({ id: "p_third", nickname: "נועה" });
    capturedCallbacks!.onRoomSync(lobbyV2, baseUpdatedAt + 1000);
    expect(lobbyReplaceSpy).toHaveBeenCalledTimes(1);

    // 2. Transition to input phase at version 3
    const inputV3 = makeSyncedRoom({
      phase: "input",
      round: 1,
      roundToken: 1,
      version: 3,
      updatedAt: baseUpdatedAt + 2000,
      roundRemainingMs: 30_000,
      roundEndsAt: baseUpdatedAt + 32_000,
    });
    capturedCallbacks!.onRoomSync(inputV3, baseUpdatedAt + 2000);

    const chipsGrid = root.querySelector("#submission-status-chips")!;
    expect(chipsGrid).not.toBeNull();
    const chipsReplaceSpy = vi.spyOn(chipsGrid, "replaceChildren");
    const yaelChipBefore = chipsGrid.children[0];
    const otherChipBefore = chipsGrid.children[1];
    expect(yaelChipBefore).toBeDefined();
    expect(otherChipBefore).toBeDefined();

    // Equal-version SYNC_ROOM packets must NOT rebuild input player chips
    for (let i = 0; i < 5; i += 1) {
      capturedCallbacks!.onRoomSync({ ...inputV3 }, baseUpdatedAt + 2000 + i * 750);
    }
    expect(chipsReplaceSpy).toHaveBeenCalledTimes(0);
    expect(chipsGrid.children[0]).toBe(yaelChipBefore);
    expect(chipsGrid.children[1]).toBe(otherChipBefore);

    // Version bump with single-player submission patches only the changed chip node in place
    const inputV4 = makeSyncedRoom({
      phase: "input",
      round: 1,
      roundToken: 1,
      version: 4,
      updatedAt: baseUpdatedAt + 3000,
      submittedPlayerIds: ["p_other"],
      roundRemainingMs: 29_000,
      roundEndsAt: baseUpdatedAt + 32_000,
    });
    capturedCallbacks!.onRoomSync(inputV4, baseUpdatedAt + 3000);
    expect(chipsReplaceSpy).toHaveBeenCalledTimes(0);
    expect(chipsGrid.children[0]).toBe(yaelChipBefore);
    expect(chipsGrid.children[1]).not.toBe(otherChipBefore);
    expect(chipsGrid.children[1]?.textContent).toContain("תומר");
    expect(chipsGrid.children[1]?.textContent).toContain("הוגש");

    cleanup();
  });

  it("uses composited scaleX and dirty-checks timer text, urgency classes, and host disabled state on 10Hz ticks", () => {
    const room = createRoomState("TMR01", { hostPlays: true, roundDurationSec: 30 });
    room.phase = "input";
    room.round = 1;
    room.roundRemainingMs = 30_000;
    room.roundTotalDurationMs = 30_000;
    room.players["p1"] = makePlayer({ id: "p1", nickname: "מארח", isHost: true });
    room.players["p2"] = makePlayer({ id: "p2", nickname: "יעל" });

    const inputView = createInputScreen(room, "host", "p1", {
      onSubmitGuess: vi.fn(),
      onFinishRoundEarly: vi.fn(),
      onKickPlayer: vi.fn(),
    });
    root.appendChild(inputView.element);

    const timerSeconds = root.querySelector<HTMLElement>("#timer-seconds")!;
    const timerPill = root.querySelector<HTMLElement>("#timer-pill")!;
    const timerBarFill = root.querySelector<HTMLElement>("#timer-bar-fill")!;
    const earlyFinishBtn = root.querySelector<HTMLButtonElement>("#btn-finish-round-early")!;

    // Verify composited classes and initial scaleX(1)
    expect(timerBarFill.className).toContain("w-full");
    expect(timerBarFill.className).toContain("origin-left");
    expect(timerBarFill.className).toContain("rtl:origin-right");
    expect(timerBarFill.className).toContain("transition-transform");
    expect(timerBarFill.className).toContain("will-change-transform");
    expect(timerBarFill.style.transform).toBe("scaleX(1)");
    expect(timerBarFill.style.width).toBe("");

    const counts = {
      textContent: 0,
      pillClass: 0,
      barClass: 0,
      styleWidth: 0,
      styleTransform: 0,
      earlyDisabled: 0,
    };

    const spySetter = <T extends object, K extends keyof T>(obj: T, key: K, onSet: () => void) => {
      let proto: object | null = obj;
      let desc: PropertyDescriptor | undefined;
      while (proto && !desc) {
        desc = Object.getOwnPropertyDescriptor(proto, key);
        proto = Object.getPrototypeOf(proto);
      }
      if (!desc?.set || !desc?.get) throw new Error(`Missing accessor for ${String(key)}`);
      Object.defineProperty(obj, key, {
        configurable: true,
        get() {
          return desc!.get!.call(this);
        },
        set(val) {
          onSet();
          desc!.set!.call(this, val);
        },
      });
    };

    spySetter(timerSeconds, "textContent", () => {
      counts.textContent += 1;
    });
    spySetter(timerPill, "className", () => {
      counts.pillClass += 1;
    });
    spySetter(timerBarFill, "className", () => {
      counts.barClass += 1;
    });
    spySetter(timerBarFill.style, "width", () => {
      counts.styleWidth += 1;
    });
    spySetter(timerBarFill.style, "transform", () => {
      counts.styleTransform += 1;
    });
    spySetter(earlyFinishBtn, "disabled", () => {
      counts.earlyDisabled += 1;
    });

    // Sub-second ticks within second 30 (initial sec = 30, scale = 1)
    inputView.updateTimer(30_000, 30_000);
    expect(counts.textContent).toBe(0);
    expect(counts.pillClass).toBe(0);
    expect(counts.barClass).toBe(0);
    expect(counts.styleWidth).toBe(0);
    expect(counts.styleTransform).toBe(0);
    expect(counts.earlyDisabled).toBe(0);

    // 29.9s -> still 30s text, but scale changes to 0.997
    inputView.updateTimer(29_900, 30_000);
    expect(counts.textContent).toBe(0);
    expect(counts.pillClass).toBe(0);
    expect(counts.barClass).toBe(0);
    expect(counts.styleWidth).toBe(0);
    expect(counts.styleTransform).toBe(1);
    expect(timerBarFill.style.transform).toBe("scaleX(0.997)");
    expect(counts.earlyDisabled).toBe(0);

    // Repeated tick with identical rounded scale skips style.transform write
    inputView.updateTimer(29_900, 30_000);
    expect(counts.styleTransform).toBe(1);

    // Crossing 5s elapsed unlocks earlyFinishBtn exactly once
    inputView.updateTimer(25_000, 30_000);
    expect(earlyFinishBtn.disabled).toBe(false);
    expect(counts.earlyDisabled).toBe(1);
    inputView.updateTimer(24_900, 30_000);
    expect(counts.earlyDisabled).toBe(1);

    // Entering urgent <= 5s writes classes once and keeps them across sub-second urgent ticks
    inputView.updateTimer(5_000, 30_000);
    expect(timerPill.className).toContain("timer-urgent");
    expect(counts.pillClass).toBe(1);
    expect(counts.barClass).toBe(1);
    inputView.updateTimer(4_500, 30_000);
    inputView.updateTimer(3_200, 30_000);
    expect(counts.pillClass).toBe(1);
    expect(counts.barClass).toBe(1);

    // totalMs <= 0 renders scaleX(0) without NaN and disables early finish once
    inputView.updateTimer(0, 0);
    expect(timerBarFill.style.transform).toBe("scaleX(0)");
    expect(timerBarFill.style.transform).not.toContain("NaN");
    expect(counts.styleWidth).toBe(0);
    expect(earlyFinishBtn.disabled).toBe(true);
    expect(counts.earlyDisabled).toBe(2);

    // Finalizing patch keeps earlyFinishBtn disabled without redundant write
    room.phase = "finalizing";
    room.isFinalizingRound = true;
    inputView.patchRoom(room);
    expect(earlyFinishBtn.disabled).toBe(true);
    expect(counts.earlyDisabled).toBe(2);

    inputView.dispose();
  });

  it("reconciles keyed player chips across submissions, disconnects, reconnects, kicks, and finalizing while dirty-checking counters", () => {
    const onKickPlayer = vi.fn();
    const room = createRoomState("CHP01", { hostPlays: true, roundDurationSec: 30 });
    room.phase = "input";
    room.round = 1;
    room.roundRemainingMs = 30_000;
    room.roundTotalDurationMs = 30_000;
    room.players["p1"] = makePlayer({ id: "p1", nickname: "מארח", isHost: true });
    room.players["p2"] = makePlayer({ id: "p2", nickname: "יעל" });
    room.players["p3"] = makePlayer({ id: "p3", nickname: "תומר" });

    const inputView = createInputScreen(room, "host", "p1", {
      onSubmitGuess: vi.fn(),
      onFinishRoundEarly: vi.fn(),
      onKickPlayer,
    });
    root.appendChild(inputView.element);

    const chipsGrid = root.querySelector<HTMLElement>("#submission-status-chips")!;
    const submittedCounter = root.querySelector<HTMLElement>("#submitted-counter")!;
    const replaceChildrenSpy = vi.spyOn(chipsGrid, "replaceChildren");

    let counterWrites = 0;
    const textDesc = Object.getOwnPropertyDescriptor(Node.prototype, "textContent")!;
    Object.defineProperty(submittedCounter, "textContent", {
      configurable: true,
      get() {
        return textDesc.get!.call(this);
      },
      set(val) {
        counterWrites += 1;
        textDesc.set!.call(this, val);
      },
    });

    const chip1Initial = chipsGrid.children[0];
    const chip2Initial = chipsGrid.children[1];
    const chip3Initial = chipsGrid.children[2];

    // Identical patchRoom skips chip and counter writes completely
    inputView.patchRoom({ ...room });
    expect(counterWrites).toBe(0);
    expect(replaceChildrenSpy).toHaveBeenCalledTimes(0);
    expect(chipsGrid.children[0]).toBe(chip1Initial);
    expect(chipsGrid.children[1]).toBe(chip2Initial);
    expect(chipsGrid.children[2]).toBe(chip3Initial);

    // Single player submits -> only p2 chip is replaced, p1 and p3 keep exact DOM identity
    room.submittedPlayerIds = ["p2"];
    inputView.patchRoom(room);
    expect(counterWrites).toBe(1);
    expect(submittedCounter.textContent).toBe("הוגשו 1 מתוך 3");
    expect(replaceChildrenSpy).toHaveBeenCalledTimes(0);
    expect(chipsGrid.children[0]).toBe(chip1Initial);
    expect(chipsGrid.children[1]).not.toBe(chip2Initial);
    expect(chipsGrid.children[1]?.textContent).toContain("הוגש");
    expect(chipsGrid.children[2]).toBe(chip3Initial);

    const chip2Submitted = chipsGrid.children[1];

    // p3 disconnects -> only p3 chip is replaced (showing מנותק + host kick button)
    room.players["p3"] = { ...room.players["p3"]!, connected: false };
    inputView.patchRoom(room);
    expect(counterWrites).toBe(1); // count unchanged -> skipped
    expect(chipsGrid.children[0]).toBe(chip1Initial);
    expect(chipsGrid.children[1]).toBe(chip2Submitted);
    expect(chipsGrid.children[2]).not.toBe(chip3Initial);
    expect(chipsGrid.children[2]?.textContent).toContain("מנותק");

    const chip3Disconnected = chipsGrid.children[2];

    // p3 reconnects -> only p3 chip is replaced back to pending
    room.players["p3"] = { ...room.players["p3"]!, connected: true };
    inputView.patchRoom(room);
    expect(counterWrites).toBe(1);
    expect(chipsGrid.children[0]).toBe(chip1Initial);
    expect(chipsGrid.children[1]).toBe(chip2Submitted);
    expect(chipsGrid.children[2]).not.toBe(chip3Disconnected);
    expect(chipsGrid.children[2]?.textContent).not.toContain("מנותק");

    // p3 kicked mid-round -> p3 node removed, p1 and p2 keep exact DOM identity
    delete room.players["p3"];
    inputView.patchRoom(room);
    expect(counterWrites).toBe(2);
    expect(submittedCounter.textContent).toBe("הוגשו 1 מתוך 2");
    expect(chipsGrid.children.length).toBe(2);
    expect(chipsGrid.children[0]).toBe(chip1Initial);
    expect(chipsGrid.children[1]).toBe(chip2Submitted);

    // Finalizing transition with unchanged players skips chip rebuild and counter write
    room.phase = "finalizing";
    room.isFinalizingRound = true;
    inputView.patchRoom(room);
    expect(counterWrites).toBe(2);
    expect(replaceChildrenSpy).toHaveBeenCalledTimes(0);
    expect(chipsGrid.children[0]).toBe(chip1Initial);
    expect(chipsGrid.children[1]).toBe(chip2Submitted);

    inputView.dispose();
  });

  it("opens accessible mid-game invite modal from #btn-room-invite with QR, copy, share, and Escape focus restore", async () => {
    vi.useFakeTimers();
    const writeTextMock = vi.fn(async () => undefined);
    const shareMock = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: writeTextMock },
      configurable: true,
    });
    Object.defineProperty(navigator, "share", {
      value: shareMock,
      configurable: true,
    });

    const dispose = mountNamesisApp(root);

    // Hidden on Home screen
    const roomInviteBtn = root.querySelector<HTMLButtonElement>("#btn-room-invite");
    expect(roomInviteBtn).not.toBeNull();
    expect(roomInviteBtn?.tagName).toBe("BUTTON");
    expect(roomInviteBtn?.type).toBe("button");
    expect(roomInviteBtn?.className).toContain("min-h-[44px]");
    expect(roomInviteBtn?.hidden).toBe(true);

    // Enter a multiplayer host room: header invite pill stays hidden during lobby (inline card handles invite)
    root.querySelector<HTMLButtonElement>("#btn-create-room")!.click();
    expect(roomInviteBtn?.hidden).toBe(true);

    const roomCode = root.querySelector<HTMLElement>("#lobby-room-code")?.textContent?.trim() ?? "";
    expect(roomCode.length).toBeGreaterThanOrEqual(4);

    // Enable host plays, add bots, and start match -> header invite pill reappears on non-lobby phases
    root.querySelector<HTMLButtonElement>("#btn-toggle-host-plays")!.click();
    root.querySelector<HTMLButtonElement>("#btn-add-3-bots")!.click();
    root.querySelector<HTMLButtonElement>("#btn-start-game")!.click();
    expect(roomInviteBtn?.hidden).toBe(false);
    expect(roomInviteBtn?.querySelector("svg")).not.toBeNull();
    expect(roomInviteBtn?.textContent?.trim()).toBe(roomCode);
    expect(roomInviteBtn?.getAttribute("aria-label")).toContain(roomCode);
    await vi.advanceTimersByTimeAsync(3200);

    const guessInput = root.querySelector<HTMLInputElement>("#inp-guess");
    expect(guessInput).not.toBeNull();

    // Focus and click header room pill during active round
    roomInviteBtn!.focus();
    roomInviteBtn!.click();
    await vi.advanceTimersByTimeAsync(0);

    const dialog = root.querySelector<HTMLElement>('#modal-room-invite[role="dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.getAttribute("aria-modal")).toBe("true");
    expect(dialog?.getAttribute("aria-labelledby")).toBe("modal-room-invite-title");
    expect(dialog?.querySelector("#modal-invite-room-code")?.textContent).toBe(roomCode);

    const qrImg = dialog?.querySelector<HTMLImageElement>("#modal-invite-qr-img");
    expect(qrImg).not.toBeNull();
    expect(qrImg?.hidden).toBe(false);
    expect(qrImg?.src).toContain("data:image/png;base64,MOCK_QR");

    // Copy room code action & label-in-name alignment
    const modalCopyCodeBtn = dialog?.querySelector<HTMLButtonElement>("#btn-modal-copy-code");
    expect(modalCopyCodeBtn?.textContent?.trim()).toBe("העתק");
    expect(modalCopyCodeBtn?.getAttribute("aria-label")).toBe("העתק קוד חדר");
    expect(
      modalCopyCodeBtn
        ?.getAttribute("aria-label")
        ?.startsWith(modalCopyCodeBtn.textContent?.trim() ?? ""),
    ).toBe(true);
    modalCopyCodeBtn?.click();
    await Promise.resolve();
    expect(writeTextMock).toHaveBeenCalledWith(roomCode);

    // Copy invite link action
    dialog?.querySelector<HTMLButtonElement>("#btn-modal-copy-invite")?.click();
    await Promise.resolve();
    expect(writeTextMock).toHaveBeenCalledWith(expect.stringContaining(`?room=${roomCode}`));

    // Share action
    dialog?.querySelector<HTMLButtonElement>("#btn-modal-share-invite")?.click();
    await Promise.resolve();
    expect(shareMock).toHaveBeenCalledWith(
      expect.objectContaining({
        title: expect.stringContaining(roomCode),
        url: expect.stringContaining(`?room=${roomCode}`),
      }),
    );

    // Escape closes dialog, restores focus to #btn-room-invite, and keeps #inp-guess intact
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(root.querySelector("#modal-room-invite")).toBeNull();
    expect(document.activeElement).toBe(roomInviteBtn);
    expect(root.querySelector("#inp-guess")).toBe(guessInput);

    dispose();
    vi.useRealTimers();
  });

  it("closes invite modal on room exit and ignores stale pending QRCode.toDataURL resolution", async () => {
    let resolvePendingQr!: (url: string) => void;
    const qrMock = vi.mocked(QRCode.toDataURL);
    qrMock.mockImplementationOnce(
      () =>
        new Promise<string>((resolve) => {
          resolvePendingQr = resolve;
        }) as unknown as Promise<void>,
    );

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

    const cleanup = mountNamesisApp(root);

    // Join as non-host player into an active input round
    const codeInput = root.querySelector<HTMLInputElement>("#inp-room")!;
    const nickInput = root.querySelector<HTMLInputElement>("#inp-nick")!;
    codeInput.value = "LATE9";
    nickInput.value = "דני";
    codeInput
      .closest("form")!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));

    const activeRoom = createRoomState("LATE9", { hostPlays: false });
    activeRoom.phase = "input";
    activeRoom.players["p_dani"] = makePlayer({ id: "p_dani", nickname: "דני" });
    capturedCallbacks!.onJoinAck({
      type: "JOIN_ACK",
      accepted: true,
      playerId: "p_dani",
      assignedNickname: "דני",
      room: activeRoom,
    });

    // Open invite modal while QRCode.toDataURL is still pending
    root.querySelector<HTMLButtonElement>("#btn-room-invite")!.click();
    await vi.waitFor(() => {
      expect(typeof resolvePendingQr).toBe("function");
    });
    const qrImg = root.querySelector<HTMLImageElement>("#modal-invite-qr-img")!;
    expect(root.querySelector("#modal-room-invite")).not.toBeNull();
    expect(qrImg.hidden).toBe(true);

    // Kicked from room -> leaveToHome must close the invite modal
    capturedCallbacks!.onKicked("החדר נסגר");
    expect(root.querySelector("#modal-room-invite")).toBeNull();

    // Resolving the stale QR promise after modal close must be safely ignored
    resolvePendingQr("data:image/png;base64,STALE_QR");
    await Promise.resolve();
    await Promise.resolve();
    expect(qrImg.src).toBe("");
    expect(qrImg.hidden).toBe(true);

    cleanup();
  });

  it("shows fallback QR placeholder for empty baseUrl and localhost warning for localhost baseUrl in openRoomInviteModal", async () => {
    const onNotify = vi.fn();

    // Empty baseUrl -> fallback placeholder visible, QR image hidden
    const emptyModal = openRoomInviteModal(root, {
      roomCode: "EMPT1",
      baseUrl: "",
      onNotify,
    });
    expect(root.querySelector<HTMLImageElement>("#modal-invite-qr-img")?.hidden).toBe(true);
    expect(root.querySelector<HTMLElement>("#modal-invite-qr-placeholder")?.hidden).toBe(false);
    expect(root.querySelector<HTMLElement>("#modal-invite-local-warning")?.hidden).toBe(false);
    emptyModal.close();

    // Localhost baseUrl -> localhost warning visible, QR still generated
    const localModal = openRoomInviteModal(root, {
      roomCode: "LOCL1",
      baseUrl: "http://localhost:5173/",
      onNotify,
    });
    await vi.waitFor(() => {
      expect(root.querySelector<HTMLImageElement>("#modal-invite-qr-img")?.hidden).toBe(false);
    });
    expect(root.querySelector<HTMLElement>("#modal-invite-local-warning")?.hidden).toBe(false);
    localModal.close();

    // Public HTTPS baseUrl -> localhost warning hidden, QR visible
    const prodModal = openRoomInviteModal(root, {
      roomCode: "PROD1",
      baseUrl: "https://namesis.app/",
      onNotify,
    });
    await vi.waitFor(() => {
      expect(root.querySelector<HTMLImageElement>("#modal-invite-qr-img")?.hidden).toBe(false);
    });
    expect(root.querySelector<HTMLElement>("#modal-invite-local-warning")?.hidden).toBe(true);
    prodModal.close();
  });
});
