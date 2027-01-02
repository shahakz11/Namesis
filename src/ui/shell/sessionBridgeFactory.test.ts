import { afterEach, describe, expect, it, vi } from "vitest";
import type { SoundController } from "@/audio";
import { DEFAULT_PLAYER_AVATAR, GAME_COUNTRIES } from "@/types";
import type { ConnectivityController } from "../connectivity";
import { sessionControllerLoader } from "../loaders/sessionLoaders";
import type { PwaInstallController } from "../pwaInstall";
import type { HomeScreenView } from "../screens/home";
import type { SessionController } from "../sessionController";
import type { SwUpdateCoordinator } from "../swUpdate";
import type { ModalLaunchersController } from "./modalLaunchers";
import type { OfflinePackReadinessByCountry } from "./offlinePack";
import { createSessionBridge } from "./sessionBridgeFactory";
import type { ToastController } from "./toastController";

function makeBridgeDeps() {
  const root = document.createElement("div");
  const auroraLayer = document.createElement("div");
  const screenMount = document.createElement("main");
  const toastRegion = document.createElement("div");
  const modalRoot = document.createElement("div");

  const st = {
    cc: "IL" as const,
    join: false,
    err: null as { kind: "i18n"; key: "app.screenLoadErr" } | null,
    errF: null as "form" | null,
    spec: false,
    specN: 0,
    av: { ...DEFAULT_PLAYER_AVATAR },
    nick: "Dana",
    code: "ABCD",
    deep: true,
    dead: false,
    pack: Object.fromEntries(
      GAME_COUNTRIES.map((code) => [code, false]),
    ) as OfflinePackReadinessByCountry,
  };

  const homeView = {
    clearDeepLink: vi.fn(),
    clearResumeSession: vi.fn(),
    setOffline: vi.fn(),
    updateJoinStatus: vi.fn(),
  } as unknown as HomeScreenView;

  const showToast = vi.fn();
  const toast = {
    element: toastRegion,
    showToast,
    dismissToastByTag: vi.fn(),
    getActiveTag: vi.fn(() => null),
    syncBottomOffset: vi.fn(),
    handleScreenUnmount: vi.fn(),
    dispose: vi.fn(),
  } as unknown as ToastController;

  const conn: ConnectivityController = {
    isOnline: () => true,
    isOffline: () => false,
    subscribe: () => () => {},
    dispose: vi.fn(),
  };

  const bridge = createSessionBridge(
    {
      st,
      root,
      auroraLayer,
      screenMount,
      toastRegion,
      modalRoot,
      hdr: {
        headerRoomPill: document.createElement("button"),
        headerRoomCodeLabel: document.createElement("span"),
        headerLockBtn: document.createElement("button"),
        headerSpectatorPill: document.createElement("div"),
        headerSpectatorCountLabel: document.createElement("span"),
        headerBlockedPlayersBtn: document.createElement("button"),
        headerBlockedPlayersLabel: document.createElement("span"),
        hostShortcutsBtn: document.createElement("button"),
        isFullscreenSupported: () => false,
        isSingleKeyShortcutsEnabled: () => true,
        syncHostShortcutsButton: vi.fn(),
        syncHeaderChrome: vi.fn(),
        syncHeaderStatusStrip: vi.fn(),
      },
      toast,
      conn,
      sound: {} as SoundController,
      pwaInstall: {} as PwaInstallController,
      swUpdate: {} as SwUpdateCoordinator,
      modals: {
        closeActiveModal: vi.fn(),
        openDeferredModal: vi.fn(),
        getActiveModal: vi.fn(() => null),
        setActiveModal: vi.fn(),
        clearActiveModalState: vi.fn(),
        bumpModalGeneration: vi.fn(),
        openTodayDailySummaryModal: vi.fn(),
        openDailyHubModalForCountry: vi.fn(),
        openStatsBackupModal: vi.fn(),
        handleInstallAction: vi.fn(),
      } as unknown as ModalLaunchersController,
      links: {
        daily: null,
        preset: null,
        clearSolo: vi.fn(),
        clearPreset: vi.fn(),
      },
      idle: { prefetchDeferredEnglishIfNeeded: vi.fn() },
      home: {
        view: () => homeView,
        unmount: vi.fn(),
        sync: vi.fn(),
      },
      localeCoord: { isRerendering: () => false },
      reloadPage: vi.fn(),
      publicBaseUrl: "https://namesis.test",
      getActiveUiLocale: () => "en",
      isDisposed: () => st.dead,
      getOfflinePackReadiness: () => st.pack,
      getPreferredNickname: () => st.nick,
      setPreferredAvatar: (avatar) => {
        st.av = avatar;
      },
      focusMountedScreen: vi.fn(),
      resetWindowScroll: vi.fn(),
      syncDocumentTitle: vi.fn(),
      syncUpdateToastVisibility: vi.fn(),
    },
    sessionControllerLoader,
  );

  return { bridge, st, homeView, showToast };
}

