import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoomState } from "@/engine/room";
import { resetI18nForTests, setLocale, t } from "@/i18n";
import { saveHostSession } from "@/network/matchRecorder";
import { savePlayerSession } from "@/network/storage/sessions";
import {
  assertButtonAriaLabelsMatchVisibleText,
  getVisibleButtonText,
  installUiTestLifecycle,
  MOCK_INSIGHTS_MAP,
  makePlayer,
} from "../../tests/helpers/uiTestHarness";
import type { NameInsights } from "../data/nameInsights";
import { getActiveAnnouncerElement, mountAnnouncerScope } from "./announcer";
import { mountNamesisApp } from "./app";
import { AVATAR_COLOR_STYLES } from "./components/avatarBadge";
import { AVATAR_EMOJI_LABELS, createAvatarPicker, describeAvatar } from "./components/avatarPicker";
import { createNameInsightsCard } from "./components/nameInsights/nameInsightsCard";
import { nameInsightsCardLoader } from "./loaders/componentLoaders";
import { createHomeScreen } from "./screens/home";
import { createInputScreen } from "./screens/input";
import { createLobbyScreen } from "./screens/lobby";
import { createPodiumScreen } from "./screens/podium";
import { createResultsScreen } from "./screens/results";
import { createSwUpdateCoordinator } from "./swUpdate";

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

