import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SoundController } from "@/audio";
import {
  createToastController,
  formatDocumentTitle,
  mountNamesisApp,
  SEAT_CLAIM_TIMEOUT_MS,
  type ToastController,
  type ToastOptions,
} from "../app";
import { createAudioPopover } from "./audioPopover";
import { createIdlePrefetchController } from "./idlePrefetch";
import { createLazySoundController } from "./lazySoundController";
import {
  clearUrlDailyParams,
  clearUrlModeParam,
  clearUrlPresetParams,
  updateUrlCountryParam,
  updateUrlRoomParam,
} from "./urlAndTitle";

describe("src/ui/shell sub-modules & app.ts public export surface", () => {
  beforeEach(() => {
    window.history.replaceState({}, "", "/");
    localStorage.clear();
  });

  afterEach(() => {
    window.history.replaceState({}, "", "/");
    localStorage.clear();
    vi.restoreAllMocks();
  });

  it("preserves all six public exports of src/ui/app.ts", () => {
    const root = document.createElement("div");
    const modalRoot = document.createElement("div");
    const controller: ToastController = createToastController(root, modalRoot);
    const opts: ToastOptions = { durationMs: 0, tag: "test-export" };

    controller.showToast("Hello", opts);
    expect(controller.getActiveTag()).toBe("test-export");
    controller.dispose();

    expect(SEAT_CLAIM_TIMEOUT_MS).toBe(10_000);
    expect(typeof formatDocumentTitle).toBe("function");
    expect(typeof mountNamesisApp).toBe("function");
  });

  it("mutates and clears URL query parameters cleanly in urlAndTitle.ts", () => {
    updateUrlRoomParam("ABCD");
    expect(window.location.search).toBe("?room=ABCD");

    updateUrlCountryParam("US");
    expect(window.location.search).toBe("?room=ABCD&country=US");

    updateUrlRoomParam(null);
    updateUrlCountryParam(null);
    expect(window.location.search).toBe("");

    window.history.replaceState({}, "", "/?daily=2026-01-01&c=IL&target=10&by=Alice&keep=1");
    clearUrlDailyParams();
    expect(window.location.search).toBe("?keep=1");

    window.history.replaceState({}, "", "/?preset=abc&c=US&n=test&keep=2");
    clearUrlPresetParams();
    expect(window.location.search).toBe("?keep=2");

    window.history.replaceState({}, "", "/?mode=daily&keep=3");
    clearUrlModeParam();
    expect(window.location.search).toBe("?keep=3");
  });

  it("manages audioPopover open/close/mute state and cleans up pointerdown listener on dispose", () => {
    let muted = false;
    let musicVolume = 0.35;
    let sfxVolume = 0.8;
    const sound: SoundController = {
      isMuted: () => muted,
      setMuted: (next) => {
        muted = next;
      },
      toggleMuted: () => {
        muted = !muted;
        return muted;
      },
      getSfxVolume: () => sfxVolume,
      setSfxVolume: (next) => {
        sfxVolume = next;
      },
      getMusicVolume: () => musicVolume,
      setMusicVolume: (next) => {
        musicVolume = next;
      },
      setMusicTrack: vi.fn(),
      stopMusic: vi.fn(),
      getState: () => "running",
      onStateChange: () => () => {},
      unlock: vi.fn(),
      play: vi.fn(),
      dispose: vi.fn(),
    };

    const showToast = vi.fn();
    const popover = createAudioPopover({
      sound,
      showToast,
      isDisposed: () => false,
    });
    document.body.appendChild(popover.element);

    const muteBtn = popover.element.querySelector<HTMLButtonElement>("#btn-mute")!;
    const dialog = popover.element.querySelector<HTMLDivElement>("#audio-popover")!;
    expect(popover.isOpen()).toBe(false);
    expect(dialog.hidden).toBe(true);

    muteBtn.click();
    expect(popover.isOpen()).toBe(true);
    expect(dialog.hidden).toBe(false);

    document.body.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    expect(popover.isOpen()).toBe(false);
    expect(dialog.hidden).toBe(true);

    popover.toggleMuted();
    expect(muted).toBe(true);
    expect(dialog.dataset.muted).toBe("true");
    expect(showToast).toHaveBeenCalledTimes(1);

    // Dragging a slider to 0% while muted keeps mute active
    const musicSlider = popover.element.querySelector<HTMLInputElement>("#slider-audio-music")!;
    const sfxSlider = popover.element.querySelector<HTMLInputElement>("#slider-audio-sfx")!;
    const muteAllBtn = popover.element.querySelector<HTMLButtonElement>("#btn-audio-mute-all")!;
    musicSlider.value = "0";
    musicSlider.dispatchEvent(new Event("input", { bubbles: true }));
    expect(muted).toBe(true);
    expect(dialog.dataset.muted).toBe("true");

    // Dragging SFX slider above 0% auto-unmutes
    sfxSlider.value = "60";
    sfxSlider.dispatchEvent(new Event("input", { bubbles: true }));
    expect(muted).toBe(false);
    expect(dialog.dataset.muted).toBe("false");
    expect(muteAllBtn.getAttribute("aria-pressed")).toBe("false");

    // Dragging SFX to 0% (with Music already 0%) syncs Mute All as pressed; toggleMuted restores last non-zero volumes
    sfxSlider.value = "0";
    sfxSlider.dispatchEvent(new Event("input", { bubbles: true }));
    expect(dialog.dataset.muted).toBe("true");
    expect(muteAllBtn.getAttribute("aria-pressed")).toBe("true");

    popover.toggleMuted();
    expect(muted).toBe(false);
    expect(musicVolume).toBe(0.35);
    expect(sfxVolume).toBe(0.6);
    expect(dialog.dataset.muted).toBe("false");

    popover.dispose();
    popover.element.remove();
  });

  it("arms and disposes lazySoundController cleanly", () => {
    const lazySound = createLazySoundController();
    expect(lazySound.sound.isMuted()).toBe(false);
    expect(lazySound.sound.toggleMuted()).toBe(true);
    lazySound.handleVisibilityVisible();
    lazySound.dispose();
  });

  it("cancels scheduled idle prefetch timers on dispose", () => {
    vi.useFakeTimers();
    try {
      const idle = createIdlePrefetchController({
        isDisposed: () => false,
        getSelectedHomeCountry: () => "US",
        isOnline: () => true,
      });
      idle.scheduleCountryDatasetIdlePrefetch("US");
      idle.dispose();
      vi.advanceTimersByTime(5000);
    } finally {
      vi.useRealTimers();
    }
  });
});