describe("src/ui/shell/sessionBridgeFactory", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("cancels stale sessionController async loads when load generation bumps before resolution", async () => {
    const { bridge, homeView } = makeBridgeDeps();
    let resolveLoad!: (mod: { createSessionController: () => SessionController }) => void;
    const loadPromise = new Promise<{ createSessionController: () => SessionController }>(
      (resolve) => {
        resolveLoad = resolve;
      },
    );
    const fakeCtrl = {
      isInRoom: () => true,
      dispose: vi.fn(),
    } as unknown as SessionController;
    const createSessionController = vi.fn(() => fakeCtrl);

    vi.spyOn(sessionControllerLoader, "get").mockReturnValue(null);
    vi.spyOn(sessionControllerLoader, "load").mockReturnValue(loadPromise as never);

    const action = vi.fn();
    const prefetch = vi.fn();
    bridge.withSession(action, { isJoiningAction: true, prefetch });

    expect(prefetch).toHaveBeenCalledTimes(1);
    expect(homeView.updateJoinStatus).toHaveBeenCalledWith(true, "", null, {
      canSpectate: false,
      spectatorCount: 0,
    });

    // Simulate user cancelling join before chunk finishes loading
    bridge.bumpGen();
    resolveLoad({ createSessionController });
    await Promise.resolve();
    await Promise.resolve();

    expect(createSessionController).not.toHaveBeenCalled();
    expect(action).not.toHaveBeenCalled();
    expect(bridge.get()).toBeNull();
  });

  it("surfaces chunk load failure on joining actions and resets joining state", async () => {
    const { bridge, st, homeView, showToast } = makeBridgeDeps();
    vi.spyOn(sessionControllerLoader, "get").mockReturnValue(null);
    vi.spyOn(sessionControllerLoader, "load").mockRejectedValue(new Error("network down"));

    bridge.withSession(vi.fn(), { isJoiningAction: true });

    await vi.waitFor(() => {
      expect(showToast).toHaveBeenCalledTimes(1);
    });
    expect(st.join).toBe(false);
    expect(st.err).toEqual({ kind: "i18n", key: "app.screenLoadErr" });
    expect(st.errF).toBe("form");
    expect(homeView.updateJoinStatus).toHaveBeenLastCalledWith(false, expect.any(String), "form", {
      canSpectate: false,
      spectatorCount: 0,
    });
  });

  it("delegates AppShellContext state mutations and clears deep link state cleanly", () => {
    const { bridge, st } = makeBridgeDeps();

    bridge.ctx.setSelectedHomeCountry("US");
    bridge.ctx.setPreferredNickname("Noa");
    bridge.ctx.clearDeepLinkState();

    expect(st.cc).toBe("US");
    expect(st.nick).toBe("Noa");
    expect(st.deep).toBe(false);
    expect(st.code).toBe("");
  });
});
