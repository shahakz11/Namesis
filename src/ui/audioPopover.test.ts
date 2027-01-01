// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AUDIO_MUSIC_VOLUME_STORAGE_KEY,
  AUDIO_MUTE_STORAGE_KEY,
  AUDIO_SFX_VOLUME_STORAGE_KEY,
  type MusicTrack,
  type SoundController,
} from "@/audio";
import { resetI18nForTests, setLocale } from "@/i18n";
import { markHowToPlaySeen } from "@/network/storage/preferences";
import { mountNamesisApp } from "./app";
import { audioLoader } from "./loaders/engineLoaders";

vi.mock("qrcode", () => ({
  default: { toCanvas: vi.fn(async () => {}) },
  toCanvas: vi.fn(async () => {}),
}));

vi.mock("canvas-confetti", () => {
  const confettiFn = Object.assign(
    vi.fn(() => null),
    { reset: vi.fn() },
  );
  const confettiMock = Object.assign(confettiFn, {
    create: vi.fn(() => confettiFn),
  });
  return { default: confettiMock };
});

const musicTrackCalls: MusicTrack[] = [];
let stopMusicCallCount = 0;

function createMockSoundController(): SoundController {
  let muted = localStorage.getItem(AUDIO_MUTE_STORAGE_KEY) === "true";
  const rawSfx = localStorage.getItem(AUDIO_SFX_VOLUME_STORAGE_KEY);
  let sfxVolume = rawSfx !== null ? Number.parseFloat(rawSfx) : 0.8;
  const rawMusic = localStorage.getItem(AUDIO_MUSIC_VOLUME_STORAGE_KEY);
  let musicVolume = rawMusic !== null ? Number.parseFloat(rawMusic) : 0.35;

  return {
    isMuted: () => muted,
    setMuted: (next: boolean) => {
      muted = Boolean(next);
      localStorage.setItem(AUDIO_MUTE_STORAGE_KEY, String(muted));
    },
    toggleMuted: () => {
      muted = !muted;
      localStorage.setItem(AUDIO_MUTE_STORAGE_KEY, String(muted));
      return muted;
    },
    getSfxVolume: () => sfxVolume,
    setSfxVolume: (v: number) => {
      sfxVolume = Math.max(0, Math.min(1, v));
      localStorage.setItem(AUDIO_SFX_VOLUME_STORAGE_KEY, String(sfxVolume));
    },
    getMusicVolume: () => musicVolume,
    setMusicVolume: (v: number) => {
      musicVolume = Math.max(0, Math.min(1, v));
      localStorage.setItem(AUDIO_MUSIC_VOLUME_STORAGE_KEY, String(musicVolume));
    },
    setMusicTrack: (track: MusicTrack) => {
      musicTrackCalls.push(track);
    },
    stopMusic: () => {
      stopMusicCallCount += 1;
    },
    getState: () => "running",
    onStateChange: () => () => {},
    unlock: vi.fn(),
    play: vi.fn(),
    dispose: vi.fn(),
  };
}

