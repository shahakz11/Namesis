import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  hasSeenHowToPlay,
  loadHomeCountry,
  markHowToPlaySeen,
} from "@/network/storage/preferences";
import { savePlayerProfile } from "@/network/storage/profile";
import { DEFAULT_PLAYER_AVATAR, GAME_COUNTRIES } from "@/types";
import type { PwaInstallController } from "../pwaInstall";
import type { SessionController } from "../sessionController";
import type { SwUpdateCoordinator } from "../swUpdate";
import { createHomeViewCoordinator } from "./homeViewCoordinator";
import type { OfflinePackReadinessByCountry } from "./offlinePack";

function makeReadiness(): OfflinePackReadinessByCountry {
  return Object.fromEntries(
    GAME_COUNTRIES.map((code) => [code, false]),
  ) as OfflinePackReadinessByCountry;
}

function makeDeps(overrides: { hasAnyDeepLink?: boolean; isInRoom?: () => boolean } = {}) {
  const root = document.createElement("div");
  const auroraLayer = document.createElement("div");
  const screenMount = document.createElement("main");
  root.append(auroraLayer, screenMount);
  document.body.append(root);

  const st = {
    cc: "IL" as const,
    join: false,
    errF: null,
    spec: false,
    specN: 0,
    av: { ...DEFAULT_PLAYER_AVATAR },
    nick: "",
    code: "",
    deep: false,
    pack: makeReadiness(),
  };

  const pwaInstall = {
    getState: () => ({
      mode: "none" as const,
      isInstalled: false,
      isStandalone: false,
      iosBrowser: null,
      isPrompting: false,
      canInstallOnHome: false,
      canInstallInMenu: false,
      canShowPodiumPrompt: false,
      hasNativePrompt: false,
    }),
  } as unknown as PwaInstallController;

  const swUpdate = {
    setScreenPhase: vi.fn(),
  } as unknown as SwUpdateCoordinator;

  const fakeCtrl = {
    isInRoom: overrides.isInRoom ?? (() => false),
    getDefaultDbCount: () => 5000,
  } as unknown as SessionController;

  const deps = {
    st,
    root,
    auroraLayer,
    screenMount,
    pwaInstall,
    swUpdate,
    conn: { isOffline: () => false },
    hdr: { syncHeaderChrome: vi.fn() },
    toast: { showToast: vi.fn(), handleScreenUnmount: vi.fn() },
    links: {
      hasAnyDeepLink: overrides.hasAnyDeepLink ?? false,
      daily: null,
      solo: null,
      preset: null,
      presetSaved: false,
      clearSolo: vi.fn(),
      clearPreset: vi.fn(),
    },
    bridge: {
      get: () => (overrides.isInRoom ? fakeCtrl : null),
      withSession: vi.fn(),
      startDaily: vi.fn(),
      prefetch: vi.fn(),
    },
    modals: {
      openTodayDailySummaryModal: vi.fn(),
      openDailyHubModalForCountry: vi.fn(),
      handleInstallAction: vi.fn(),
      openPrivacyNoticeModal: vi.fn(),
      openHowToPlayModalForCurrentContext: vi.fn(),
    },
    errMsg: () => "",
    syncDocumentTitle: vi.fn(),
    syncUpdateToastVisibility: vi.fn(),
    resetWindowScroll: vi.fn(),
    focusMountedScreen: vi.fn(),
    syncPrefetch: vi.fn(),
  };

  return { deps, root, screenMount, auroraLayer, st };
}

describe("src/ui/shell/homeViewCoordinator", () => {
  beforeEach(() => {
    window.history.replaceState({}, "", "/");
    localStorage.clear();
    document.body.replaceChildren();
  });

  afterEach(() => {
    window.history.replaceState({}, "", "/");
    localStorage.clear();
    document.body.replaceChildren();
    vi.restoreAllMocks();
  });

  it("shows first-visit inline rarity strip for fresh visitors and marks How-to-Play seen on dismiss", async () => {
    const { deps, screenMount, auroraLayer } = makeDeps();
    const coordinator = createHomeViewCoordinator(deps);

    coordinator.sync();

    expect(coordinator.view()).not.toBeNull();
    expect(auroraLayer.dataset.auroraPaused).toBe("false");
    expect(deps.hdr.syncHeaderChrome).toHaveBeenCalledTimes(1);
    expect(deps.syncDocumentTitle).toHaveBeenCalledTimes(1);
    expect(deps.swUpdate.setScreenPhase).toHaveBeenCalledWith("home", null);

    // First-visit inline rarity strip is lazy-loaded and dismissing it marks How-to-Play seen
    await vi.waitFor(() => {
      expect(screenMount.querySelector("#btn-rarity-strip-dismiss")).not.toBeNull();
    });
    expect(hasSeenHowToPlay()).toBe(false);
    screenMount.querySelector<HTMLButtonElement>("#btn-rarity-strip-dismiss")?.click();
    expect(hasSeenHowToPlay()).toBe(true);

    coordinator.unmount();
    expect(coordinator.view()).toBeNull();
    expect(deps.toast.handleScreenUnmount).toHaveBeenCalledTimes(1);
  });

  it("assembles Home view from stored profile and hides rarity strip for returning players", () => {
    savePlayerProfile({ nickname: "Maya" });
    const { deps, screenMount } = makeDeps();
    const coordinator = createHomeViewCoordinator(deps);

    coordinator.sync();

    expect(screenMount.querySelector<HTMLInputElement>("#inp-nick")?.value).toBe("Maya");
    expect(screenMount.querySelector("#btn-rarity-strip-dismiss")).toBeNull();
    coordinator.unmount();
  });

  it("hides first-visit inline rarity strip when arriving via deep link or after How-to-Play was seen", () => {
    const deep = makeDeps({ hasAnyDeepLink: true });
    const deepCoord = createHomeViewCoordinator(deep.deps);
    deepCoord.sync();
    expect(deep.screenMount.querySelector("#btn-rarity-strip-dismiss")).toBeNull();
    deepCoord.unmount();

    markHowToPlaySeen();
    const returning = makeDeps({ hasAnyDeepLink: false });
    const returningCoord = createHomeViewCoordinator(returning.deps);
    returningCoord.sync();
    expect(returning.screenMount.querySelector("#btn-rarity-strip-dismiss")).toBeNull();
    returningCoord.unmount();
  });

  it("rerenders Home only when not in room and persists country selection changes", () => {
    let inRoom = true;
    const { deps, screenMount, st } = makeDeps({ isInRoom: () => inRoom });
    const coordinator = createHomeViewCoordinator(deps);
    coordinator.sync();

    coordinator.rerender();
    expect(deps.toast.handleScreenUnmount).not.toHaveBeenCalled();

    inRoom = false;
    coordinator.rerender();
    expect(deps.toast.handleScreenUnmount).toHaveBeenCalledTimes(1);

    const usBtn = screenMount.querySelector<HTMLButtonElement>("#btn-home-country-US");
    if (usBtn) {
      usBtn.click();
      expect(st.cc).toBe("US");
      expect(loadHomeCountry()).toBe("US");
      expect(deps.syncPrefetch).toHaveBeenCalledWith("US");
    }

    coordinator.unmount();
  });
});