describe("WCAG 2.2 SC 2.5.3 Label in Name Guard", () => {
  let root: HTMLDivElement;

  beforeEach(() => {
    resetI18nForTests();
    root = document.createElement("div");
    document.body.appendChild(root);
    window.history.replaceState({}, "", "/");
    localStorage.clear();
    sessionStorage.clear();
  });

  afterEach(() => {
    root.remove();
    vi.useRealTimers();
    resetI18nForTests();
    window.history.replaceState({}, "", "/");
    localStorage.clear();
    sessionStorage.clear();
  });

  it("ensures every visible button[aria-label] with text across mounted screens satisfies WCAG 2.2 SC 2.5.3 Label in Name in both Hebrew and English", async () => {
    for (const locale of ["he", "en"] as const) {
      vi.useRealTimers();
      await setLocale(locale, { persist: false });
      localStorage.clear();
      sessionStorage.clear();
      root.replaceChildren();

      vi.useFakeTimers();
      const now = Date.now();
      const savedRoom = createRoomState("LBL99", { hostPlays: true });
      savedRoom.phase = "input";
      savedRoom.round = 1;
      savedRoom.players["host_LBL99"] = makePlayer({
        id: "host_LBL99",
        nickname: "דני",
        isHost: true,
        score: 100,
      });
      saveHostSession({
        roomCode: "LBL99",
        relayHostToken: "tok_lbl_guard",
        hostNickname: "דני",
        localPlayerId: "host_LBL99",
        room: savedRoom,
        savedAt: now,
      });
      savePlayerSession({
        roomCode: "LBL88",
        playerId: "p_lbl_1",
        nickname: "נועה",
        savedAt: now,
      });

      // 1. Home screen (including both host-resume and player-resume banners)
      const dispose = mountNamesisApp(root);
      expect(root.querySelector("#btn-dismiss-resume-host")).not.toBeNull();
      expect(root.querySelector("#btn-dismiss-resume")).not.toBeNull();
      assertButtonAriaLabelsMatchVisibleText(root, `home (${locale})`);

      // 2. Host Lobby screen (including #btn-exit-room)
      root.querySelector<HTMLButtonElement>("#btn-create-room")!.click();
      const exitRoomBtn = root.querySelector<HTMLButtonElement>("#btn-exit-room")!;
      expect(exitRoomBtn).not.toBeNull();
      expect(
        exitRoomBtn.getAttribute("aria-label")?.startsWith(getVisibleButtonText(exitRoomBtn)),
      ).toBe(true);
      assertButtonAriaLabelsMatchVisibleText(root, `lobby (${locale})`);

      // 3. Active Round Input screen (host controls including #btn-extend-timer)
      root.querySelector<HTMLButtonElement>("#btn-add-3-bots")!.click();
      root.querySelector<HTMLButtonElement>("#btn-start-game")!.click();
      vi.advanceTimersByTime(3100);
      const extendTimerBtn = root.querySelector<HTMLButtonElement>("#btn-extend-timer")!;
      expect(extendTimerBtn).not.toBeNull();
      expect(
        extendTimerBtn.getAttribute("aria-label")?.startsWith(getVisibleButtonText(extendTimerBtn)),
      ).toBe(true);
      assertButtonAriaLabelsMatchVisibleText(root, `input (${locale})`);

      // 4. Results screen
      root.querySelector<HTMLButtonElement>("#btn-finish-round-early")!.click();
      await vi.advanceTimersByTimeAsync(100);
      assertButtonAriaLabelsMatchVisibleText(root, `results (${locale})`);

      dispose();

      // 5. Podium screen
      const podiumRoom = createRoomState("POD99", { hostPlays: true });
      podiumRoom.phase = "podium";
      podiumRoom.players["p1"] = makePlayer({
        id: "p1",
        nickname: "יעל",
        isHost: true,
        score: 150,
      });
      const podiumView = createPodiumScreen(
        podiumRoom,
        "host",
        "p1",
        "https://namesis.app/?room=POD99",
        {
          onPlayAgain: vi.fn(),
          onReturnHome: vi.fn(),
          onNotify: vi.fn(),
          onPlayCue: vi.fn(),
        },
      );
      root.replaceChildren(podiumView.element);
      assertButtonAriaLabelsMatchVisibleText(root, `podium (${locale})`);
      podiumView.dispose?.();
    }
  });

  it("ensures conditional PWA install, service-worker update, and insights retry buttons start their aria-label with exact visible text in both Hebrew and English", async () => {
    const expectedLabels = {
      he: {
        homeInstall: "התקינו את Namesis",
        podiumDismiss: "לא עכשיו",
        updateAction: "עדכון עכשיו",
        insightsRetry: "נסה שוב",
      },
      en: {
        homeInstall: "Install Namesis",
        podiumDismiss: "Not now",
        updateAction: "Update now",
        insightsRetry: "Try again",
      },
    } as const;

    for (const locale of ["he", "en"] as const) {
      await setLocale(locale, { persist: false });
      localStorage.clear();
      sessionStorage.clear();
      root.replaceChildren();

      const expected = expectedLabels[locale];

      // 1. Home screen install button: native and iOS Safari modes
      const homeView = createHomeScreen(
        {
          initialRoomCode: "",
          initialNickname: "",
          isDeepLinked: false,
          isJoining: false,
          errorMessage: "",
          installMode: "native",
        },
        {
          onSoloQuickPlay: vi.fn(),
          onCreateHostRoom: vi.fn(),
          onJoinRoom: vi.fn(),
          onClearDeepLink: vi.fn(),
          onInstallClick: vi.fn(),
        },
      );
      root.replaceChildren(homeView.element);

      const homeInstallBtn = root.querySelector<HTMLButtonElement>("#btn-home-install")!;
      expect(homeInstallBtn).not.toBeNull();
      expect(homeInstallBtn.closest("[hidden]")).toBeNull();
      expect(getVisibleButtonText(homeInstallBtn)).toBe(expected.homeInstall);
      expect(homeInstallBtn.getAttribute("aria-label")?.startsWith(expected.homeInstall)).toBe(
        true,
      );
      assertButtonAriaLabelsMatchVisibleText(root, `home-install-native (${locale})`);

      homeView.setInstallMode("ios-safari");
      expect(homeInstallBtn.closest("[hidden]")).toBeNull();
      expect(getVisibleButtonText(homeInstallBtn)).toBe(expected.homeInstall);
      expect(homeInstallBtn.getAttribute("aria-label")?.startsWith(expected.homeInstall)).toBe(
        true,
      );
      assertButtonAriaLabelsMatchVisibleText(root, `home-install-ios-safari (${locale})`);
      homeView.dispose?.();

      // 2. Podium screen install prompt dismiss button
      const podiumRoom = createRoomState("PWA99", { hostPlays: true });
      podiumRoom.phase = "podium";
      podiumRoom.players["p1"] = makePlayer({
        id: "p1",
        nickname: "יעל",
        isHost: true,
        score: 150,
      });
      const podiumView = createPodiumScreen(
        podiumRoom,
        "host",
        "p1",
        "https://namesis.app/?room=PWA99",
        {
          onPlayAgain: vi.fn(),
          onReturnHome: vi.fn(),
          onNotify: vi.fn(),
          onPlayCue: vi.fn(),
          onInstallClick: vi.fn(),
          onDismissInstallPrompt: vi.fn(),
        },
        {
          installMode: "native",
          showInstallPrompt: true,
          suppressCelebration: true,
        },
      );
      root.replaceChildren(podiumView.element);

      const podiumDismissBtn = root.querySelector<HTMLButtonElement>(
        "#btn-podium-install-dismiss",
      )!;
      expect(podiumDismissBtn).not.toBeNull();
      expect(podiumDismissBtn.closest("[hidden]")).toBeNull();
      expect(getVisibleButtonText(podiumDismissBtn)).toBe(expected.podiumDismiss);
      expect(podiumDismissBtn.getAttribute("aria-label")?.startsWith(expected.podiumDismiss)).toBe(
        true,
      );
      assertButtonAriaLabelsMatchVisibleText(root, `podium-install-prompt (${locale})`);
      podiumView.dispose?.();

      // 3. Pending service-worker update toast action button
      root.replaceChildren();
      const swUpdate = createSwUpdateCoordinator({
        serviceWorker: null,
        reload: vi.fn(),
      });
      swUpdate.notifyUpdateAvailable();
      const disposeApp = mountNamesisApp(root, { swUpdate });

      const updateActionBtn = root.querySelector<HTMLButtonElement>('[data-toast-action="true"]')!;
      expect(updateActionBtn).not.toBeNull();
      expect(updateActionBtn.closest("[hidden]")).toBeNull();
      expect(getVisibleButtonText(updateActionBtn)).toBe(expected.updateAction);
      expect(updateActionBtn.getAttribute("aria-label")?.startsWith(expected.updateAction)).toBe(
        true,
      );
      assertButtonAriaLabelsMatchVisibleText(root, `sw-update-toast (${locale})`);

      disposeApp();
      swUpdate.dispose();

      // 4. Name insights card error state retry button
      root.replaceChildren();
      const insightsCard = createNameInsightsCard({
        candidates: [{ name: "עתליה", playerNames: ["יעל"], isWinner: true }],
        loader: async () => {
          throw new Error("Simulated insights fetch error");
        },
      });
      root.appendChild(insightsCard.element);
      await Promise.resolve();
      await Promise.resolve();

      const retryBtn = root.querySelector<HTMLButtonElement>('[data-insights-retry-btn="true"]')!;
      expect(retryBtn).not.toBeNull();
      expect(retryBtn.closest("[hidden]")).toBeNull();
      expect(getVisibleButtonText(retryBtn)).toBe(expected.insightsRetry);
      expect(retryBtn.getAttribute("aria-label")?.startsWith(expected.insightsRetry)).toBe(true);
      assertButtonAriaLabelsMatchVisibleText(root, `insights-error (${locale})`);
      insightsCard.dispose?.();
    }
  });

  it("supports multi-name chip switching, dynamic winner/non-winner headings, and selectName/onSelectName sync in createNameInsightsCard", async () => {
    const noaInsights: NameInsights = {
      name: "נועה",
      total: 64820,
      gender: { male: 648, female: 64172 },
      sectors: { jewish: 64172, muslim: 320, christian: 180, druze: 148 },
      decades: [
        { label: "שנות ה-2000", shortLabel: "2000׳", startYear: 2000, endYear: 2009, count: 18000 },
      ],
      peakYear: 2004,
      peakYearCount: 1842,
    };
    const onSelectName = vi.fn();

    const handle = createNameInsightsCard({
      candidates: [
        {
          name: "עתליה",
          playerNames: ["דנה"],
          isWinner: true,
          chipLabel: "🥇 עתליה",
          subtitleDetail: "הוגש ע״י דנה",
        },
        {
          name: "נועה",
          playerNames: ["שחק (את/ה)"],
          isWinner: false,
          chipLabel: "את/ה • נועה",
          subtitleDetail: "הוגש ע״י שחק (את/ה)",
        },
      ],
      loader: async (name) => (name === "נועה" ? noaInsights : (MOCK_INSIGHTS_MAP[name] ?? null)),
      onSelectName,
    });
    root.appendChild(handle.element);

    await Promise.resolve();
    await Promise.resolve();

    // Defaults to Rank 1 winner with winner heading
    expect(handle.getSelectedName()).toBe("עתליה");
    expect(handle.element.querySelector("h2")?.textContent).toBe("מאחורי השם המנצח: עתליה");
    expect(handle.element.textContent).toContain("נתוני הלמ״ס הרשמיים • הוגש ע״י דנה");

    const chips = handle.element.querySelectorAll<HTMLButtonElement>("[data-insight-switch-name]");
    expect(chips.length).toBe(2);
    expect(chips[0]?.textContent).toBe("🥇 עתליה");
    expect(chips[1]?.textContent).toBe("את/ה • נועה");
    expect(chips[0]?.getAttribute("aria-pressed")).toBe("true");
    expect(chips[1]?.getAttribute("aria-pressed")).toBe("false");

    // Programmatic selectName switches to non-winner, updates heading & chips, and fires onSelectName
    expect(handle.selectName("נועה")).toBe(true);
    await Promise.resolve();
    await Promise.resolve();

    expect(onSelectName).toHaveBeenCalledTimes(1);
    expect(onSelectName).toHaveBeenCalledWith("נועה", expect.objectContaining({ name: "נועה" }));
    expect(handle.getSelectedName()).toBe("נועה");
    expect(handle.element.querySelector("h2")?.textContent).toBe("מאחורי השם: נועה");
    expect(handle.element.textContent).toContain("נתוני הלמ״ס הרשמיים • הוגש ע״י שחק (את/ה)");
    expect(handle.element.textContent).toContain("64,820 אנשים בישראל");
    expect(chips[0]?.getAttribute("aria-pressed")).toBe("false");
    expect(chips[1]?.getAttribute("aria-pressed")).toBe("true");

    // Clicking first chip switches back to winner
    chips[0]!.click();
    await Promise.resolve();
    await Promise.resolve();
    expect(onSelectName).toHaveBeenCalledTimes(2);
    expect(handle.element.querySelector("h2")?.textContent).toBe("מאחורי השם המנצח: עתליה");

    // Unknown name returns false without changing state
    expect(handle.selectName("לאקיים")).toBe(false);
    expect(handle.getSelectedName()).toBe("עתליה");

    handle.dispose();
  });

  it("orders round insight chips (winners -> local player -> rarity), bounds preloads, gates inspect buttons until revealComplete, and excludes non-CBS rows", async () => {
    const { loadNameInsights: mockedLoad, preloadNameInsights: mockedPreload } = await import(
      "../data/nameInsights"
    );
    vi.mocked(mockedLoad).mockClear();
    vi.mocked(mockedPreload).mockClear();

    // Disable reduced motion so reveal animation runs and gates inspect controls initially
    const originalMatchMedia = window.matchMedia;
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      value: vi.fn((query: string) => ({
        matches: false,
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });

    try {
      const room = createRoomState("ALLN1", { hostPlays: true });
      room.players["p1"] = makePlayer({ id: "p1", nickname: "דנה", isHost: true, score: 100 });
      room.players["p2"] = makePlayer({ id: "p2", nickname: "עומר", score: 70 });
      room.players["p3"] = makePlayer({ id: "p3", nickname: "שחק", score: 50 });
      room.players["p4"] = makePlayer({ id: "p4", nickname: "נועם", score: 25 });
      room.players["p5"] = makePlayer({ id: "p5", nickname: "גיל", score: 0 });
      room.players["p6"] = makePlayer({ id: "p6", nickname: "רועי", score: 0 });
      room.players["p7"] = makePlayer({ id: "p7", nickname: "אביב", score: 0 });

      room.roundResults[1] = [
        {
          playerId: "p1",
          nickname: "דנה",
          submittedName: "עתליה",
          canonicalName: "עתליה",
          count: 885,
          status: "valid",
          rank: 1,
          basePoints: 100,
          rarityBonus: 0,
          points: 100,
          rarityTier: "rare",
          rarityPct: 45,
          source: "local_db",
        },
        {
          playerId: "p2",
          nickname: "עומר",
          submittedName: "נדב",
          canonicalName: "נדב",
          count: 28410,
          status: "valid",
          rank: 2,
          basePoints: 70,
          rarityBonus: 0,
          points: 70,
          rarityTier: "mainstream",
          rarityPct: 22,
          source: "local_db",
        },
        {
          playerId: "p3",
          nickname: "שחק",
          submittedName: "נועה",
          canonicalName: "נועה",
          count: 64820,
          status: "valid",
          rank: 3,
          basePoints: 50,
          rarityBonus: 0,
          points: 50,
          rarityTier: "mainstream",
          rarityPct: 14,
          source: "local_db",
        },
        {
          playerId: "p4",
          nickname: "נועם",
          submittedName: "דוד",
          canonicalName: "דוד",
          count: 97354,
          status: "valid",
          rank: 4,
          basePoints: 25,
          rarityBonus: 0,
          points: 25,
          rarityTier: "mainstream",
          rarityPct: 8,
          source: "local_db",
        },
        {
          playerId: "p5",
          nickname: "גיל",
          submittedName: "שםלאקיים",
          canonicalName: "שםלאקיים",
          count: 0,
          status: "not_found",
          rank: null,
          basePoints: 0,
          rarityBonus: 0,
          points: 0,
          rarityTier: null,
          rarityPct: 0,
          source: "none",
        },
        {
          playerId: "p6",
          nickname: "רועי",
          submittedName: "אילוץלאתקין",
          canonicalName: "אילוץלאתקין",
          count: 0,
          status: "invalid_constraint",
          rank: null,
          basePoints: 0,
          rarityBonus: 0,
          points: 0,
          rarityTier: null,
          rarityPct: 0,
          source: "none",
        },
        {
          playerId: "p7",
          nickname: "אביב",
          submittedName: "",
          canonicalName: "",
          count: 0,
          status: "no_submission",
          rank: null,
          basePoints: 0,
          rarityBonus: 0,
          points: 0,
          rarityTier: null,
          rarityPct: 0,
          source: "none",
        },
      ];

      // Local player is p3 ("שחק" -> "נועה", rank 3)
      const resultsView = createResultsScreen(room, "player", "p3", new Map(), {
        onNextRound: vi.fn(),
        onPlayCue: vi.fn(),
      });
      root.replaceChildren(resultsView.element);

      // Only Rank 1 winner ("עתליה") and local player ("נועה") are preloaded
      expect(mockedPreload).toHaveBeenCalledTimes(2);
      expect(mockedPreload).toHaveBeenCalledWith("עתליה");
      expect(mockedPreload).toHaveBeenCalledWith("נועה");
      expect(mockedPreload).not.toHaveBeenCalledWith("נדב");
      expect(mockedPreload).not.toHaveBeenCalledWith("דוד");

      // Pending hint refers to round names rather than only the winning name
      const pendingHint = root.querySelector<HTMLElement>("#reveal-pending-hint");
      expect(pendingHint?.textContent).toContain("נתוני השמות בסיבוב");

      // Chips are ordered: winner -> local player -> remaining names by rarity (ascending count)
      const chips = Array.from(
        root.querySelectorAll<HTMLButtonElement>("[data-insight-switch-name]"),
      );
      expect(chips.map((c) => c.dataset.insightSwitchName)).toEqual([
        "עתליה",
        "נועה",
        "נדב",
        "דוד",
      ]);
      expect(chips[0]?.textContent).toBe("🥇 עתליה");
      expect(chips[1]?.textContent).toBe("את/ה • נועה");
      expect(chips[2]?.textContent).toBe("נדב");

      // Non-CBS rows (not_found, invalid_constraint with count 0, no_submission) have NO inspect button
      const inspectBtns = Array.from(
        root.querySelectorAll<HTMLButtonElement>("[data-result-inspect-btn]"),
      );
      expect(inspectBtns.map((b) => b.dataset.inspectName)).toEqual([
        "עתליה",
        "נדב",
        "נועה",
        "דוד",
      ]);

      // Before reveal finishes, inspect buttons are hidden & disabled
      for (const btn of inspectBtns) {
        expect(btn.hidden).toBe(true);
        expect(btn.disabled).toBe(true);
      }

      // Skip reveal -> inspect buttons unlock
      root.querySelector<HTMLButtonElement>("#btn-skip-reveal")!.click();
      for (const btn of inspectBtns) {
        expect(btn.hidden).toBe(false);
        expect(btn.disabled).toBe(false);
      }

      // Spy on scrollIntoView on #winner-insights-card
      const insightsCard = root.querySelector<HTMLElement>("#winner-insights-card")!;
      const scrollSpy = vi.fn();
      insightsCard.scrollIntoView = scrollSpy;

      // Click local player's inspect button ("נועה")
      const noaBtn = inspectBtns.find((b) => b.dataset.inspectName === "נועה")!;
      noaBtn.click();
      await Promise.resolve();
      await Promise.resolve();

      expect(noaBtn.getAttribute("aria-pressed")).toBe("true");
      expect(chips[1]?.getAttribute("aria-pressed")).toBe("true");
      expect(insightsCard.querySelector("h2")?.textContent).toBe("מאחורי השם: נועה");
      expect(scrollSpy).toHaveBeenCalledWith({ behavior: "smooth", block: "nearest" });

      assertButtonAriaLabelsMatchVisibleText(root, "results-all-names");
      resultsView.dispose();
    } finally {
      Object.defineProperty(window, "matchMedia", {
        configurable: true,
        value: originalMatchMedia,
      });
    }
  });

  it("lazily inspects podium highlight names on click, skips telepathy fallback, and cancels in-flight loads on dispose", async () => {
    const { loadNameInsights: mockedLoad, preloadNameInsights: mockedPreload } = await import(
      "../data/nameInsights"
    );
    vi.mocked(mockedLoad).mockClear();
    vi.mocked(mockedPreload).mockClear();

    // Case 1: Both rarestOverall and mostCommonOverall present (no telepathy fallback)
    const podiumRoom = createRoomState("PODIN1", { hostPlays: true });
    podiumRoom.phase = "podium";
    podiumRoom.players["p1"] = makePlayer({ id: "p1", nickname: "יעל", isHost: true, score: 200 });
    podiumRoom.rarestOverall = {
      name: "עתליה",
      count: 885,
      playerId: "p1",
      nickname: "יעל",
      round: 1,
    };
    podiumRoom.mostCommonOverall = {
      name: "דוד",
      count: 97354,
      playerId: "p2",
      nickname: "דני",
      round: 2,
    };

    const podiumView = createPodiumScreen(
      podiumRoom,
      "host",
      "p1",
      "https://namesis.app/?room=PODIN1",
      {
        onPlayAgain: vi.fn(),
        onReturnHome: vi.fn(),
        onNotify: vi.fn(),
        onPlayCue: vi.fn(),
      },
    );
    root.replaceChildren(podiumView.element);

    // Zero shard loads or preloads on initial podium mount
    expect(mockedLoad).not.toHaveBeenCalled();
    expect(mockedPreload).not.toHaveBeenCalled();
    expect(root.querySelector("#podium-insights-card")).toBeNull();
    expect(root.querySelector<HTMLElement>("#podium-insights-slot")?.hidden).toBe(true);

    const rarestBtn = root.querySelector<HTMLButtonElement>(
      '[data-podium-highlight-inspect="rarest"]',
    );
    const commonBtn = root.querySelector<HTMLButtonElement>(
      '[data-podium-highlight-inspect="most_common"]',
    );
    expect(rarestBtn).not.toBeNull();
    expect(commonBtn).not.toBeNull();
    expect(rarestBtn?.getAttribute("aria-expanded")).toBe("false");
    expect(commonBtn?.getAttribute("aria-expanded")).toBe("false");
    expect(rarestBtn?.getAttribute("aria-pressed")).toBeNull();
    expect(commonBtn?.getAttribute("aria-pressed")).toBeNull();
    assertButtonAriaLabelsMatchVisibleText(root, "podium-highlights");

    // First click lazily mounts #podium-insights-card and loads only the clicked highlight
    rarestBtn!.click();
    await Promise.resolve();
    await Promise.resolve();

    expect(mockedLoad).toHaveBeenCalledTimes(1);
    expect(mockedLoad).toHaveBeenCalledWith("עתליה");
    expect(root.querySelector<HTMLElement>("#podium-insights-slot")?.hidden).toBe(false);
    expect(root.querySelector("#podium-insights-card")?.textContent).toContain("885 אנשים בישראל");
    expect(rarestBtn?.getAttribute("aria-expanded")).toBe("true");
    expect(commonBtn?.getAttribute("aria-expanded")).toBe("false");
    expect(rarestBtn?.getAttribute("aria-pressed")).toBeNull();
    expect(commonBtn?.getAttribute("aria-pressed")).toBeNull();

    // Clicking the second highlight switches without remounting
    let resolveCommon!: (val: NameInsights | null) => void;
    vi.mocked(mockedLoad).mockImplementationOnce(
      () =>
        new Promise<NameInsights | null>((resolve) => {
          resolveCommon = resolve;
        }),
    );
    commonBtn!.click();
    expect(mockedLoad).toHaveBeenCalledTimes(2);
    expect(mockedLoad).toHaveBeenLastCalledWith("דוד");
    expect(rarestBtn?.getAttribute("aria-expanded")).toBe("false");
    expect(commonBtn?.getAttribute("aria-expanded")).toBe("true");
    expect(rarestBtn?.getAttribute("aria-pressed")).toBeNull();
    expect(commonBtn?.getAttribute("aria-pressed")).toBeNull();

    // Clicking the active highlight again collapses #podium-insights-slot
    commonBtn!.click();
    expect(root.querySelector<HTMLElement>("#podium-insights-slot")?.hidden).toBe(true);
    expect(rarestBtn?.getAttribute("aria-expanded")).toBe("false");
    expect(commonBtn?.getAttribute("aria-expanded")).toBe("false");
    expect(rarestBtn?.getAttribute("aria-pressed")).toBeNull();
    expect(commonBtn?.getAttribute("aria-pressed")).toBeNull();

    // Disposing podium view cancels in-flight load so stale response does not mutate DOM
    podiumView.dispose?.();
    resolveCommon({
      name: "דוד",
      total: 97354,
      gender: { male: 97334, female: 20 },
      sectors: { jewish: 97000, muslim: 200, christian: 100, druze: 54 },
      decades: [],
      peakYear: 1962,
      peakYearCount: 1800,
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(root.querySelector("#podium-insights-card")?.textContent).not.toContain(
      "97,354 אנשים בישראל",
    );

    // Case 2: Telepathy fallback active -> second card skips inspect button
    const telepathyRoom = createRoomState("PODIN2", { hostPlays: true });
    telepathyRoom.phase = "podium";
    telepathyRoom.players["p1"] = makePlayer({
      id: "p1",
      nickname: "יעל",
      isHost: true,
      score: 100,
    });
    telepathyRoom.rarestOverall = {
      name: "עתליה",
      count: 885,
      playerId: "p1",
      nickname: "יעל",
      round: 1,
    };
    telepathyRoom.mostCommonOverall = {
      name: "עתליה",
      count: 885,
      playerId: "p1",
      nickname: "יעל",
      round: 1,
    };
    telepathyRoom.totalDuplicateCollisions = 2;

    const telepathyView = createPodiumScreen(
      telepathyRoom,
      "host",
      "p1",
      "https://namesis.app/?room=PODIN2",
      {
        onPlayAgain: vi.fn(),
        onReturnHome: vi.fn(),
        onNotify: vi.fn(),
        onPlayCue: vi.fn(),
      },
    );
    root.replaceChildren(telepathyView.element);

    expect(
      root.querySelector<HTMLButtonElement>('[data-podium-highlight-inspect="rarest"]'),
    ).not.toBeNull();
    expect(
      root.querySelector<HTMLButtonElement>('[data-podium-highlight-inspect="most_common"]'),
    ).toBeNull();
    telepathyView.dispose?.();
  });

  it("renders a loading skeleton while the insights chunk is pending and selects the latest clicked highlight on resolve", async () => {
    nameInsightsCardLoader.reset();
    type NameInsightsCardModule = typeof import("./components/nameInsights/nameInsightsCard");
    let resolveChunk!: (mod: NameInsightsCardModule) => void;
    const pendingChunk = new Promise<NameInsightsCardModule>((resolve) => {
      resolveChunk = resolve;
    });
    const loadSpy = vi.spyOn(nameInsightsCardLoader, "load").mockImplementation(() => pendingChunk);

    const podiumRoom = createRoomState("PODSK1", { hostPlays: true });
    podiumRoom.phase = "podium";
    podiumRoom.players["p1"] = makePlayer({ id: "p1", nickname: "יעל", isHost: true, score: 200 });
    podiumRoom.rarestOverall = {
      name: "עתליה",
      count: 885,
      playerId: "p1",
      nickname: "יעל",
      round: 1,
    };
    podiumRoom.mostCommonOverall = {
      name: "דוד",
      count: 97354,
      playerId: "p2",
      nickname: "דני",
      round: 2,
    };

    const podiumView = createPodiumScreen(
      podiumRoom,
      "host",
      "p1",
      "https://namesis.app/?room=PODSK1",
      {
        onPlayAgain: vi.fn(),
        onReturnHome: vi.fn(),
        onNotify: vi.fn(),
        onPlayCue: vi.fn(),
      },
    );
    root.replaceChildren(podiumView.element);
    const unmountAnnouncer = mountAnnouncerScope(root, "root");
    const getPoliteSlots = (): [string, string] => {
      const announcer = getActiveAnnouncerElement()!;
      const slots = announcer.querySelectorAll<HTMLElement>('[data-namesis-live-region="polite"]');
      return [slots[0]?.textContent ?? "", slots[1]?.textContent ?? ""];
    };

    const rarestBtn = root.querySelector<HTMLButtonElement>(
      '[data-podium-highlight-inspect="rarest"]',
    )!;
    const commonBtn = root.querySelector<HTMLButtonElement>(
      '[data-podium-highlight-inspect="most_common"]',
    )!;
    const slot = root.querySelector<HTMLElement>("#podium-insights-slot")!;

    try {
      // Click first highlight while uncached -> skeleton renders immediately and announces politely via shared announcer
      rarestBtn.click();
      expect(loadSpy).toHaveBeenCalledTimes(1);
      expect(slot.hidden).toBe(false);
      expect(rarestBtn.getAttribute("aria-expanded")).toBe("true");
      expect(commonBtn.getAttribute("aria-expanded")).toBe("false");

      const skeleton = slot.querySelector<HTMLElement>('[data-podium-insights-loading="true"]');
      expect(skeleton).not.toBeNull();
      expect(skeleton?.getAttribute("role")).toBeNull();
      expect(skeleton?.getAttribute("aria-busy")).toBe("true");
      expect(skeleton?.textContent).toContain(t("podium.insightsLoading"));
      const politeSlotsFirst = getPoliteSlots();
      expect(politeSlotsFirst.join("")).toBe(t("podium.insightsLoading"));

      // Click second highlight while first chunk load is still pending -> updates active highlight and alternates polite slot
      commonBtn.click();
      expect(rarestBtn.getAttribute("aria-expanded")).toBe("false");
      expect(commonBtn.getAttribute("aria-expanded")).toBe("true");
      const secondSkeleton = slot.querySelector<HTMLElement>(
        '[data-podium-insights-loading="true"]',
      );
      expect(secondSkeleton).not.toBeNull();
      expect(secondSkeleton?.getAttribute("role")).toBeNull();
      expect(secondSkeleton?.getAttribute("aria-busy")).toBe("true");
      const politeSlotsSecond = getPoliteSlots();
      expect(politeSlotsSecond.join("")).toBe(t("podium.insightsLoading"));
      expect(politeSlotsSecond).not.toEqual(politeSlotsFirst);

      // Resolving the chunk replaces the skeleton with the card selected to the latest highlight ("דוד")
      const actualMod = await import("./components/nameInsights/nameInsightsCard");
      resolveChunk(actualMod);
      await Promise.resolve();
      await Promise.resolve();

      expect(slot.querySelector('[data-podium-insights-loading="true"]')).toBeNull();
      expect(slot.querySelector("#podium-insights-card")).not.toBeNull();
      expect(rarestBtn.getAttribute("aria-expanded")).toBe("false");
      expect(commonBtn.getAttribute("aria-expanded")).toBe("true");
    } finally {
      loadSpy.mockRestore();
      podiumView.dispose?.();
      unmountAnnouncer();
    }
  });

  it("shows a localized inline error card with a retry button on chunk load failure and recovers on retry", async () => {
    nameInsightsCardLoader.reset();
    type NameInsightsCardModule = typeof import("./components/nameInsights/nameInsightsCard");
    let resolveRetry!: (mod: NameInsightsCardModule) => void;
    const loadSpy = vi
      .spyOn(nameInsightsCardLoader, "load")
      .mockRejectedValueOnce(new Error("Chunk load failed"))
      .mockImplementationOnce(
        () =>
          new Promise<NameInsightsCardModule>((resolve) => {
            resolveRetry = resolve;
          }),
      );

    const podiumRoom = createRoomState("PODER1", { hostPlays: true });
    podiumRoom.phase = "podium";
    podiumRoom.players["p1"] = makePlayer({ id: "p1", nickname: "יעל", isHost: true, score: 200 });
    podiumRoom.rarestOverall = {
      name: "עתליה",
      count: 885,
      playerId: "p1",
      nickname: "יעל",
      round: 1,
    };

    const podiumView = createPodiumScreen(
      podiumRoom,
      "host",
      "p1",
      "https://namesis.app/?room=PODER1",
      {
        onPlayAgain: vi.fn(),
        onReturnHome: vi.fn(),
        onNotify: vi.fn(),
        onPlayCue: vi.fn(),
      },
    );
    root.replaceChildren(podiumView.element);
    const unmountAnnouncer = mountAnnouncerScope(root, "root");
    const getPoliteSlots = (): [string, string] => {
      const announcer = getActiveAnnouncerElement()!;
      const slots = announcer.querySelectorAll<HTMLElement>('[data-namesis-live-region="polite"]');
      return [slots[0]?.textContent ?? "", slots[1]?.textContent ?? ""];
    };
    const getAssertiveSlots = (): [string, string] => {
      const announcer = getActiveAnnouncerElement()!;
      const slots = announcer.querySelectorAll<HTMLElement>(
        '[data-namesis-live-region="assertive"]',
      );
      return [slots[0]?.textContent ?? "", slots[1]?.textContent ?? ""];
    };

    const rarestBtn = root.querySelector<HTMLButtonElement>(
      '[data-podium-highlight-inspect="rarest"]',
    )!;
    const slot = root.querySelector<HTMLElement>("#podium-insights-slot")!;

    try {
      rarestBtn.click();
      const politeSlotsInitial = getPoliteSlots();
      expect(politeSlotsInitial.join("")).toBe(t("podium.insightsLoading"));
      await Promise.resolve();
      await Promise.resolve();

      // Slot stays visible with error card (without ephemeral role="alert") and retry button outside [role="alert"]
      expect(slot.hidden).toBe(false);
      expect(rarestBtn.getAttribute("aria-expanded")).toBe("true");
      const errorCard = slot.querySelector<HTMLElement>('[data-podium-insights-error="true"]');
      expect(errorCard).not.toBeNull();
      expect(errorCard?.getAttribute("role")).toBeNull();
      expect(errorCard?.textContent).toContain(t("podium.insightsLoadError"));
      expect(getAssertiveSlots().join("")).toBe(t("podium.insightsLoadError"));

      const retryBtn = slot.querySelector<HTMLButtonElement>('[data-podium-insights-retry="true"]');
      expect(retryBtn).not.toBeNull();
      expect(retryBtn?.closest('[role="alert"]')).toBeNull();
      expect(retryBtn?.textContent).toContain(t("podium.insightsRetry"));
      assertButtonAriaLabelsMatchVisibleText(slot, "podium-insights-error");

      // Clicking retry shows skeleton again (without ephemeral role="status"), announces politely on alternate slot, and re-invokes loader
      retryBtn!.click();
      expect(loadSpy).toHaveBeenCalledTimes(2);
      expect(slot.hidden).toBe(false);
      const retrySkeleton = slot.querySelector<HTMLElement>(
        '[data-podium-insights-loading="true"]',
      );
      expect(retrySkeleton).not.toBeNull();
      expect(retrySkeleton?.getAttribute("role")).toBeNull();
      expect(retrySkeleton?.getAttribute("aria-busy")).toBe("true");
      expect(slot.querySelector('[data-podium-insights-error="true"]')).toBeNull();
      const politeSlotsRetry = getPoliteSlots();
      expect(politeSlotsRetry.join("")).toBe(t("podium.insightsLoading"));
      expect(politeSlotsRetry).not.toEqual(politeSlotsInitial);

      // Resolving retry mounts the insights card
      const actualMod = await import("./components/nameInsights/nameInsightsCard");
      resolveRetry(actualMod);
      await Promise.resolve();
      await Promise.resolve();

      expect(slot.hidden).toBe(false);
      expect(slot.querySelector('[data-podium-insights-loading="true"]')).toBeNull();
      expect(slot.querySelector("#podium-insights-card")).not.toBeNull();
      expect(rarestBtn.getAttribute("aria-expanded")).toBe("true");
    } finally {
      loadSpy.mockRestore();
      podiumView.dispose?.();
      unmountAnnouncer();
    }
  });

  it("collapses #podium-insights-slot when toggling the active highlight during loading or error and ignores late settlements or disposed views", async () => {
    nameInsightsCardLoader.reset();
    type NameInsightsCardModule = typeof import("./components/nameInsights/nameInsightsCard");
    let resolvePending!: (mod: NameInsightsCardModule) => void;
    let rejectDisposed!: (err: Error) => void;
    const loadSpy = vi
      .spyOn(nameInsightsCardLoader, "load")
      .mockImplementationOnce(
        () =>
          new Promise<NameInsightsCardModule>((resolve) => {
            resolvePending = resolve;
          }),
      )
      .mockRejectedValueOnce(new Error("Offline"))
      .mockImplementationOnce(
        () =>
          new Promise<NameInsightsCardModule>((_resolve, reject) => {
            rejectDisposed = reject;
          }),
      );

    const podiumRoom = createRoomState("PODCL1", { hostPlays: true });
    podiumRoom.phase = "podium";
    podiumRoom.players["p1"] = makePlayer({ id: "p1", nickname: "יעל", isHost: true, score: 200 });
    podiumRoom.rarestOverall = {
      name: "עתליה",
      count: 885,
      playerId: "p1",
      nickname: "יעל",
      round: 1,
    };

    const podiumView = createPodiumScreen(
      podiumRoom,
      "host",
      "p1",
      "https://namesis.app/?room=PODCL1",
      {
        onPlayAgain: vi.fn(),
        onReturnHome: vi.fn(),
        onNotify: vi.fn(),
        onPlayCue: vi.fn(),
      },
    );
    root.replaceChildren(podiumView.element);

    const rarestBtn = root.querySelector<HTMLButtonElement>(
      '[data-podium-highlight-inspect="rarest"]',
    )!;
    const slot = root.querySelector<HTMLElement>("#podium-insights-slot")!;

    try {
      // 1. Toggle collapse while loading
      rarestBtn.click();
      expect(slot.hidden).toBe(false);
      expect(slot.querySelector('[data-podium-insights-loading="true"]')).not.toBeNull();
      rarestBtn.click();
      expect(slot.hidden).toBe(true);
      expect(rarestBtn.getAttribute("aria-expanded")).toBe("false");

      // Late resolution after collapse is ignored
      const actualMod = await import("./components/nameInsights/nameInsightsCard");
      resolvePending(actualMod);
      await Promise.resolve();
      await Promise.resolve();
      expect(slot.hidden).toBe(true);
      expect(slot.querySelector("#podium-insights-card")).toBeNull();

      // 2. Toggle collapse while in error state
      rarestBtn.click();
      await Promise.resolve();
      await Promise.resolve();
      expect(slot.hidden).toBe(false);
      expect(slot.querySelector('[data-podium-insights-error="true"]')).not.toBeNull();
      expect(rarestBtn.getAttribute("aria-expanded")).toBe("true");

      rarestBtn.click();
      expect(slot.hidden).toBe(true);
      expect(rarestBtn.getAttribute("aria-expanded")).toBe("false");

      // 3. Disposing while a load is pending makes late rejection a no-op
      rarestBtn.click();
      expect(slot.hidden).toBe(false);
      expect(slot.querySelector('[data-podium-insights-loading="true"]')).not.toBeNull();

      podiumView.dispose?.();
      rejectDisposed(new Error("Disposed failure"));
      await Promise.resolve();
      await Promise.resolve();
      expect(slot.querySelector('[data-podium-insights-error="true"]')).toBeNull();
    } finally {
      loadSpy.mockRestore();
      podiumView.dispose?.();
    }
  });
});

describe("WCAG 2.2 SC 4.1.3 Dynamic Banners & Avatar Randomizer Announcer Routing", () => {
  let root: HTMLDivElement;
  let unmountAnnouncer: () => void;

  const getAnnouncerText = (politeness: "polite" | "assertive"): string => {
    const announcer = getActiveAnnouncerElement();
    if (!announcer) return "";
    return Array.from(
      announcer.querySelectorAll<HTMLElement>(`[data-namesis-live-region="${politeness}"]`),
    )
      .map((n) => n.textContent ?? "")
      .join("");
  };

  beforeEach(() => {
    vi.useFakeTimers();
    document.body.innerHTML = "";
    root = document.createElement("div");
    document.body.appendChild(root);
    unmountAnnouncer = mountAnnouncerScope(root, "root");
  });

  afterEach(() => {
    unmountAnnouncer();
    vi.useRealTimers();
    document.body.innerHTML = "";
  });

  it("strips live-region attributes from #early-finish-confirm-bar and announces warning politely when opened", () => {
    const room = createRoomState("EFAN1", { hostPlays: true, roundDurationSec: 30 });
    room.phase = "input";
    room.round = 1;
    room.roundRemainingMs = 29000;
    room.players["host_1"] = makePlayer({ id: "host_1", nickname: "מארח", isHost: true });
    room.players["p_2"] = makePlayer({ id: "p_2", nickname: "יעל" });
    room.submittedPlayerIds = ["host_1"];

    const inputView = createInputScreen(room, "host", "host_1", {
      onSubmitGuess: vi.fn(),
      onFinishRoundEarly: vi.fn(),
      onKickPlayer: vi.fn(),
    });
    root.appendChild(inputView.element);

    const earlyBtn = root.querySelector<HTMLButtonElement>("#btn-finish-round-early")!;
    const confirmBar = root.querySelector<HTMLElement>("#early-finish-confirm-bar")!;
    expect(confirmBar.getAttribute("role")).toBeNull();
    expect(confirmBar.getAttribute("aria-live")).toBeNull();

    earlyBtn.click();
    expect(confirmBar.hidden).toBe(false);
    expect(getAnnouncerText("polite")).toContain("שחקן 1 טרם הגיש ויקבל 0 נק׳");
    inputView.dispose();
  });

  it("debounces polite #live-constraint-feedback announcements and routes #submit-error-msg assertively", () => {
    const room = createRoomState("LIVEA", { hostPlays: true, roundDurationSec: 30 });
    room.phase = "input";
    room.round = 1;
    room.constraint = "starts_alef";
    room.roundRemainingMs = 30000;
    room.players["p1"] = makePlayer({ id: "p1", nickname: "אני", isHost: true });

    const inputView = createInputScreen(room, "host", "p1", {
      onSubmitGuess: vi.fn(() => true),
      onFinishRoundEarly: vi.fn(),
      onKickPlayer: vi.fn(),
    });
    root.appendChild(inputView.element);

    const inputEl = root.querySelector<HTMLInputElement>("#inp-guess")!;
    const liveFeedbackEl = root.querySelector<HTMLElement>("#live-constraint-feedback")!;
    const submitErrorEl = root.querySelector<HTMLElement>("#submit-error-msg")!;
    const form = inputEl.closest("form")!;

    expect(liveFeedbackEl.getAttribute("aria-live")).toBeNull();
    expect(liveFeedbackEl.getAttribute("role")).toBeNull();
    expect(submitErrorEl.getAttribute("role")).toBeNull();
    expect(submitErrorEl.getAttribute("aria-live")).toBeNull();
    expect(inputEl.getAttribute("aria-describedby")).toBe("live-constraint-feedback");

    // Rapid typing should debounce and not announce immediately
    inputEl.value = "א";
    inputEl.dispatchEvent(new Event("input", { bubbles: true }));
    expect(getAnnouncerText("polite")).toBe("");

    // Switching to a valid name before debounce elapses only announces the final message
    inputEl.value = "אדם";
    inputEl.dispatchEvent(new Event("input", { bubbles: true }));
    vi.advanceTimersByTime(260);
    expect(getAnnouncerText("polite")).toBe(liveFeedbackEl.textContent);

    // Clearing input cancels pending timer and resets deduplication
    inputEl.value = "";
    inputEl.dispatchEvent(new Event("input", { bubbles: true }));

    // Submitting empty form triggers assertive error announcement without role/aria-live on #submit-error-msg
    form.dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));
    expect(submitErrorEl.hidden).toBe(false);
    expect(inputEl.getAttribute("aria-invalid")).toBe("true");
    expect(inputEl.getAttribute("aria-describedby")).toContain("submit-error-msg");
    expect(getAnnouncerText("assertive")).toBe(submitErrorEl.textContent);

    inputView.dispose();
  });

  it("strips live-region attributes from locked submission card and #locked-guess-indicator, and announces cancelEdit politely", () => {
    const room = createRoomState("LCKA1", { hostPlays: true, roundDurationSec: 30 });
    room.phase = "input";
    room.round = 1;
    room.roundRemainingMs = 25000;
    room.players["p1"] = makePlayer({ id: "p1", nickname: "אני", isHost: true });

    const inputView = createInputScreen(room, "host", "p1", {
      onSubmitGuess: vi.fn(() => true),
      onFinishRoundEarly: vi.fn(),
      onKickPlayer: vi.fn(),
    });
    root.appendChild(inputView.element);

    const inputEl = root.querySelector<HTMLInputElement>("#inp-guess")!;
    inputEl.value = "דוד";
    inputEl
      .closest("form")!
      .dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));

    const lockedSection = root.querySelector<HTMLElement>("#guess-card-slot > section")!;
    expect(lockedSection.getAttribute("role")).toBeNull();
    expect(lockedSection.getAttribute("aria-live")).toBeNull();

    // Enter edit mode -> #locked-guess-indicator carries no live attributes
    root.querySelector<HTMLButtonElement>("#btn-edit-guess")!.click();
    const lockedIndicator = root.querySelector<HTMLElement>("#locked-guess-indicator")!;
    expect(lockedIndicator.getAttribute("role")).toBeNull();
    expect(lockedIndicator.getAttribute("aria-live")).toBeNull();

    // Cancel edit -> returns to locked card and announces politely
    root.querySelector<HTMLButtonElement>("#btn-cancel-edit")!.click();
    expect(getAnnouncerText("polite")).toContain("דוד");
    inputView.dispose();
  });

  it("strips live-region attributes from #duplicate-callout-banner and #skipped-round-notice and announces politely on mount", () => {
    // 1. Duplicate callout banner
    const dupRoom = createRoomState("DUPA1", { hostPlays: true, roundsCount: 3 });
    dupRoom.phase = "results";
    dupRoom.round = 1;
    dupRoom.players["p1"] = makePlayer({ id: "p1", nickname: "יעל", isHost: true });
    dupRoom.players["p2"] = makePlayer({ id: "p2", nickname: "תומר" });
    dupRoom.roundResults[1] = [
      {
        playerId: "p1",
        nickname: "יעל",
        submittedName: "נועה",
        canonicalName: "נועה",
        status: "duplicate",
        count: 68000,
        rank: null,
        basePoints: 0,
        rarityBonus: 0,
        points: 0,
        rarityTier: "mainstream",
        rarityPct: 12,
        source: "local_db",
      },
      {
        playerId: "p2",
        nickname: "תומר",
        submittedName: "נועה",
        canonicalName: "נועה",
        status: "duplicate",
        count: 68000,
        rank: null,
        basePoints: 0,
        rarityBonus: 0,
        points: 0,
        rarityTier: "mainstream",
        rarityPct: 12,
        source: "local_db",
      },
    ];

    const dupView = createResultsScreen(dupRoom, "host", "p1", new Map(), {
      onNextRound: vi.fn(),
      onPlayCue: vi.fn(),
    });
    root.appendChild(dupView.element);

    const dupBanner = root.querySelector<HTMLElement>("#duplicate-callout-banner")!;
    expect(dupBanner).not.toBeNull();
    expect(dupBanner.getAttribute("role")).toBeNull();
    expect(dupBanner.getAttribute("aria-live")).toBeNull();
    expect(getAnnouncerText("polite")).toContain("נועה");
    dupView.dispose();

    // 2. Skipped-round notice
    const skipRoom = createRoomState("SKPA1", { hostPlays: true, roundsCount: 3 });
    skipRoom.phase = "results";
    skipRoom.round = 1;
    skipRoom.players["p1"] = makePlayer({ id: "p1", nickname: "יעל", isHost: true });
    skipRoom.roundResults[1] = [];
    skipRoom.skippedRounds = [1];

    const skipView = createResultsScreen(skipRoom, "host", "p1", new Map(), {
      onNextRound: vi.fn(),
      onPlayCue: vi.fn(),
    });
    root.appendChild(skipView.element);

    const skipNotice = root.querySelector<HTMLElement>("#skipped-round-notice")!;
    expect(skipNotice).not.toBeNull();
    expect(skipNotice.getAttribute("role")).toBeNull();
    expect(skipNotice.getAttribute("aria-live")).toBeNull();
    expect(getAnnouncerText("polite")).toContain("הסיבוב דולג על ידי המארח (0 נק׳)");
    skipView.dispose();
  });

  it("announces randomized avatar emoji and ring color in Hebrew via announcePolite across AvatarPicker, Home, and Solo Lobby without moving focus", () => {
    expect(describeAvatar({ emoji: "🦁", color: "amber" })).toBe("אריה, צבע מסגרת ענבר");

    // 1. Standalone AvatarPicker randomize button
    let pickerSelected = { emoji: "🦁" as const, color: "amber" as const };
    const picker = createAvatarPicker({
      id: "test-avatar-picker",
      value: pickerSelected,
      onChange: (next) => {
        pickerSelected = next as typeof pickerSelected;
      },
    });
    root.appendChild(picker.element);
    const pickerRandomBtn = picker.element.querySelector<HTMLButtonElement>(
      '[data-avatar-randomize="true"]',
    )!;
    pickerRandomBtn.focus();
    pickerRandomBtn.click();
    expect(document.activeElement).toBe(pickerRandomBtn);
    expect(getAnnouncerText("polite")).toContain(AVATAR_EMOJI_LABELS[pickerSelected.emoji]);
    expect(getAnnouncerText("polite")).toContain(AVATAR_COLOR_STYLES[pickerSelected.color].label);

    // 2. Home screen avatar picker labeled randomize pill
    let homeAvatar = { emoji: "🐼" as const, color: "sky" as const };
    const home = createHomeScreen(
      {
        initialRoomCode: "",
        initialNickname: "",
        initialAvatar: homeAvatar,
        isJoining: false,
        errorMessage: "",
        isDeepLinked: false,
      },
      {
        onCreateHostRoom: vi.fn(),
        onSoloQuickPlay: vi.fn(),
        onJoinRoom: vi.fn(),
        onAvatarChange: (next) => {
          homeAvatar = next as typeof homeAvatar;
        },
        onClearDeepLink: vi.fn(),
      },
    );
    root.appendChild(home.element);
    root.querySelector<HTMLButtonElement>("#btn-home-avatar-toggle")!.click();
    const homeRandomBtn = root.querySelector<HTMLButtonElement>(
      '#home-avatar-picker [data-avatar-randomize="true"]',
    )!;
    homeRandomBtn.focus();
    homeRandomBtn.click();
    expect(document.activeElement).toBe(homeRandomBtn);
    expect(getAnnouncerText("polite")).toContain(AVATAR_EMOJI_LABELS[homeAvatar.emoji]);
    expect(getAnnouncerText("polite")).toContain(AVATAR_COLOR_STYLES[homeAvatar.color].label);
    home.dispose?.();

    // 3. Solo lobby avatar picker labeled randomize pill
    const soloRoom = createRoomState("SOLA1", { hostPlays: true });
    soloRoom.players["host_SOLA1"] = makePlayer({
      id: "host_SOLA1",
      nickname: "דני",
      isHost: true,
      avatarEmoji: "🦊",
      avatarColor: "teal",
    });
    let soloAvatar = { emoji: "🦊" as const, color: "teal" as const };
    const soloLobby = createLobbyScreen(
      soloRoom,
      "host",
      "host_SOLA1",
      "ready",
      "https://namesis.app",
      "דני",
      {
        onUpdateSettings: vi.fn(),
        onToggleHostPlays: vi.fn(),
        onHostNicknameChange: vi.fn(),
        onUpdateAvatar: (next) => {
          soloAvatar = next as typeof soloAvatar;
        },
        onAddBot: vi.fn(),
        onKickPlayer: vi.fn(),
        onStartGame: vi.fn(),
        onNotify: vi.fn(),
      },
      { soloMode: true },
    );
    root.appendChild(soloLobby.element);
    root.querySelector<HTMLButtonElement>("#btn-solo-avatar-toggle")!.click();
    const soloRandomBtn = root.querySelector<HTMLButtonElement>(
      '#solo-avatar-picker [data-avatar-randomize="true"]',
    )!;
    soloRandomBtn.focus();
    soloRandomBtn.click();
    expect(document.activeElement).toBe(soloRandomBtn);
    expect(getAnnouncerText("polite")).toContain(AVATAR_EMOJI_LABELS[soloAvatar.emoji]);
    expect(getAnnouncerText("polite")).toContain(AVATAR_COLOR_STYLES[soloAvatar.color].label);
    soloLobby.dispose();

    // 4. Multiplayer lobby #btn-lobby-avatar-random
    const mpRoom = createRoomState("MPA11", { hostPlays: true });
    mpRoom.players["host_MPA11"] = makePlayer({
      id: "host_MPA11",
      nickname: "דני",
      isHost: true,
      avatarEmoji: "🐸",
      avatarColor: "emerald",
    });
    let mpAvatar = { emoji: "🐸" as const, color: "emerald" as const };
    const mpLobby = createLobbyScreen(
      mpRoom,
      "host",
      "host_MPA11",
      "ready",
      "https://namesis.app",
      "דני",
      {
        onUpdateSettings: vi.fn(),
        onToggleHostPlays: vi.fn(),
        onHostNicknameChange: vi.fn(),
        onUpdateAvatar: (next) => {
          mpAvatar = next as typeof mpAvatar;
        },
        onAddBot: vi.fn(),
        onKickPlayer: vi.fn(),
        onStartGame: vi.fn(),
        onNotify: vi.fn(),
      },
    );
    root.replaceChildren(mpLobby.element);
    const mpRandomBtn = root.querySelector<HTMLButtonElement>("#btn-lobby-avatar-random")!;
    mpRandomBtn.focus();
    mpRandomBtn.click();
    expect(document.activeElement).toBe(mpRandomBtn);
    expect(getAnnouncerText("polite")).toContain(AVATAR_EMOJI_LABELS[mpAvatar.emoji]);
    expect(getAnnouncerText("polite")).toContain(AVATAR_COLOR_STYLES[mpAvatar.color].label);
    mpLobby.dispose();
  });
});