describe("Floating Dual-Channel Audio Popover & Host/Solo Music Phase Wiring", () => {
  let root: HTMLDivElement;

  beforeEach(() => {
    musicTrackCalls.length = 0;
    stopMusicCallCount = 0;
    localStorage.clear();
    sessionStorage.clear();
    markHowToPlaySeen();
    window.history.replaceState({}, "", "/");
    resetI18nForTests();
    root = document.createElement("div");
    document.body.appendChild(root);
    vi.spyOn(audioLoader, "get").mockReturnValue({
      createSoundController: createMockSoundController,
    } as unknown as ReturnType<typeof audioLoader.get>);
  });

  afterEach(() => {
    vi.useRealTimers();
    root.remove();
    localStorage.clear();
    sessionStorage.clear();
    window.history.replaceState({}, "", "/");
    resetI18nForTests();
    vi.restoreAllMocks();
  });

  it("opens and closes #audio-popover from #btn-mute, handles Escape and outside-click dismissal, and restores focus", () => {
    const dispose = mountNamesisApp(root);
    try {
      const muteBtn = root.querySelector<HTMLButtonElement>("#btn-mute")!;
      const popover = root.querySelector<HTMLElement>("#audio-popover")!;
      const muteAllBtn = root.querySelector<HTMLButtonElement>("#btn-audio-mute-all")!;
      const closeBtn = root.querySelector<HTMLButtonElement>("#btn-audio-popover-close")!;

      expect(muteBtn.getAttribute("aria-expanded")).toBe("false");
      expect(muteBtn.getAttribute("aria-controls")).toBe("audio-popover");
      expect(popover.hidden).toBe(true);

      // Click trigger -> opens popover and focuses Mute All
      muteBtn.click();
      expect(muteBtn.getAttribute("aria-expanded")).toBe("true");
      expect(popover.hidden).toBe(false);
      expect(document.activeElement).toBe(muteAllBtn);

      // Escape dismisses popover and returns focus to #btn-mute
      const escEv = new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
      });
      document.dispatchEvent(escEv);
      expect(escEv.defaultPrevented).toBe(true);
      expect(popover.hidden).toBe(true);
      expect(muteBtn.getAttribute("aria-expanded")).toBe("false");
      expect(document.activeElement).toBe(muteBtn);

      // Re-open and close via close button -> returns focus to #btn-mute
      muteBtn.click();
      expect(popover.hidden).toBe(false);
      closeBtn.click();
      expect(popover.hidden).toBe(true);
      expect(document.activeElement).toBe(muteBtn);

      // Re-open and dismiss via outside pointerdown
      muteBtn.click();
      expect(popover.hidden).toBe(false);
      document.body.dispatchEvent(new Event("pointerdown", { bubbles: true }));
      expect(popover.hidden).toBe(true);
      expect(muteBtn.getAttribute("aria-expanded")).toBe("false");
    } finally {
      dispose();
    }
  });

  it("syncs Mute All toggle, Alt+M shortcut, Music slider, and SFX slider with live percentage readouts and localStorage persistence", () => {
    const dispose1 = mountNamesisApp(root);
    try {
      const muteBtn = root.querySelector<HTMLButtonElement>("#btn-mute")!;
      const muteAllBtn = root.querySelector<HTMLButtonElement>("#btn-audio-mute-all")!;
      const musicSlider = root.querySelector<HTMLInputElement>("#slider-audio-music")!;
      const sfxSlider = root.querySelector<HTMLInputElement>("#slider-audio-sfx")!;
      const musicPct = root.querySelector<HTMLElement>("#audio-music-pct")!;
      const sfxPct = root.querySelector<HTMLElement>("#audio-sfx-pct")!;

      muteBtn.click();
      expect(musicPct.textContent).toBe("35%");
      expect(sfxPct.textContent).toBe("80%");
      expect(musicSlider.value).toBe("35");
      expect(sfxSlider.value).toBe("80");

      // Adjust Music slider to 60%
      musicSlider.value = "60";
      musicSlider.dispatchEvent(new Event("input", { bubbles: true }));
      expect(musicPct.textContent).toBe("60%");
      expect(localStorage.getItem(AUDIO_MUSIC_VOLUME_STORAGE_KEY)).toBe("0.6");

      // Adjust SFX slider to 45%
      sfxSlider.value = "45";
      sfxSlider.dispatchEvent(new Event("input", { bubbles: true }));
      expect(sfxPct.textContent).toBe("45%");
      expect(localStorage.getItem(AUDIO_SFX_VOLUME_STORAGE_KEY)).toBe("0.45");

      // Alt+M works even when focus is on a range slider inside the popover
      musicSlider.focus();
      const altMEv = new KeyboardEvent("keydown", {
        key: "m",
        code: "KeyM",
        altKey: true,
        bubbles: true,
        cancelable: true,
      });
      musicSlider.dispatchEvent(altMEv);
      expect(altMEv.defaultPrevented).toBe(true);
      expect(muteAllBtn.getAttribute("aria-pressed")).toBe("true");
      expect(muteBtn.dataset.muted).toBe("true");
      expect(localStorage.getItem(AUDIO_MUTE_STORAGE_KEY)).toBe("true");
    } finally {
      dispose1();
    }

    // Remounting restores persisted volumes and mute state
    const dispose2 = mountNamesisApp(root);
    try {
      expect(root.querySelector<HTMLElement>("#audio-music-pct")?.textContent).toBe("60%");
      expect(root.querySelector<HTMLElement>("#audio-sfx-pct")?.textContent).toBe("45%");
      expect(
        root.querySelector<HTMLButtonElement>("#btn-audio-mute-all")?.getAttribute("aria-pressed"),
      ).toBe("true");
    } finally {
      dispose2();
    }
  });

  it("traps Tab and Shift+Tab focus inside #audio-popover, closes on focusout outside audioAnchor, and marks the Alt+M keycap aria-hidden", () => {
    const dispose = mountNamesisApp(root);
    try {
      const muteBtn = root.querySelector<HTMLButtonElement>("#btn-mute")!;
      const popover = root.querySelector<HTMLElement>("#audio-popover")!;
      const closeBtn = root.querySelector<HTMLButtonElement>("#btn-audio-popover-close")!;
      const muteAllBtn = root.querySelector<HTMLButtonElement>("#btn-audio-mute-all")!;
      const sfxSlider = root.querySelector<HTMLInputElement>("#slider-audio-sfx")!;
      const helpBtn = root.querySelector<HTMLButtonElement>("#btn-how-to-play")!;

      // Alt+M shortcut badge uses shortcutKeycap with aria-hidden and .host-shortcut-hint
      const kbd = muteAllBtn.querySelector("kbd");
      expect(kbd).not.toBeNull();
      expect(kbd?.textContent).toBe("Alt+M");
      expect(kbd?.getAttribute("aria-hidden")).toBe("true");
      expect(kbd?.getAttribute("dir")).toBe("ltr");
      expect(kbd?.classList.contains("host-shortcut-hint")).toBe(true);
      expect(kbd?.dataset.singleKeyShortcut).toBeUndefined();

      // Open popover
      muteBtn.click();
      expect(popover.hidden).toBe(false);
      expect(document.activeElement).toBe(muteAllBtn);

      // Tab from last focusable (#slider-audio-sfx) wraps to first (#btn-audio-popover-close)
      sfxSlider.focus();
      const tabEv = new KeyboardEvent("keydown", {
        key: "Tab",
        bubbles: true,
        cancelable: true,
      });
      sfxSlider.dispatchEvent(tabEv);
      expect(tabEv.defaultPrevented).toBe(true);
      expect(document.activeElement).toBe(closeBtn);

      // Shift+Tab from first focusable (#btn-audio-popover-close) wraps to last (#slider-audio-sfx)
      const shiftTabEv = new KeyboardEvent("keydown", {
        key: "Tab",
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      });
      closeBtn.dispatchEvent(shiftTabEv);
      expect(shiftTabEv.defaultPrevented).toBe(true);
      expect(document.activeElement).toBe(sfxSlider);

      // Focusout with null relatedTarget (e.g. clicking non-focusable popover text) keeps popover open
      popover.dispatchEvent(new FocusEvent("focusout", { bubbles: true, relatedTarget: null }));
      expect(popover.hidden).toBe(false);

      // Focusout to an element outside audioAnchor closes popover without stealing focus
      helpBtn.focus();
      popover.dispatchEvent(new FocusEvent("focusout", { bubbles: true, relatedTarget: helpBtn }));
      expect(popover.hidden).toBe(true);
      expect(muteBtn.getAttribute("aria-expanded")).toBe("false");
      expect(document.activeElement).toBe(helpBtn);
    } finally {
      dispose();
    }
  });

  it("relocalizes audio popover labels cleanly between Hebrew (RTL) and English (LTR)", async () => {
    const getComputedButtonName = (button: HTMLButtonElement): string => {
      const ariaLabel = button.getAttribute("aria-label");
      if (ariaLabel?.trim()) {
        return ariaLabel.replace(/\s+/g, " ").trim();
      }
      const collect = (node: Node): string => {
        if (node.nodeType === Node.TEXT_NODE) return node.textContent ?? "";
        if (node.nodeType === Node.ELEMENT_NODE) {
          const elem = node as Element;
          if (
            elem.getAttribute("aria-hidden") === "true" ||
            elem.hasAttribute("hidden") ||
            elem.tagName.toLowerCase() === "svg"
          ) {
            return "";
          }
          return Array.from(elem.childNodes, collect).join("");
        }
        return "";
      };
      return collect(button).replace(/\s+/g, " ").trim();
    };

    const dispose = mountNamesisApp(root);
    try {
      const muteAllBtn = root.querySelector<HTMLButtonElement>("#btn-audio-mute-all")!;
      expect(root.querySelector("#audio-popover-title")?.textContent).toBe("שמע");
      expect(muteAllBtn.getAttribute("aria-label")).toBeNull();
      expect(getComputedButtonName(muteAllBtn)).toBe("השתק הכל");

      await setLocale("en", { persist: false });
      expect(root.querySelector("#audio-popover-title")?.textContent).toBe("Audio");
      expect(muteAllBtn.getAttribute("aria-label")).toBeNull();
      expect(getComputedButtonName(muteAllBtn)).toBe("Mute all");
      expect(root.querySelector("#audio-music-hint")?.textContent).toBe(
        "Host screen lobby & round music",
      );
    } finally {
      dispose();
    }
  });

  it("wires host/solo phase transitions: lobby -> stop on countdown -> input -> stop on pause -> input on resume -> stop on exit", async () => {
    vi.useFakeTimers();
    const dispose = mountNamesisApp(root);
    try {
      // Start Solo Quick Play (host/solo session)
      root.querySelector<HTMLButtonElement>("#btn-solo-quick-play")!.click();
      await vi.advanceTimersByTimeAsync(150);

      // Solo lobby starts "lobby" track
      expect(musicTrackCalls).toContain("lobby");

      // Start game -> countdown stops music, then input phase starts "input" track
      const stopBeforeStart = stopMusicCallCount;
      root.querySelector<HTMLButtonElement>("#btn-start-game")!.click();
      await vi.advanceTimersByTimeAsync(50);
      expect(stopMusicCallCount).toBeGreaterThan(stopBeforeStart);

      await vi.advanceTimersByTimeAsync(3200);
      expect(musicTrackCalls[musicTrackCalls.length - 1]).toBe("input");

      // Pause round stops music; resume restarts "input"
      const pauseBtn = root.querySelector<HTMLButtonElement>("#btn-pause-round");
      if (pauseBtn) {
        const stopBeforePause = stopMusicCallCount;
        pauseBtn.click();
        expect(stopMusicCallCount).toBeGreaterThan(stopBeforePause);

        const tracksBeforeResume = musicTrackCalls.length;
        pauseBtn.click();
        expect(musicTrackCalls.length).toBeGreaterThan(tracksBeforeResume);
        expect(musicTrackCalls[musicTrackCalls.length - 1]).toBe("input");
      }

      // Exit room stops music
      const stopBeforeExit = stopMusicCallCount;
      root.querySelector<HTMLButtonElement>("#btn-exit-room")!.click();
      root.querySelector<HTMLButtonElement>("#btn-confirm-exit")?.click();
      expect(stopMusicCallCount).toBeGreaterThan(stopBeforeExit);
    } finally {
      dispose();
    }
  });

  it("auto-unmutes when raising Music or SFX slider above 0% while muted, but stays muted when dragging to 0%", () => {
    const dispose = mountNamesisApp(root);
    try {
      const muteBtn = root.querySelector<HTMLButtonElement>("#btn-mute")!;
      const popover = root.querySelector<HTMLElement>("#audio-popover")!;
      const muteAllBtn = root.querySelector<HTMLButtonElement>("#btn-audio-mute-all")!;
      const musicSlider = root.querySelector<HTMLInputElement>("#slider-audio-music")!;
      const sfxSlider = root.querySelector<HTMLInputElement>("#slider-audio-sfx")!;
      const musicPct = root.querySelector<HTMLElement>("#audio-music-pct")!;
      const sfxPct = root.querySelector<HTMLElement>("#audio-sfx-pct")!;

      muteBtn.click();
      muteAllBtn.click();

      expect(popover.dataset.muted).toBe("true");
      expect(muteBtn.dataset.muted).toBe("true");
      expect(muteAllBtn.getAttribute("aria-pressed")).toBe("true");
      expect(localStorage.getItem(AUDIO_MUTE_STORAGE_KEY)).toBe("true");
      expect(musicSlider.disabled).toBe(false);
      expect(sfxSlider.disabled).toBe(false);

      // Muted styling uses shared opaque muted-active tokens instead of container opacity dimming
      expect(musicSlider.parentElement?.classList.contains("namesis-muted-control-row")).toBe(true);
      expect(sfxSlider.parentElement?.classList.contains("namesis-muted-control-row")).toBe(true);
      expect(musicSlider.parentElement?.classList.contains("opacity-75")).toBe(false);
      expect(sfxSlider.parentElement?.classList.contains("opacity-75")).toBe(false);
      expect(musicPct.classList.contains("namesis-muted-control-value")).toBe(true);
      expect(sfxPct.classList.contains("namesis-muted-control-value")).toBe(true);

      // Dragging Music slider to 0% while muted keeps global mute active
      musicSlider.value = "0";
      musicSlider.dispatchEvent(new Event("input", { bubbles: true }));
      expect(localStorage.getItem(AUDIO_MUTE_STORAGE_KEY)).toBe("true");
      expect(popover.dataset.muted).toBe("true");
      expect(muteAllBtn.getAttribute("aria-pressed")).toBe("true");

      // Dragging Music slider above 0% auto-unmutes and restores bright active styling
      musicSlider.value = "55";
      musicSlider.dispatchEvent(new Event("input", { bubbles: true }));
      expect(localStorage.getItem(AUDIO_MUTE_STORAGE_KEY)).toBe("false");
      expect(popover.dataset.muted).toBe("false");
      expect(muteBtn.dataset.muted).toBe("false");
      expect(muteAllBtn.getAttribute("aria-pressed")).toBe("false");
      expect(musicPct.textContent).toBe("55%");
      expect(musicSlider.parentElement?.classList.contains("namesis-muted-control-row")).toBe(
        false,
      );
      expect(musicSlider.parentElement?.classList.contains("opacity-75")).toBe(false);
      expect(musicPct.classList.contains("text-amber-300")).toBe(true);
      expect(sfxPct.classList.contains("text-emerald-300")).toBe(true);

      // Mute again, then drag SFX slider to 0% (stays muted), then raise SFX above 0% (auto-unmutes)
      muteAllBtn.click();
      expect(popover.dataset.muted).toBe("true");

      sfxSlider.value = "0";
      sfxSlider.dispatchEvent(new Event("input", { bubbles: true }));
      expect(localStorage.getItem(AUDIO_MUTE_STORAGE_KEY)).toBe("true");
      expect(popover.dataset.muted).toBe("true");

      sfxSlider.value = "70";
      sfxSlider.dispatchEvent(new Event("input", { bubbles: true }));
      expect(localStorage.getItem(AUDIO_MUTE_STORAGE_KEY)).toBe("false");
      expect(popover.dataset.muted).toBe("false");
      expect(muteAllBtn.getAttribute("aria-pressed")).toBe("false");
      expect(sfxPct.textContent).toBe("70%");
    } finally {
      dispose();
    }
  });

  it("syncs Mute All state with two 0% sliders and restores last non-zero volumes on Alt+M unmute", () => {
    const dispose = mountNamesisApp(root);
    try {
      const muteBtn = root.querySelector<HTMLButtonElement>("#btn-mute")!;
      const popover = root.querySelector<HTMLElement>("#audio-popover")!;
      const muteAllBtn = root.querySelector<HTMLButtonElement>("#btn-audio-mute-all")!;
      const musicSlider = root.querySelector<HTMLInputElement>("#slider-audio-music")!;
      const sfxSlider = root.querySelector<HTMLInputElement>("#slider-audio-sfx")!;
      const musicPct = root.querySelector<HTMLElement>("#audio-music-pct")!;
      const sfxPct = root.querySelector<HTMLElement>("#audio-sfx-pct")!;

      muteBtn.click();

      // Set custom non-zero volumes first
      musicSlider.value = "50";
      musicSlider.dispatchEvent(new Event("input", { bubbles: true }));
      sfxSlider.value = "65";
      sfxSlider.dispatchEvent(new Event("input", { bubbles: true }));

      // Drag both sliders to 0% -> effectivelySilent becomes true
      musicSlider.value = "0";
      musicSlider.dispatchEvent(new Event("input", { bubbles: true }));
      sfxSlider.value = "0";
      sfxSlider.dispatchEvent(new Event("input", { bubbles: true }));

      expect(popover.dataset.muted).toBe("true");
      expect(muteBtn.dataset.muted).toBe("true");
      expect(muteAllBtn.getAttribute("aria-pressed")).toBe("true");
      expect(muteAllBtn.className).toContain("bg-rose-500/20");

      // Pressing Alt+M unmutes and restores the last non-zero volumes (50% and 65%)
      document.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "m",
          code: "KeyM",
          altKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );

      expect(popover.dataset.muted).toBe("false");
      expect(muteAllBtn.getAttribute("aria-pressed")).toBe("false");
      expect(musicPct.textContent).toBe("50%");
      expect(sfxPct.textContent).toBe("65%");
      expect(localStorage.getItem(AUDIO_MUTE_STORAGE_KEY)).toBe("false");
    } finally {
      dispose();
    }
  });

  it("restores default volumes when unmuting from persisted 0%/0% and respects prefers-reduced-motion", () => {
    localStorage.setItem(AUDIO_MUSIC_VOLUME_STORAGE_KEY, "0");
    localStorage.setItem(AUDIO_SFX_VOLUME_STORAGE_KEY, "0");

    const dispose1 = mountNamesisApp(root);
    try {
      const muteAllBtn = root.querySelector<HTMLButtonElement>("#btn-audio-mute-all")!;
      const popover = root.querySelector<HTMLElement>("#audio-popover")!;
      expect(popover.dataset.muted).toBe("true");
      expect(muteAllBtn.getAttribute("aria-pressed")).toBe("true");

      muteAllBtn.click();
      expect(popover.dataset.muted).toBe("false");
      expect(root.querySelector<HTMLElement>("#audio-music-pct")?.textContent).toBe("35%");
      expect(root.querySelector<HTMLElement>("#audio-sfx-pct")?.textContent).toBe("80%");
    } finally {
      dispose1();
    }

    // With prefers-reduced-motion: reduce, unmuting from 0%/0% restores SFX (80%) and keeps Music at 0%
    localStorage.setItem(AUDIO_MUSIC_VOLUME_STORAGE_KEY, "0");
    localStorage.setItem(AUDIO_SFX_VOLUME_STORAGE_KEY, "0");
    const origMatchMedia = window.matchMedia;
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: query === "(prefers-reduced-motion: reduce)",
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));

    const dispose2 = mountNamesisApp(root);
    try {
      const muteAllBtn = root.querySelector<HTMLButtonElement>("#btn-audio-mute-all")!;
      muteAllBtn.click();
      expect(root.querySelector<HTMLElement>("#audio-music-pct")?.textContent).toBe("0%");
      expect(root.querySelector<HTMLElement>("#audio-sfx-pct")?.textContent).toBe("80%");
    } finally {
      dispose2();
      window.matchMedia = origMatchMedia;
    }
  });
});
