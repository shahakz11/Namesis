// @vitest-environment jsdom
/**
 * Unit tests for reactive connectivity controller (`src/ui/connectivity.ts`),
 * persistent top-bar offline indicator, Home screen offline soft-gating,
 * app-level multiplayer offline guards, and localized offline Name Insights card recovery.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NameInsights } from "@/data/nameInsights";
import { createRoomState } from "@/engine/room";
import { resetI18nForTests, setLocale, t } from "@/i18n";
import type { ClientReconnectState, createClientTransport } from "@/network/clientTransport";
import { getActiveAnnouncerElement } from "./announcer";
import { mountNamesisApp } from "./app";
import { createNameInsightsCard } from "./components/nameInsights/nameInsightsCard";
import { createConnectivityController, isBrowserOffline } from "./connectivity";
import { createHomeScreen } from "./screens/home";

type MockClientCallbacks = Parameters<typeof createClientTransport>[0];

const hostTransportStartMock = vi.fn();
const hostTransportReconnectMock = vi.fn();
const clientTransportJoinMock = vi.fn();
const clientTransportConnectMock = vi.fn();
let currentClientReconnectState: ClientReconnectState = {
  state: "idle",
  attempt: 0,
  maxAttempts: 3,
  reason: null,
};
let latestClientCallbacks: MockClientCallbacks | null = null;
const clientTransportReconnectMock = vi.fn(() => {
  currentClientReconnectState = {
    state: "reconnecting",
    attempt: 1,
    maxAttempts: 3,
    reason: null,
  };
  latestClientCallbacks?.onReconnectStateChange?.(currentClientReconnectState);
  return true;
});
let latestHostCallbacks: {
  onPeerStatusChange?: (status: string, activeCode?: string) => void;
} | null = null;

vi.mock("@/network/hostTransport", () => ({
  createHostTransport: vi.fn(
    (callbacks?: { onPeerStatusChange?: (status: string, activeCode?: string) => void }) => {
      latestHostCallbacks = callbacks ?? null;
      return {
        start: hostTransportStartMock,
        broadcast: vi.fn(),
        broadcastRoom: vi.fn(),
        sendToPlayer: vi.fn(),
        reconnect: hostTransportReconnectMock,
        kickPeer: vi.fn(),
        dispose: vi.fn(),
      };
    },
  ),
}));

vi.mock("@/network/clientTransport", () => ({
  createClientTransport: vi.fn((callbacks?: MockClientCallbacks) => {
    latestClientCallbacks = callbacks ?? null;
    return {
      get status() {
        return "ready" as const;
      },
      get isLocalTab() {
        return false;
      },
      get reconnectState() {
        return currentClientReconnectState;
      },
      connect: clientTransportConnectMock,
      reconnect: clientTransportReconnectMock,
      join: clientTransportJoinMock,
      sendGuess: vi.fn(),
      sendReady: vi.fn(),
      sendReaction: vi.fn(),
      leave: vi.fn(),
      dispose: vi.fn(),
    };
  }),
}));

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

async function flushMicrotasks(turns = 6): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

const SAMPLE_INSIGHTS: NameInsights = {
  name: "נועה",
  total: 42_500,
  gender: { male: 200, female: 42_300 },
  peakYear: 2004,
  peakYearCount: 1_850,
  decades: [
    { label: "שנות ה-1990", shortLabel: "1990׳", startYear: 1990, endYear: 1999, count: 9_000 },
    { label: "שנות ה-2000", shortLabel: "2000׳", startYear: 2000, endYear: 2009, count: 18_000 },
  ],
};

describe("Connectivity Controller, Offline Gating & Insights Recovery", () => {
  beforeEach(() => {
    setNavigatorOnLine(true);
    window.history.replaceState({}, "", "/");
    localStorage.clear();
    sessionStorage.clear();
    resetI18nForTests();
    hostTransportStartMock.mockClear();
    hostTransportReconnectMock.mockClear();
    clientTransportJoinMock.mockClear();
    clientTransportConnectMock.mockClear();
    clientTransportReconnectMock.mockClear();
    currentClientReconnectState = {
      state: "idle",
      attempt: 0,
      maxAttempts: 3,
      reason: null,
    };
    latestClientCallbacks = null;
    latestHostCallbacks = null;
    document.body.replaceChildren();
  });

  afterEach(() => {
    setNavigatorOnLine(true);
    document.body.replaceChildren();
    vi.restoreAllMocks();
  });

  describe("createConnectivityController", () => {
    it("reads initial navigator.onLine state and notifies subscribers on transitions", () => {
      setNavigatorOnLine(false);
      expect(isBrowserOffline()).toBe(true);

      const controller = createConnectivityController();
      expect(controller.isOffline()).toBe(true);
      expect(controller.isOnline()).toBe(false);

      const events: boolean[] = [];
      const unsubscribe = controller.subscribe((online) => {
        events.push(online);
      });

      // Duplicate offline event should not notify
      window.dispatchEvent(new Event("offline"));
      expect(events).toEqual([]);

      // Transition to online
      setNavigatorOnLine(true);
      window.dispatchEvent(new Event("online"));
      expect(controller.isOnline()).toBe(true);
      expect(controller.isOffline()).toBe(false);
      expect(events).toEqual([true]);

      // Transition back to offline
      setNavigatorOnLine(false);
      window.dispatchEvent(new Event("offline"));
      expect(controller.isOffline()).toBe(true);
      expect(events).toEqual([true, false]);

      // Unsubscribed listener receives no more notifications
      unsubscribe();
      setNavigatorOnLine(true);
      window.dispatchEvent(new Event("online"));
      expect(events).toEqual([true, false]);

      controller.dispose();
    });

    it("removes window online/offline listeners completely on dispose", () => {
      const addSpy = vi.spyOn(window, "addEventListener");
      const removeSpy = vi.spyOn(window, "removeEventListener");

      const controller = createConnectivityController();
      const onlineAdded = addSpy.mock.calls.filter(([type]) => type === "online");
      const offlineAdded = addSpy.mock.calls.filter(([type]) => type === "offline");
      expect(onlineAdded).toHaveLength(1);
      expect(offlineAdded).toHaveLength(1);

      const listener = vi.fn();
      controller.subscribe(listener);
      controller.dispose();

      const onlineRemoved = removeSpy.mock.calls.filter(([type]) => type === "online");
      const offlineRemoved = removeSpy.mock.calls.filter(([type]) => type === "offline");
      expect(onlineRemoved).toHaveLength(1);
      expect(offlineRemoved).toHaveLength(1);
      expect(onlineRemoved[0]?.[1]).toBe(onlineAdded[0]?.[1]);
      expect(offlineRemoved[0]?.[1]).toBe(offlineAdded[0]?.[1]);

      // Events after dispose do nothing
      window.dispatchEvent(new Event("offline"));
      expect(listener).not.toHaveBeenCalled();

      // Idempotent second dispose
      controller.dispose();
      expect(removeSpy.mock.calls.filter(([type]) => type === "online")).toHaveLength(1);
    });
  });

  describe("HomeScreenView.setOffline", () => {
    it("soft-gates multiplayer & resume buttons, preserves inputs, keeps Solo/Daily active, and recovers", () => {
      const onSoloQuickPlay = vi.fn();
      const onStartDailyChallenge = vi.fn();
      const onCreateHostRoom = vi.fn();
      const onJoinRoom = vi.fn();

      const homeView = createHomeScreen(
        {
          initialRoomCode: "K7P2M",
          initialNickname: "דניאל",
          isDeepLinked: false,
          isJoining: false,
          errorMessage: "שגיאה בחיבור",
          errorField: "form",
          resumeSession: { roomCode: "ABCD", nickname: "דניאל" },
          resumeHostSession: {
            roomCode: "HOST1",
            phase: "lobby",
            round: 1,
            roundsCount: 5,
            playerCount: 3,
          },
          dailyChallenge: {
            country: "IL",
            dateKey: "2026-12-28",
            puzzleNumber: 42,
            currentStreak: 2,
            bestStreak: 5,
            todayResult: null,
          },
        },
        {
          onSoloQuickPlay,
          onStartDailyChallenge,
          onCreateHostRoom,
          onJoinRoom,
          onClearDeepLink: vi.fn(),
        },
      );
      document.body.appendChild(homeView.element);

      const roomInput = homeView.element.querySelector<HTMLInputElement>("#inp-room");
      const nickInput = homeView.element.querySelector<HTMLInputElement>("#inp-nick");
      const createRoomBtn = homeView.element.querySelector<HTMLButtonElement>("#btn-create-room");
      const joinRoomBtn = homeView.element.querySelector<HTMLButtonElement>("#btn-join-room");
      const spectateBtn = homeView.element.querySelector<HTMLButtonElement>("#btn-join-spectator");
      const createFromErrorBtn = homeView.element.querySelector<HTMLButtonElement>(
        "#btn-home-create-from-error",
      );
      const resumeHostBtn = homeView.element.querySelector<HTMLButtonElement>(
        "#btn-resume-host-session",
      );
      const resumePlayerBtn =
        homeView.element.querySelector<HTMLButtonElement>("#btn-resume-session");
      const soloBtn = homeView.element.querySelector<HTMLButtonElement>("#btn-solo-quick-play");
      const dailyBtn = homeView.element.querySelector<HTMLButtonElement>("#btn-daily-challenge");
      const dailyHubBtn = homeView.element.querySelector<HTMLButtonElement>("#btn-daily-hub");
      const partyNotice = homeView.element.querySelector<HTMLElement>("#home-party-offline-notice");
      const joinNotice = homeView.element.querySelector<HTMLElement>("#home-join-offline-notice");

      expect(roomInput).not.toBeNull();
      expect(nickInput).not.toBeNull();
      if (roomInput) roomInput.value = "XYZ9";
      if (nickInput) nickInput.value = "נועה";

      // Toggle offline
      homeView.setOffline(true);

      const gatedButtons = [
        createRoomBtn,
        joinRoomBtn,
        spectateBtn,
        createFromErrorBtn,
        resumeHostBtn,
        resumePlayerBtn,
      ];
      for (const btn of gatedButtons) {
        expect(btn).not.toBeNull();
        expect(btn?.disabled).toBe(true);
        expect(btn?.getAttribute("aria-disabled")).toBe("true");
      }

      // Notices visible
      expect(partyNotice?.hidden).toBe(false);
      expect(joinNotice?.hidden).toBe(false);

      // Solo and Daily remain enabled and clickable
      expect(soloBtn?.disabled).toBe(false);
      expect(dailyBtn?.disabled).toBe(false);
      expect(dailyHubBtn?.disabled).toBe(false);
      soloBtn?.click();
      dailyBtn?.click();
      expect(onSoloQuickPlay).toHaveBeenCalledTimes(1);
      expect(onStartDailyChallenge).toHaveBeenCalledTimes(1);

      // Input values preserved
      expect(roomInput?.value).toBe("XYZ9");
      expect(nickInput?.value).toBe("נועה");

      // Toggle back online -> all gated controls recover
      homeView.setOffline(false);

      for (const btn of gatedButtons) {
        expect(btn?.disabled).toBe(false);
        expect(btn?.getAttribute("aria-disabled")).toBeNull();
      }
      expect(partyNotice?.hidden).toBe(true);
      expect(joinNotice?.hidden).toBe(true);
      expect(roomInput?.value).toBe("XYZ9");
      expect(nickInput?.value).toBe("נועה");

      homeView.dispose?.();
    });
  });

  describe("App-level top-bar indicator, announcements, and multiplayer offline guards", () => {
    it("toggles top-bar offline pill, announces politely, preserves Home DOM/inputs, and recovers", () => {
      const root = document.createElement("div");
      document.body.appendChild(root);
      const disposeApp = mountNamesisApp(root);

      const offlinePill = root.querySelector<HTMLElement>("#header-offline-pill");
      const mainMount = root.querySelector<HTMLElement>("#main-content");
      const initialHomeChild = mainMount?.firstElementChild ?? null;
      const roomInput = root.querySelector<HTMLInputElement>("#inp-room");
      const nickInput = root.querySelector<HTMLInputElement>("#inp-nick");

      expect(offlinePill).not.toBeNull();
      expect(offlinePill?.hidden).toBe(true);
      if (roomInput) roomInput.value = "ROOM9";
      if (nickInput) nickInput.value = "שחקן1";

      // Go offline
      setNavigatorOnLine(false);
      window.dispatchEvent(new Event("offline"));

      expect(offlinePill?.hidden).toBe(false);
      expect(offlinePill?.textContent).toContain(t("offB"));
      expect(mainMount?.firstElementChild).toBe(initialHomeChild);
      expect(roomInput?.value).toBe("ROOM9");
      expect(nickInput?.value).toBe("שחקן1");
      expect(root.querySelector<HTMLButtonElement>("#btn-create-room")?.disabled).toBe(true);
      expect(root.querySelector<HTMLButtonElement>("#btn-join-room")?.disabled).toBe(true);
      expect(root.querySelector<HTMLButtonElement>("#btn-solo-quick-play")?.disabled).toBe(false);

      const announcer = getActiveAnnouncerElement();
      expect(announcer?.textContent).toContain(t("offA"));

      // Return online
      setNavigatorOnLine(true);
      window.dispatchEvent(new Event("online"));

      expect(offlinePill?.hidden).toBe(true);
      expect(mainMount?.firstElementChild).toBe(initialHomeChild);
      expect(roomInput?.value).toBe("ROOM9");
      expect(nickInput?.value).toBe("שחקן1");
      expect(root.querySelector<HTMLButtonElement>("#btn-create-room")?.disabled).toBe(false);
      expect(root.querySelector<HTMLButtonElement>("#btn-join-room")?.disabled).toBe(false);
      expect(announcer?.textContent).toContain(t("onA"));

      disposeApp();
    });

    it("guards multiplayer join while offline without starting transports, while Solo Quick Play still works", async () => {
      setNavigatorOnLine(false);
      const root = document.createElement("div");
      document.body.appendChild(root);
      const disposeApp = mountNamesisApp(root);

      const offlinePill = root.querySelector<HTMLElement>("#header-offline-pill");
      expect(offlinePill?.hidden).toBe(false);

      // Submit join form programmatically while offline
      const roomInput = root.querySelector<HTMLInputElement>("#inp-room");
      const nickInput = root.querySelector<HTMLInputElement>("#inp-nick");
      const joinForm = root.querySelector<HTMLFormElement>("form");
      if (roomInput) roomInput.value = "K7P2M";
      if (nickInput) nickInput.value = "דניאל";
      joinForm?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      await flushMicrotasks();

      expect(clientTransportJoinMock).not.toHaveBeenCalled();
      expect(hostTransportStartMock).not.toHaveBeenCalled();
      expect(root.querySelector("#home-error-text")?.textContent).toContain(t("offJ"));

      // Solo Quick Play still starts a local session while offline
      const soloBtn = root.querySelector<HTMLButtonElement>("#btn-solo-quick-play");
      expect(soloBtn?.disabled).toBe(false);
      soloBtn?.click();
      await flushMicrotasks(12);

      expect(hostTransportStartMock).not.toHaveBeenCalled();
      expect(root.querySelector("#btn-exit-room")?.hasAttribute("hidden")).toBe(false);

      disposeApp();
    });

    it("cleans up connectivity listeners when mountNamesisApp is disposed", () => {
      const addSpy = vi.spyOn(window, "addEventListener");
      const removeSpy = vi.spyOn(window, "removeEventListener");

      const root = document.createElement("div");
      document.body.appendChild(root);
      const disposeApp = mountNamesisApp(root);

      const onlineAddedCount = addSpy.mock.calls.filter(([type]) => type === "online").length;
      const offlineAddedCount = addSpy.mock.calls.filter(([type]) => type === "offline").length;
      expect(onlineAddedCount).toBeGreaterThanOrEqual(1);
      expect(offlineAddedCount).toBeGreaterThanOrEqual(1);

      disposeApp();

      const onlineRemovedCount = removeSpy.mock.calls.filter(([type]) => type === "online").length;
      const offlineRemovedCount = removeSpy.mock.calls.filter(
        ([type]) => type === "offline",
      ).length;
      expect(onlineRemovedCount).toBe(onlineAddedCount);
      expect(offlineRemovedCount).toBe(offlineAddedCount);
    });

    it.each(["en", "he"] as const)(
      "keeps #btn-join-room disabled when editing #inp-room or #inp-nick after a validation error while offline (%s)",
      async (locale) => {
        await setLocale(locale, { persist: false });
        const root = document.createElement("div");
        document.body.appendChild(root);
        const disposeApp = mountNamesisApp(root);

        const roomInput = root.querySelector<HTMLInputElement>("#inp-room");
        const nickInput = root.querySelector<HTMLInputElement>("#inp-nick");
        const joinBtn = root.querySelector<HTMLButtonElement>("#btn-join-room");
        const joinForm = root.querySelector<HTMLFormElement>("form");
        expect(roomInput).not.toBeNull();
        expect(nickInput).not.toBeNull();
        expect(joinBtn).not.toBeNull();

        // 1. Trigger a room-code validation error while online, then go offline
        if (roomInput) roomInput.value = "A";
        if (nickInput) nickInput.value = locale === "en" ? "Alex" : "דניאל";
        joinForm?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
        await flushMicrotasks();
        expect(root.querySelector("#home-error-text")?.textContent).toContain(
          t("app.invalidRoomCode"),
        );

        setNavigatorOnLine(false);
        window.dispatchEvent(new Event("offline"));
        expect(joinBtn?.disabled).toBe(true);
        expect(joinBtn?.getAttribute("aria-disabled")).toBe("true");

        // Editing #inp-room clears the validation banner but keeps #btn-join-room gated
        if (roomInput) {
          roomInput.value = "AB";
          roomInput.dispatchEvent(new Event("input", { bubbles: true }));
        }
        expect(root.querySelector("#home-error-text")?.textContent).toBe("");
        expect(joinBtn?.disabled).toBe(true);
        expect(joinBtn?.getAttribute("aria-disabled")).toBe("true");

        // 2. Come online, trigger a nickname validation error, go offline, and edit #inp-nick
        setNavigatorOnLine(true);
        window.dispatchEvent(new Event("online"));
        expect(joinBtn?.disabled).toBe(false);

        if (roomInput) roomInput.value = "K7P2M";
        if (nickInput) nickInput.value = "A";
        joinForm?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
        await flushMicrotasks();
        expect(root.querySelector("#home-error-text")?.textContent).toContain(
          t("app.invalidNickname"),
        );

        setNavigatorOnLine(false);
        window.dispatchEvent(new Event("offline"));
        expect(joinBtn?.disabled).toBe(true);
        expect(joinBtn?.getAttribute("aria-disabled")).toBe("true");

        if (nickInput) {
          nickInput.value = locale === "en" ? "Alex" : "נועה";
          nickInput.dispatchEvent(new Event("input", { bubbles: true }));
        }
        expect(root.querySelector("#home-error-text")?.textContent).toBe("");
        expect(joinBtn?.disabled).toBe(true);
        expect(joinBtn?.getAttribute("aria-disabled")).toBe("true");

        disposeApp();
      },
    );

    it.each([
      { from: "en" as const, to: "he" as const },
      { from: "he" as const, to: "en" as const },
    ])(
      "re-localizes offline join error on locale switch ($from -> $to) and clears it on reconnect",
      async ({ from, to }) => {
        await setLocale(from, { persist: false });
        setNavigatorOnLine(false);

        const root = document.createElement("div");
        document.body.appendChild(root);
        const disposeApp = mountNamesisApp(root);

        const roomInput = root.querySelector<HTMLInputElement>("#inp-room");
        const nickInput = root.querySelector<HTMLInputElement>("#inp-nick");
        const joinForm = root.querySelector<HTMLFormElement>("form");
        if (roomInput) roomInput.value = "K7P2M";
        if (nickInput) nickInput.value = from === "en" ? "Alex" : "דניאל";

        joinForm?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
        await flushMicrotasks();

        const initialOfflineError = t("offJ");
        expect(root.querySelector("#home-error-text")?.textContent).toBe(initialOfflineError);

        // Switch locale while still offline -> error re-localizes to new locale
        await setLocale(to, { persist: false });
        await flushMicrotasks();

        const switchedOfflineError = t("offJ");
        expect(switchedOfflineError).not.toBe(initialOfflineError);
        expect(root.querySelector("#home-error-text")?.textContent).toBe(switchedOfflineError);
        expect(root.querySelector<HTMLButtonElement>("#btn-join-room")?.disabled).toBe(true);

        // Reconnect -> offline join error clears cleanly regardless of active locale
        setNavigatorOnLine(true);
        window.dispatchEvent(new Event("online"));
        await flushMicrotasks();

        expect(root.querySelector("#home-error-text")?.textContent).toBe("");
        expect(root.querySelector<HTMLButtonElement>("#btn-join-room")?.disabled).toBe(false);

        disposeApp();
      },
    );

    it.each(["en", "he"] as const)(
      "immediately syncs Party Lobby badge, host disconnect banner, offline reconnect guard, and online recovery (%s)",
      async (locale) => {
        await setLocale(locale, { persist: false });
        const root = document.createElement("div");
        document.body.appendChild(root);
        const disposeApp = mountNamesisApp(root);

        // Enter a live Party Lobby as host
        const createBtn = root.querySelector<HTMLButtonElement>("#btn-create-room");
        expect(createBtn).not.toBeNull();
        createBtn?.click();
        await flushMicrotasks(16);

        // Simulate host transport reaching ready state
        latestHostCallbacks?.onPeerStatusChange?.("ready");
        await flushMicrotasks();

        const badge = root.querySelector<HTMLElement>("#peer-status-badge");
        expect(badge).not.toBeNull();
        expect(badge?.textContent).toContain(t("lobby.peer.readyHost"));

        const mainMount = root.querySelector<HTMLElement>("#main-content");
        const mountedLobbyChild = mainMount?.firstElementChild ?? null;

        // Browser goes offline -> badge and host banner immediately update without unmounting lobby
        setNavigatorOnLine(false);
        window.dispatchEvent(new Event("offline"));
        await flushMicrotasks(8);

        expect(mainMount?.firstElementChild).toBe(mountedLobbyChild);
        expect(root.querySelector<HTMLElement>("#header-offline-pill")?.hidden).toBe(false);
        expect(badge?.textContent).toContain(t("lobby.peer.offline"));
        expect(badge?.textContent).not.toContain(t("lobby.peer.readyHost"));

        const bannerWrap = root.querySelector<HTMLElement>("#host-status-banner-wrap");
        const bannerTitle = root.querySelector<HTMLElement>("#host-disconnect-banner-title");
        const bannerSubtitle = root.querySelector<HTMLElement>("#host-disconnect-banner-subtitle");
        const bannerReconnectBtn = root.querySelector<HTMLButtonElement>(
          "#btn-host-banner-reconnect",
        );

        expect(bannerWrap).not.toBeNull();
        expect(bannerWrap?.hidden).toBe(false);
        expect(bannerTitle?.textContent).toBe(t("hOt"));
        expect(bannerSubtitle?.textContent).toBe(t("hDs"));
        expect(bannerReconnectBtn?.textContent).toContain(t("hRb"));

        // Clicking Reconnect while still offline shows offline toast instead of starting reconnect loop
        bannerReconnectBtn?.click();
        await flushMicrotasks();
        expect(hostTransportReconnectMock).not.toHaveBeenCalled();
        expect(root.textContent).toContain(t("offP"));

        // Browser comes back online -> triggers host reconnect recovery and restores status
        setNavigatorOnLine(true);
        window.dispatchEvent(new Event("online"));
        await flushMicrotasks(8);

        expect(hostTransportReconnectMock).toHaveBeenCalledTimes(1);
        expect(root.querySelector<HTMLElement>("#header-offline-pill")?.hidden).toBe(true);
        expect(badge?.textContent).toContain(t("lobby.peer.readyHost"));
        expect(bannerWrap?.hidden).toBe(true);

        disposeApp();
      },
    );

    async function mountAndJoinAsRole(
      root: HTMLElement,
      joinRole: "player" | "spectator",
    ): Promise<() => void> {
      const disposeApp = mountNamesisApp(root);

      const codeInput = root.querySelector<HTMLInputElement>("#inp-room");
      const nickInput = root.querySelector<HTMLInputElement>("#inp-nick");
      expect(codeInput).not.toBeNull();
      expect(nickInput).not.toBeNull();
      if (!codeInput || !nickInput) {
        throw new Error("Expected room code and nickname inputs on home screen");
      }
      codeInput.value = "ROOM1";
      nickInput.value = joinRole === "spectator" ? "צופה" : "יעל";
      codeInput
        .closest("form")
        ?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      await flushMicrotasks(16);

      expect(latestClientCallbacks).not.toBeNull();
      const joinedRoom = createRoomState("ROOM1", { hostPlays: false, roundDurationSec: 30 });
      joinedRoom.phase = "lobby";
      if (joinRole === "player") {
        joinedRoom.players.p_guest = {
          id: "p_guest",
          nickname: "יעל",
          score: 0,
          connected: true,
          isHost: false,
          isBot: false,
          joinedMidRound: false,
          streak: 0,
          validRounds: 0,
          firstPlaceCount: 0,
          bestRarityCount: null,
        };
      } else {
        joinedRoom.spectators = {
          s_guest: {
            id: "s_guest",
            nickname: "צופה",
            connected: true,
            joinedAt: Date.now(),
          },
        };
      }

      latestClientCallbacks?.onJoinAck({
        type: "JOIN_ACK",
        playerId: joinRole === "spectator" ? "s_guest" : "p_guest",
        accepted: true,
        role: joinRole,
        assignedNickname: joinRole === "spectator" ? "צופה" : "יעל",
        room: joinedRoom,
      });
      latestClientCallbacks?.onStatusChange("ready");
      await flushMicrotasks(12);

      return disposeApp;
    }

    it.each(["player", "spectator"] as const)(
      "auto-reconnects %s when browser returns online after connection_lost and closes overlay once idle",
      async (joinRole) => {
        const root = document.createElement("div");
        document.body.appendChild(root);
        const disposeApp = await mountAndJoinAsRole(root, joinRole);

        // Browser drops offline and client transport exhausts retries into connection_lost
        setNavigatorOnLine(false);
        window.dispatchEvent(new Event("offline"));
        currentClientReconnectState = {
          state: "offline",
          attempt: 3,
          maxAttempts: 3,
          reason: "connection_lost",
        };
        latestClientCallbacks?.onReconnectStateChange?.(currentClientReconnectState);
        await flushMicrotasks(16);

        const overlay = root.querySelector<HTMLElement>("#overlay-host-reconnecting");
        expect(overlay).not.toBeNull();
        expect(overlay?.getAttribute("data-reconnect-state")).toBe("offline");
        expect(clientTransportReconnectMock).not.toHaveBeenCalled();

        // Browser returns online -> automatically calls clientTransport.reconnect()
        setNavigatorOnLine(true);
        window.dispatchEvent(new Event("online"));
        await flushMicrotasks(16);

        expect(clientTransportReconnectMock).toHaveBeenCalledTimes(1);
        expect(
          root
            .querySelector<HTMLElement>("#overlay-host-reconnecting")
            ?.getAttribute("data-reconnect-state"),
        ).toBe("reconnecting");

        // Once transport returns to idle, overlay closes cleanly
        currentClientReconnectState = {
          state: "idle",
          attempt: 0,
          maxAttempts: 3,
          reason: null,
        };
        latestClientCallbacks?.onReconnectStateChange?.(currentClientReconnectState);
        await flushMicrotasks(8);

        expect(root.querySelector("#overlay-host-reconnecting")).toBeNull();

        disposeApp();
      },
    );

    it("triggers immediate clientTransport.reconnect() on browser online while already reconnecting", async () => {
      const root = document.createElement("div");
      document.body.appendChild(root);
      const disposeApp = await mountAndJoinAsRole(root, "player");

      setNavigatorOnLine(false);
      window.dispatchEvent(new Event("offline"));
      currentClientReconnectState = {
        state: "reconnecting",
        attempt: 2,
        maxAttempts: 3,
        reason: null,
      };
      latestClientCallbacks?.onReconnectStateChange?.(currentClientReconnectState);
      await flushMicrotasks(16);

      expect(
        root
          .querySelector<HTMLElement>("#overlay-host-reconnecting")
          ?.getAttribute("data-reconnect-state"),
      ).toBe("reconnecting");

      setNavigatorOnLine(true);
      window.dispatchEvent(new Event("online"));
      await flushMicrotasks(12);

      expect(clientTransportReconnectMock).toHaveBeenCalledTimes(1);

      disposeApp();
    });

    it.each([
      {
        label: "room_closed",
        reconnectState: {
          state: "offline",
          attempt: 3,
          maxAttempts: 3,
          reason: "room_closed",
        } satisfies ClientReconnectState,
        expectedOverlayState: "offline",
      },
      {
        label: "migrating",
        reconnectState: {
          state: "migrating",
          attempt: 1,
          maxAttempts: 3,
          reason: null,
        } satisfies ClientReconnectState,
        expectedOverlayState: "migrating",
      },
      {
        label: "idle",
        reconnectState: {
          state: "idle",
          attempt: 0,
          maxAttempts: 3,
          reason: null,
        } satisfies ClientReconnectState,
        expectedOverlayState: null,
      },
    ])(
      "does not call clientTransport.reconnect() on browser online when state is $label",
      async ({ reconnectState, expectedOverlayState }) => {
        const root = document.createElement("div");
        document.body.appendChild(root);
        const disposeApp = await mountAndJoinAsRole(root, "player");

        setNavigatorOnLine(false);
        window.dispatchEvent(new Event("offline"));
        currentClientReconnectState = reconnectState;
        latestClientCallbacks?.onReconnectStateChange?.(currentClientReconnectState);
        await flushMicrotasks(16);

        setNavigatorOnLine(true);
        window.dispatchEvent(new Event("online"));
        await flushMicrotasks(12);

        expect(clientTransportReconnectMock).not.toHaveBeenCalled();
        const overlay = root.querySelector<HTMLElement>("#overlay-host-reconnecting");
        if (expectedOverlayState === null) {
          expect(overlay).toBeNull();
        } else {
          expect(overlay?.getAttribute("data-reconnect-state")).toBe(expectedOverlayState);
        }

        disposeApp();
      },
    );
  });

  describe("createNameInsightsCard offline copy and reconnect recovery", () => {
    it("renders localized Hebrew (IL / CBS) offline copy and auto-reloads when online fires", async () => {
      setNavigatorOnLine(false);
      let shouldFail = true;
      const loader = vi.fn(async () => {
        if (shouldFail) {
          throw new TypeError("Failed to fetch");
        }
        return SAMPLE_INSIGHTS;
      });

      const card = createNameInsightsCard({
        country: "IL",
        candidates: [{ name: "נועה", playerNames: ["דניאל"], isWinner: true }],
        loader,
      });
      document.body.appendChild(card.element);
      await flushMicrotasks();

      const offlineErrorEl = card.element.querySelector("[data-insights-offline-error='true']");
      expect(offlineErrorEl).not.toBeNull();
      expect(offlineErrorEl?.textContent).toContain("אין חיבור לאינטרנט");
      expect(offlineErrorEl?.textContent).toContain("למ״ס");
      expect(loader).toHaveBeenCalledTimes(1);

      // Reconnect -> card automatically reloads and renders insights
      shouldFail = false;
      setNavigatorOnLine(true);
      window.dispatchEvent(new Event("online"));
      await flushMicrotasks();

      expect(loader).toHaveBeenCalledTimes(2);
      expect(card.element.querySelector("[data-insights-error='true']")).toBeNull();
      expect(card.element.textContent).toContain("42,500");

      card.dispose();
    });

    it("renders localized English (US / SSA) offline copy when offline in US mode", async () => {
      await setLocale("en", { persist: false });
      setNavigatorOnLine(false);

      const loader = vi.fn(async () => {
        throw new TypeError("Failed to fetch");
      });

      const card = createNameInsightsCard({
        country: "US",
        candidates: [{ name: "Olivia", playerNames: ["Alex"], isWinner: true }],
        loader,
      });
      document.body.appendChild(card.element);
      await flushMicrotasks();

      const offlineErrorEl = card.element.querySelector("[data-insights-offline-error='true']");
      expect(offlineErrorEl).not.toBeNull();
      expect(offlineErrorEl?.textContent).toContain("You're offline");
      expect(offlineErrorEl?.textContent).toContain("SSA");

      card.dispose();
    });

    it("still renders cached insights normally while offline and cleans up online listener on dispose", async () => {
      setNavigatorOnLine(false);
      const addSpy = vi.spyOn(window, "addEventListener");
      const removeSpy = vi.spyOn(window, "removeEventListener");

      const loader = vi.fn(async () => SAMPLE_INSIGHTS);
      const card = createNameInsightsCard({
        country: "IL",
        candidates: [{ name: "נועה", playerNames: ["דניאל"], isWinner: true }],
        loader,
      });
      document.body.appendChild(card.element);
      await flushMicrotasks();

      expect(card.element.querySelector("[data-insights-error='true']")).toBeNull();
      expect(card.element.textContent).toContain("42,500");

      card.dispose();

      const onlineAdded = addSpy.mock.calls.filter(([type]) => type === "online");
      const onlineRemoved = removeSpy.mock.calls.filter(([type]) => type === "online");
      expect(onlineAdded).toHaveLength(1);
      expect(onlineRemoved).toHaveLength(1);
      expect(onlineRemoved[0]?.[1]).toBe(onlineAdded[0]?.[1]);
    });
  });
});
