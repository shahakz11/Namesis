// @vitest-environment jsdom
/**
 * Unit tests for Podium highlight insights empty state, 420px chunk-load skeleton
 * geometry, and offline chunk-load recovery with automatic `online` retry.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as nameInsightsData from "@/data/nameInsights";
import { createRoomState } from "@/engine/room";
import { resetI18nForTests, setLocale, t } from "@/i18n";
import type { CountryCode, Player, RoomState } from "@/types";
import { getActiveAnnouncerElement, mountAnnouncerScope } from "./announcer";
import { createNameInsightsCard } from "./components/nameInsights/nameInsightsCard";
import { nameInsightsCardLoader } from "./loaders/componentLoaders";
import { createPodiumScreen } from "./screens/podium";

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

function setNavigatorOnLine(value: boolean): void {
  Object.defineProperty(window.navigator, "onLine", {
    configurable: true,
    get: () => value,
  });
}

async function flushMicrotasks(turns = 8): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

function makePlayer(overrides: Partial<Player> = {}): Player {
  return {
    id: overrides.id ?? "p1",
    nickname: overrides.nickname ?? "יעל",
    score: overrides.score ?? 120,
    isBot: overrides.isBot ?? false,
    isHost: overrides.isHost ?? false,
    connected: overrides.connected ?? true,
    joinedMidRound: overrides.joinedMidRound ?? false,
    streak: overrides.streak ?? 1,
    validRounds: overrides.validRounds ?? 2,
    firstPlaceCount: overrides.firstPlaceCount ?? 1,
    bestRarityCount: overrides.bestRarityCount ?? 500,
  };
}

function makePodiumRoom(
  options: {
    country?: CountryCode;
    singleCandidate?: boolean;
    rarestName?: string;
    mostCommonName?: string;
  } = {},
): RoomState {
  const country = options.country ?? "IL";
  const room = createRoomState("POD99", { hostPlays: true, country });
  room.phase = "podium";
  room.players.p1 = makePlayer({ id: "p1", nickname: "יעל", isHost: true, score: 200 });
  room.players.p2 = makePlayer({ id: "p2", nickname: "דני", isHost: false, score: 150 });
  const rarestName = options.rarestName ?? (country === "US" ? "Zephaniah" : "עתליה");
  room.rarestOverall = {
    name: rarestName,
    count: 120,
    playerId: "p1",
    nickname: "יעל",
    round: 1,
  };
  if (options.singleCandidate) {
    room.mostCommonOverall = {
      name: rarestName,
      count: 120,
      playerId: "p1",
      nickname: "יעל",
      round: 1,
    };
    room.totalDuplicateCollisions = 2;
  } else {
    room.mostCommonOverall = {
      name: options.mostCommonName ?? (country === "US" ? "Olivia" : "דוד"),
      count: 97_354,
      playerId: "p2",
      nickname: "דני",
      round: 2,
    };
  }
  return room;
}

describe("Podium Insights: Empty State, Skeleton Geometry, and Offline Retry", () => {
  let root: HTMLDivElement;

  beforeEach(() => {
    setNavigatorOnLine(true);
    window.history.replaceState({}, "", "/");
    localStorage.clear();
    sessionStorage.clear();
    resetI18nForTests();
    root = document.createElement("div");
    document.body.replaceChildren(root);
  });

  afterEach(() => {
    setNavigatorOnLine(true);
    nameInsightsCardLoader.reset();
    document.body.replaceChildren();
    vi.restoreAllMocks();
  });

  describe("createNameInsightsCard single-candidate empty state", () => {
    it("preserves default auto-hide when showEmptyStateForSingleCandidate is false/omitted", async () => {
      const card = createNameInsightsCard({
        country: "IL",
        candidates: [{ name: "זרגלון", playerNames: ["יעל"], isWinner: true }],
        loader: async () => null,
      });
      root.appendChild(card.element);
      await flushMicrotasks();

      expect(card.element.hidden).toBe(true);
      expect(card.element.querySelector('[data-insights-empty="true"]')).toBeNull();
      card.dispose();
    });

    it("keeps single-candidate empty state visible, omits iEmpH, and restores focus to headingTitle", async () => {
      let attempt = 0;
      const card = createNameInsightsCard({
        country: "IL",
        candidates: [{ name: "זרגלון", playerNames: ["יעל"] }],
        showEmptyStateForSingleCandidate: true,
        loader: async () => {
          attempt += 1;
          if (attempt === 1) {
            throw new Error("Transient error");
          }
          return null;
        },
      });
      root.appendChild(card.element);
      await flushMicrotasks();

      const retryBtn = card.element.querySelector<HTMLButtonElement>(
        '[data-insights-retry-btn="true"]',
      );
      expect(retryBtn).not.toBeNull();
      retryBtn?.focus();
      expect(document.activeElement).toBe(retryBtn);

      // Click retry -> transitions from error (focused button) to single-candidate empty state
      retryBtn?.click();
      await flushMicrotasks();

      expect(card.element.hidden).toBe(false);
      const emptyEl = card.element.querySelector<HTMLElement>('[data-insights-empty="true"]');
      expect(emptyEl).not.toBeNull();
      expect(emptyEl?.textContent).toContain(t("iEmp", { source: t("iIlN"), name: "זרגלון" }));
      expect(emptyEl?.textContent).not.toContain(t("iEmpH"));

      const heading = card.element.querySelector<HTMLElement>("h2");
      expect(document.activeElement).toBe(heading);
      card.dispose();
    });

    it("still renders iEmpH hint when multiple candidates exist", async () => {
      const card = createNameInsightsCard({
        country: "IL",
        candidates: [
          { name: "זרגלון", playerNames: ["יעל"] },
          { name: "דוד", playerNames: ["דני"] },
        ],
        showEmptyStateForSingleCandidate: true,
        loader: async () => null,
      });
      root.appendChild(card.element);
      await flushMicrotasks();

      const emptyEl = card.element.querySelector<HTMLElement>('[data-insights-empty="true"]');
      expect(emptyEl).not.toBeNull();
      expect(emptyEl?.textContent).toContain(t("iEmpH"));
      card.dispose();
    });
  });

  describe("Podium single-candidate empty state", () => {
    it("renders visible empty state without iEmpH when single highlight has no dataset match", async () => {
      const loadInsightsSpy = vi
        .spyOn(nameInsightsData, "loadNameInsights")
        .mockResolvedValue(null);
      const room = makePodiumRoom({ singleCandidate: true, rarestName: "זרגלון" });

      const podiumView = createPodiumScreen(
        room,
        "host",
        "p1",
        "https://namesis.app/?room=POD99",
        {
          onPlayAgain: vi.fn(),
          onReturnHome: vi.fn(),
          onNotify: vi.fn(),
          onPlayCue: vi.fn(),
        },
        { suppressCelebration: true },
      );
      root.appendChild(podiumView.element);

      const rarestBtn = root.querySelector<HTMLButtonElement>(
        '[data-podium-highlight-inspect="rarest"]',
      )!;
      const slot = root.querySelector<HTMLElement>("#podium-insights-slot")!;

      rarestBtn.click();
      await vi.waitFor(() => {
        expect(slot.querySelector('[data-insights-empty="true"]')).not.toBeNull();
      });

      const card = slot.querySelector<HTMLElement>("#podium-insights-card")!;
      expect(slot.hidden).toBe(false);
      expect(card.hidden).toBe(false);
      expect(rarestBtn.getAttribute("aria-expanded")).toBe("true");
      expect(card.textContent).toContain(t("iEmp", { source: t("iIlN"), name: "זרגלון" }));
      expect(card.textContent).not.toContain(t("iEmpH"));
      expect(loadInsightsSpy).toHaveBeenCalledWith("זרגלון");

      // Second click collapses cleanly
      rarestBtn.click();
      expect(slot.hidden).toBe(true);
      expect(rarestBtn.getAttribute("aria-expanded")).toBe("false");

      podiumView.dispose?.();
    });
  });

  describe("Podium chunk-load skeleton geometry", () => {
    it("reserves min-h-[420px], h-[160px] chart, sector bar, and switcher pills for multi-candidate IL podium", () => {
      nameInsightsCardLoader.reset();
      vi.spyOn(nameInsightsCardLoader, "load").mockImplementation(() => new Promise(() => {}));

      const room = makePodiumRoom({ country: "IL", singleCandidate: false });
      const podiumView = createPodiumScreen(
        room,
        "host",
        "p1",
        "https://namesis.app/?room=POD99",
        {
          onPlayAgain: vi.fn(),
          onReturnHome: vi.fn(),
          onNotify: vi.fn(),
          onPlayCue: vi.fn(),
        },
        { suppressCelebration: true },
      );
      root.appendChild(podiumView.element);

      root.querySelector<HTMLButtonElement>('[data-podium-highlight-inspect="rarest"]')?.click();

      const loading = root.querySelector<HTMLElement>('[data-podium-insights-loading="true"]');
      expect(loading).not.toBeNull();
      const body = loading?.querySelector<HTMLElement>(
        '[data-podium-insights-skeleton-body="true"]',
      );
      expect(body?.className).toContain("min-h-[420px]");

      const chart = loading?.querySelector<HTMLElement>(
        '[data-podium-insights-skeleton-chart="true"]',
      );
      expect(chart?.className).toContain("h-[160px]");

      const sector = loading?.querySelector<HTMLElement>(
        '[data-podium-insights-skeleton-sector="true"]',
      );
      expect(sector).not.toBeNull();

      const switcher = loading?.querySelector<HTMLElement>(
        '[data-podium-insights-skeleton-switcher="true"]',
      );
      expect(switcher).not.toBeNull();
      expect(switcher?.children.length).toBe(2);
      expect(switcher?.children[0]?.className).toContain("min-h-[44px]");

      podiumView.dispose?.();
    });

    it("omits sector bar in US mode and omits switcher placeholder for single-candidate podium", () => {
      nameInsightsCardLoader.reset();
      vi.spyOn(nameInsightsCardLoader, "load").mockImplementation(() => new Promise(() => {}));

      const room = makePodiumRoom({ country: "US", singleCandidate: true });
      const podiumView = createPodiumScreen(
        room,
        "host",
        "p1",
        "https://namesis.app/?room=POD99",
        {
          onPlayAgain: vi.fn(),
          onReturnHome: vi.fn(),
          onNotify: vi.fn(),
          onPlayCue: vi.fn(),
        },
        { suppressCelebration: true },
      );
      root.appendChild(podiumView.element);

      root.querySelector<HTMLButtonElement>('[data-podium-highlight-inspect="rarest"]')?.click();

      const loading = root.querySelector<HTMLElement>('[data-podium-insights-loading="true"]');
      expect(loading).not.toBeNull();
      expect(
        loading?.querySelector('[data-podium-insights-skeleton-body="true"]')?.className,
      ).toContain("min-h-[420px]");
      expect(
        loading?.querySelector('[data-podium-insights-skeleton-chart="true"]')?.className,
      ).toContain("h-[160px]");
      expect(loading?.querySelector('[data-podium-insights-skeleton-sector="true"]')).toBeNull();
      expect(loading?.querySelector('[data-podium-insights-skeleton-switcher="true"]')).toBeNull();

      podiumView.dispose?.();
    });
  });

  describe("Podium offline chunk-load error and online auto-retry", () => {
    it("renders localized Hebrew (IL / CBS) offline copy and auto-retries when window online fires", async () => {
      nameInsightsCardLoader.reset();
      setNavigatorOnLine(false);
      vi.spyOn(nameInsightsData, "loadNameInsights").mockResolvedValue(null);

      const actualMod = await import("./components/nameInsights/nameInsightsCard");
      const loadSpy = vi
        .spyOn(nameInsightsCardLoader, "load")
        .mockRejectedValueOnce(new TypeError("Failed to fetch"))
        .mockResolvedValueOnce(actualMod);

      const room = makePodiumRoom({ country: "IL", singleCandidate: false });
      const podiumView = createPodiumScreen(
        room,
        "host",
        "p1",
        "https://namesis.app/?room=POD99",
        {
          onPlayAgain: vi.fn(),
          onReturnHome: vi.fn(),
          onNotify: vi.fn(),
          onPlayCue: vi.fn(),
        },
        { suppressCelebration: true },
      );
      root.appendChild(podiumView.element);
      const unmountAnnouncer = mountAnnouncerScope(root, "root");

      try {
        root.querySelector<HTMLButtonElement>('[data-podium-highlight-inspect="rarest"]')?.click();
        await flushMicrotasks();

        const offlineErr = root.querySelector<HTMLElement>(
          '[data-podium-insights-offline-error="true"]',
        );
        expect(offlineErr).not.toBeNull();
        expect(offlineErr?.textContent).toContain("אין חיבור לאינטרנט");
        expect(offlineErr?.textContent).toContain("למ״ס");
        expect(offlineErr?.textContent).toContain(t("iOffErrS"));
        expect(loadSpy).toHaveBeenCalledTimes(1);

        const announcer = getActiveAnnouncerElement();
        const assertiveText = Array.from(
          announcer?.querySelectorAll('[data-namesis-live-region="assertive"]') ?? [],
        )
          .map((el) => el.textContent ?? "")
          .join("");
        expect(assertiveText).toContain("אין חיבור לאינטרנט");

        // Reconnect -> automatically retries and mounts #podium-insights-card
        setNavigatorOnLine(true);
        window.dispatchEvent(new Event("online"));
        await flushMicrotasks();

        expect(loadSpy).toHaveBeenCalledTimes(2);
        expect(root.querySelector('[data-podium-insights-error="true"]')).toBeNull();
        expect(root.querySelector("#podium-insights-card")).not.toBeNull();
      } finally {
        unmountAnnouncer();
        podiumView.dispose?.();
      }
    });

    it("renders localized English (US / SSA) offline copy when offline in US mode", async () => {
      await setLocale("en", { persist: false });
      nameInsightsCardLoader.reset();
      setNavigatorOnLine(false);
      vi.spyOn(nameInsightsCardLoader, "load").mockRejectedValueOnce(
        new TypeError("Failed to fetch"),
      );

      const room = makePodiumRoom({ country: "US", singleCandidate: false });
      const podiumView = createPodiumScreen(
        room,
        "host",
        "p1",
        "https://namesis.app/?room=POD99",
        {
          onPlayAgain: vi.fn(),
          onReturnHome: vi.fn(),
          onNotify: vi.fn(),
          onPlayCue: vi.fn(),
        },
        { suppressCelebration: true, locale: "en" },
      );
      root.appendChild(podiumView.element);

      root.querySelector<HTMLButtonElement>('[data-podium-highlight-inspect="rarest"]')?.click();
      await flushMicrotasks();

      const offlineErr = root.querySelector<HTMLElement>(
        '[data-podium-insights-offline-error="true"]',
      );
      expect(offlineErr).not.toBeNull();
      expect(offlineErr?.textContent).toContain("You're offline");
      expect(offlineErr?.textContent).toContain("SSA");
      expect(offlineErr?.textContent).toContain(t("iOffErrS"));

      podiumView.dispose?.();
    });

    it("clears offlineFailedHighlightName on collapse, manual retry, and dispose, and removes online listener", async () => {
      nameInsightsCardLoader.reset();
      setNavigatorOnLine(false);

      const addSpy = vi.spyOn(window, "addEventListener");
      const removeSpy = vi.spyOn(window, "removeEventListener");
      const loadSpy = vi
        .spyOn(nameInsightsCardLoader, "load")
        .mockRejectedValueOnce(new TypeError("Failed to fetch"))
        .mockRejectedValueOnce(new TypeError("Failed to fetch"))
        .mockImplementationOnce(() => new Promise(() => {}));

      const room = makePodiumRoom({ country: "IL", singleCandidate: false });
      const podiumView = createPodiumScreen(
        room,
        "host",
        "p1",
        "https://namesis.app/?room=POD99",
        {
          onPlayAgain: vi.fn(),
          onReturnHome: vi.fn(),
          onNotify: vi.fn(),
          onPlayCue: vi.fn(),
        },
        { suppressCelebration: true },
      );
      root.appendChild(podiumView.element);

      const rarestBtn = root.querySelector<HTMLButtonElement>(
        '[data-podium-highlight-inspect="rarest"]',
      )!;
      const slot = root.querySelector<HTMLElement>("#podium-insights-slot")!;

      // 1. Fail offline, then collapse -> online event must NOT reopen or retry
      rarestBtn.click();
      await flushMicrotasks();
      expect(loadSpy).toHaveBeenCalledTimes(1);
      expect(root.querySelector('[data-podium-insights-offline-error="true"]')).not.toBeNull();

      rarestBtn.click();
      expect(slot.hidden).toBe(true);

      setNavigatorOnLine(true);
      window.dispatchEvent(new Event("online"));
      await flushMicrotasks();
      expect(loadSpy).toHaveBeenCalledTimes(1);
      expect(slot.hidden).toBe(true);

      // 2. Fail offline again, click manual retry -> clears offline state so online event does not double-fire
      setNavigatorOnLine(false);
      rarestBtn.click();
      await flushMicrotasks();
      expect(loadSpy).toHaveBeenCalledTimes(2);

      const retryBtn = root.querySelector<HTMLButtonElement>('[data-podium-insights-retry="true"]');
      expect(retryBtn).not.toBeNull();
      retryBtn?.click();
      expect(loadSpy).toHaveBeenCalledTimes(3);

      setNavigatorOnLine(true);
      window.dispatchEvent(new Event("online"));
      await flushMicrotasks();
      expect(loadSpy).toHaveBeenCalledTimes(3);

      // 3. Dispose removes exact window online listener
      const onlineAdded = addSpy.mock.calls.filter(([type]) => type === "online");
      expect(onlineAdded).toHaveLength(1);

      podiumView.dispose?.();

      const onlineRemoved = removeSpy.mock.calls.filter(([type]) => type === "online");
      expect(onlineRemoved).toHaveLength(1);
      expect(onlineRemoved[0]?.[1]).toBe(onlineAdded[0]?.[1]);
    });
  });
});
