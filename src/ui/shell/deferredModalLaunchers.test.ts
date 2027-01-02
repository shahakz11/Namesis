import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale, t } from "@/i18n";
import { createDeferredModalLaunchers, modalLaunchersLoader } from "./deferredModalLaunchers";
import type { ModalLaunchersController, ModalLaunchersDeps } from "./modalLaunchers";

function stubController(
  overrides: Partial<ModalLaunchersController> = {},
): ModalLaunchersController {
  const noop = vi.fn();
  return new Proxy(overrides as Record<string, unknown>, {
    get(target, prop) {
      if (typeof prop === "string" && prop in target) return target[prop];
      return noop;
    },
  }) as unknown as ModalLaunchersController;
}

function createDeps(overrides: Partial<ModalLaunchersDeps> = {}) {
  const showToast = vi.fn<(message: string) => void>();
  const syncToastBottomOffset = vi.fn<(mountedInModal: boolean) => void>();
  let disposed = false;

  const base = {
    modalRoot: document.createElement("div"),
    isDisposed: () => disposed,
    showToast,
    syncToastBottomOffset,
    ...overrides,
  };

  const deps = new Proxy(base as Record<string, unknown>, {
    get(target, prop) {
      if (typeof prop === "string" && prop in target) return target[prop];
      return vi.fn();
    },
  }) as unknown as ModalLaunchersDeps;

  return {
    deps,
    showToast,
    setDisposed: (next: boolean) => {
      disposed = next;
    },
  };
}

describe("createDeferredModalLaunchers sync and async error boundaries", () => {
  let savedCachedModule: ReturnType<typeof modalLaunchersLoader.get> = null;

  beforeEach(() => {
    setLocale("en");
    savedCachedModule = modalLaunchersLoader.get();
    modalLaunchersLoader.reset();
  });

  afterEach(() => {
    modalLaunchersLoader.reset();
    if (savedCachedModule) {
      modalLaunchersLoader.register(savedCachedModule);
    }
    vi.restoreAllMocks();
  });

  it("catches synchronous exceptions on cached syncMod hydration and shows localized error toast", () => {
    const { deps, showToast } = createDeps();
    const proxy = createDeferredModalLaunchers(deps);

    const realCtrl = stubController({
      openHowToPlayModalForCurrentContext: () => {
        throw new Error("sync modal open failed");
      },
    });
    modalLaunchersLoader.register({
      createModalLaunchers: () => realCtrl,
    });

    expect(() => proxy.openHowToPlayModalForCurrentContext()).not.toThrow();
    expect(showToast).toHaveBeenCalledTimes(1);
    expect(showToast).toHaveBeenCalledWith(t("app.screenLoadErr"));
  });

  it("catches synchronous exceptions thrown by hydrateFrom(syncMod) itself", () => {
    const { deps, showToast } = createDeps();
    const proxy = createDeferredModalLaunchers(deps);

    modalLaunchersLoader.register({
      createModalLaunchers: () => {
        throw new Error("hydration failed");
      },
    });

    expect(() => proxy.openNameExplorerModal()).not.toThrow();
    expect(showToast).toHaveBeenCalledTimes(1);
    expect(showToast).toHaveBeenCalledWith(t("app.screenLoadErr"));
  });

  it("catches synchronous exceptions on already-hydrated real controller calls", () => {
    const { deps, showToast } = createDeps();
    const proxy = createDeferredModalLaunchers(deps);

    let callCount = 0;
    const realCtrl = stubController({
      openShortcutsModalForCurrentContext: () => {
        callCount += 1;
        if (callCount === 2) {
          throw new Error("second open failed");
        }
      },
    });
    modalLaunchersLoader.register({
      createModalLaunchers: () => realCtrl,
    });

    // First call hydrates `real` synchronously without error
    proxy.openShortcutsModalForCurrentContext();
    expect(showToast).not.toHaveBeenCalled();

    // Second call hits the `if (real)` fast path and throws synchronously
    expect(() => proxy.openShortcutsModalForCurrentContext()).not.toThrow();
    expect(showToast).toHaveBeenCalledTimes(1);
    expect(showToast).toHaveBeenCalledWith(t("app.screenLoadErr"));
  });

  it("catches rejected promises returned from cached modal callbacks", async () => {
    const { deps, showToast } = createDeps();
    const proxy = createDeferredModalLaunchers(deps);

    const realCtrl = stubController({
      openStatsBackupModal: async () => {
        throw new Error("async backup modal failure");
      },
    });
    modalLaunchersLoader.register({
      createModalLaunchers: () => realCtrl,
    });

    proxy.openStatsBackupModal();

    await vi.waitFor(() => {
      expect(showToast).toHaveBeenCalledTimes(1);
    });
    expect(showToast).toHaveBeenCalledWith(t("app.screenLoadErr"));
  });

  it("skips error toast when errorKey is null, deps.isDisposed() is true, or proxy is disposed", () => {
    const { deps, showToast, setDisposed } = createDeps();
    const proxy = createDeferredModalLaunchers(deps);

    const realCtrl = stubController({
      openHowToPlayModalForCurrentContext: () => {
        throw new Error("automatic open failed");
      },
      openPrivacyNoticeModal: () => {
        setDisposed(true);
        throw new Error("failed during disposal");
      },
      openDailyHubModalForCountry: () => {
        throw new Error("should not run after dispose");
      },
    });
    modalLaunchersLoader.register({
      createModalLaunchers: () => realCtrl,
    });

    // automatic: true sets errorKey to null
    expect(() => proxy.openHowToPlayModalForCurrentContext({ automatic: true })).not.toThrow();
    expect(showToast).not.toHaveBeenCalled();

    // deps.isDisposed() becomes true before catch runs
    expect(() => proxy.openPrivacyNoticeModal()).not.toThrow();
    expect(showToast).not.toHaveBeenCalled();

    // proxy.dispose() prevents subsequent invocations and error toasts
    setDisposed(false);
    proxy.dispose();
    expect(() => proxy.openDailyHubModalForCountry("IL")).not.toThrow();
    expect(showToast).not.toHaveBeenCalled();
  });
});
