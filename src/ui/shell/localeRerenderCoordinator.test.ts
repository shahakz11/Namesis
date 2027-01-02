import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getLocale, setLocale } from "@/i18n";
import { createLocaleRerenderCoordinator } from "./localeRerenderCoordinator";

describe("src/ui/shell/localeRerenderCoordinator", () => {
  const initialLocale = getLocale();

  beforeEach(() => {
    document.body.replaceChildren();
  });

  afterEach(async () => {
    await setLocale(initialLocale);
    document.body.replaceChildren();
    vi.restoreAllMocks();
  });

  it("preserves #inp-room and #inp-nick drafts, scopes isRerendering, refreshes SW toast, and restores switcher focus", async () => {
    const root = document.createElement("div");
    const toastRegion = document.createElement("div");
    const langSwitcherBtn = document.createElement("button");
    const roomInput = document.createElement("input");
    roomInput.id = "inp-room";
    roomInput.value = "ZXCV";
    const nickInput = document.createElement("input");
    nickInput.id = "inp-nick";
    nickInput.value = "Ari";
    const errorBanner = document.createElement("div");
    errorBanner.id = "home-error-banner";
    root.append(langSwitcherBtn, roomInput, nickInput, errorBanner);
    document.body.append(root, toastRegion);
    langSwitcherBtn.focus();

    let observedRerenderFlag = false;
    const roomInputEvents: string[] = [];
    const handleSessionLocaleChange = vi.fn();
    const refreshJoin = vi.fn();
    const syncUpdateToastVisibility = vi.fn();

    const coordinator = createLocaleRerenderCoordinator(
      {
        root,
        toastRegion,
        st: {
          dead: false,
          err: { kind: "i18n", key: "offJ" },
        },
        hdr: {
          langSwitcherBtn,
          applyLocaleChange: vi.fn(),
          syncHeaderChrome: vi.fn(),
        },
        audio: { sync: vi.fn() },
        idle: {
          scheduleDeferredEnglishIdlePrefetch: vi.fn(),
          scheduleOfflinePackIdleWarm: vi.fn(),
        },
        modals: {
          reopenActiveModalForLocaleIfNeeded: vi.fn(() => false),
        },
        toast: {
          getActiveTag: () => "sw-update",
        },
        bridge: {
          get: () =>
            ({
              isInRoom: () => false,
              hasRecoveryView: () => false,
              handleLocaleChange: handleSessionLocaleChange,
            }) as never,
        },
        home: {
          unmount: vi.fn(() => {
            roomInput.value = "";
            nickInput.value = "";
          }),
          sync: vi.fn(() => {
            observedRerenderFlag = coordinator.isRerendering();
          }),
        },
        refreshPack: vi.fn(),
        syncDocumentTitle: vi.fn(),
        refreshJoin,
        syncUpdateToastVisibility,
      },
      "sw-update",
    );

    roomInput.addEventListener("input", () => roomInputEvents.push(roomInput.value));

    const nextLocale = getLocale() === "he" ? "en" : "he";
    await setLocale(nextLocale);

    expect(observedRerenderFlag).toBe(true);
    expect(coordinator.isRerendering()).toBe(false);
    expect(roomInput.value).toBe("ZXCV");
    expect(nickInput.value).toBe("Ari");
    expect(roomInputEvents).toEqual(["ZXCV"]);
    expect(handleSessionLocaleChange).toHaveBeenCalledTimes(1);
    expect(refreshJoin).toHaveBeenCalledTimes(1);
    expect(syncUpdateToastVisibility).toHaveBeenCalledWith(true);
    expect(document.activeElement).toBe(langSwitcherBtn);

    coordinator.dispose();
  });

  it("does not steal focus back to langSwitcherBtn when a modal reopened for locale", async () => {
    const root = document.createElement("div");
    const toastRegion = document.createElement("div");
    const langSwitcherBtn = document.createElement("button");
    const modalBtn = document.createElement("button");
    root.append(langSwitcherBtn, modalBtn);
    document.body.append(root, toastRegion);
    langSwitcherBtn.focus();

    const coordinator = createLocaleRerenderCoordinator(
      {
        root,
        toastRegion,
        st: { dead: false, err: null },
        hdr: {
          langSwitcherBtn,
          applyLocaleChange: vi.fn(),
          syncHeaderChrome: vi.fn(),
        },
        audio: { sync: vi.fn() },
        idle: {
          scheduleDeferredEnglishIdlePrefetch: vi.fn(),
          scheduleOfflinePackIdleWarm: vi.fn(),
        },
        modals: {
          reopenActiveModalForLocaleIfNeeded: () => {
            modalBtn.focus();
            return true;
          },
        },
        toast: { getActiveTag: () => null },
        bridge: { get: () => null },
        home: {
          unmount: vi.fn(),
          sync: vi.fn(),
        },
        refreshPack: vi.fn(),
        syncDocumentTitle: vi.fn(),
        refreshJoin: vi.fn(),
        syncUpdateToastVisibility: vi.fn(),
      },
      "sw-update",
    );

    await setLocale(getLocale() === "he" ? "en" : "he");
    expect(document.activeElement).toBe(modalBtn);

    coordinator.dispose();
  });
});
