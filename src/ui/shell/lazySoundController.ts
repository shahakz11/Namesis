/**
 * Lazy sound controller wrapper and reusable gesture-unlock listener lifecycle.
 *
 * Defers loading the Web Audio / synthesizer chunk (`audioLoader`) until the
 * first user gesture or unmuted cue, while keeping mute/volume preferences
 * synchronously readable and persisted in `localStorage`.
 */

import type {
  MusicTrack,
  PlayCueOptions,
  SoundContextState,
  SoundController,
  SoundStateChangeListener,
} from "@/audio";
import type { AudioCue } from "@/types";
import { audioLoader } from "../loaders/engineLoaders";

interface LazySoundShellHandle {
  sound: SoundController;
  handleVisibilityVisible: () => void;
  dispose: () => void;
}

function createDeferredSoundController(): SoundController {
  const preloaded = audioLoader.get();
  if (preloaded) {
    return preloaded.createSoundController();
  }
  let controller: SoundController | null = null;
  let soundDisposed = false;
  let unsubscribeInnerState: (() => void) | null = null;
  const stateListeners = new Set<SoundStateChangeListener>();
  const clampVol = (value: number, fallback: number): number =>
    Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : fallback;
  const isReducedMotion = (): boolean => {
    try {
      return (
        typeof window !== "undefined" &&
        typeof window.matchMedia === "function" &&
        Boolean(window.matchMedia("(prefers-reduced-motion: reduce)").matches)
      );
    } catch {
      // benign-catch: matchMedia may be unavailable in restricted environments
      return false;
    }
  };
  const readVol = (key: string, fallback: number): number => {
    try {
      if (typeof localStorage === "undefined") return fallback;
      const raw = localStorage.getItem(key);
      if (raw === null || raw.trim() === "") return fallback;
      const parsed = Number.parseFloat(raw);
      return Number.isFinite(parsed) ? clampVol(parsed, fallback) : fallback;
    } catch {
      // benign-catch: localStorage unavailable in restricted/private browsing
      return fallback;
    }
  };
  const persistVol = (key: string, val: number): void => {
    try {
      if (typeof localStorage !== "undefined") {
        localStorage.setItem(key, String(clampVol(val, 0)));
      }
    } catch {
      // benign-catch: ignore storage quota or private-browsing errors
    }
  };
  let muted = false;
  try {
    muted = typeof localStorage !== "undefined" && localStorage.getItem("namesis_muted") === "true";
  } catch {
    // benign-catch: localStorage unavailable in restricted/private browsing
    muted = false;
  }
  let sfxVolume = readVol("namesis_sfx_volume", 0.8);
  let musicVolume = readVol("namesis_music_volume", isReducedMotion() ? 0 : 0.35);
  let desiredTrack: MusicTrack = null;
  const persistMute = (next: boolean): void => {
    try {
      if (typeof localStorage !== "undefined") {
        localStorage.setItem("namesis_muted", String(next));
      }
    } catch {
      // benign-catch: ignore storage quota or private-browsing errors
    }
  };
  const bindInnerController = (created: SoundController): SoundController => {
    controller = created;
    controller.setMuted(muted);
    controller.setSfxVolume(sfxVolume);
    controller.setMusicVolume(musicVolume);
    if (desiredTrack !== null) {
      controller.setMusicTrack(desiredTrack);
    }
    unsubscribeInnerState = controller.onStateChange((state) => {
      for (const listener of [...stateListeners]) {
        try {
          listener(state);
        } catch {
          // benign-catch: never let audio state subscriber errors disrupt UI lifecycle
        }
      }
    });
    return controller;
  };
  const ensureController = (onReady?: (ctrl: SoundController) => void): void => {
    if (soundDisposed) return;
    if (controller) {
      onReady?.(controller);
      return;
    }
    const loaded = audioLoader.get();
    if (loaded) {
      const created = bindInnerController(loaded.createSoundController());
      onReady?.(created);
      return;
    }
    void audioLoader
      .load()
      .then((mod) => {
        if (soundDisposed) return;
        if (!controller) {
          bindInnerController(mod.createSoundController());
        }
        if (controller) {
          onReady?.(controller);
        }
      })
      .catch(() => {
        // benign-catch: best-effort audio module load
      });
  };
  return {
    isMuted: () => (controller ? controller.isMuted() : muted),
    setMuted: (next: boolean) => {
      muted = next;
      if (controller) {
        controller.setMuted(next);
      } else {
        persistMute(next);
      }
    },
    toggleMuted: () => {
      if (controller) {
        muted = controller.toggleMuted();
        return muted;
      }
      muted = !muted;
      persistMute(muted);
      return muted;
    },
    getSfxVolume: () => (controller ? controller.getSfxVolume() : sfxVolume),
    setSfxVolume: (next: number) => {
      sfxVolume = clampVol(next, sfxVolume);
      if (controller) {
        controller.setSfxVolume(sfxVolume);
      } else {
        persistVol("namesis_sfx_volume", sfxVolume);
      }
    },
    getMusicVolume: () => (controller ? controller.getMusicVolume() : musicVolume),
    setMusicVolume: (next: number) => {
      musicVolume = clampVol(next, musicVolume);
      if (controller) {
        controller.setMusicVolume(musicVolume);
      } else {
        persistVol("namesis_music_volume", musicVolume);
      }
    },
    setMusicTrack: (track: MusicTrack) => {
      desiredTrack = track;
      if (controller) {
        controller.setMusicTrack(track);
      }
    },
    stopMusic: () => {
      desiredTrack = null;
      if (controller) {
        controller.stopMusic();
      }
    },
    getState: () => (controller ? controller.getState() : "uninitialized"),
    onStateChange: (listener: SoundStateChangeListener) => {
      if (soundDisposed) return () => {};
      stateListeners.add(listener);
      return () => {
        stateListeners.delete(listener);
      };
    },
    unlock: () => {
      ensureController((ctrl) => ctrl.unlock());
    },
    play: (cue: AudioCue, options?: PlayCueOptions) => {
      if (muted || sfxVolume <= 0) return;
      ensureController((ctrl) => ctrl.play(cue, options));
    },
    dispose: () => {
      soundDisposed = true;
      desiredTrack = null;
      unsubscribeInnerState?.();
      unsubscribeInnerState = null;
      stateListeners.clear();
      controller?.dispose();
      controller = null;
    },
  };
}

export function createLazySoundController(): LazySoundShellHandle {
  const sound = createDeferredSoundController();
  let disposed = false;
  let audioUnlockListenersArmed = false;

  const disarmAudioUnlockListeners = (): void => {
    if (!audioUnlockListenersArmed) return;
    audioUnlockListenersArmed = false;
    document.removeEventListener("pointerdown", onAudioUnlockGesture);
    document.removeEventListener("touchstart", onAudioUnlockGesture);
    document.removeEventListener("click", onAudioUnlockGesture);
    document.removeEventListener("keydown", onAudioUnlockGesture);
  };

  const armAudioUnlockListeners = (): void => {
    if (disposed || audioUnlockListenersArmed) return;
    audioUnlockListenersArmed = true;
    document.addEventListener("pointerdown", onAudioUnlockGesture, { passive: true });
    document.addEventListener("touchstart", onAudioUnlockGesture, { passive: true });
    document.addEventListener("click", onAudioUnlockGesture);
    document.addEventListener("keydown", onAudioUnlockGesture);
  };

  const syncAudioUnlockListeners = (state: SoundContextState = sound.getState()): void => {
    if (disposed) return;
    if (state === "running") {
      disarmAudioUnlockListeners();
    } else if (state === "suspended" || state === "interrupted" || state === "uninitialized") {
      armAudioUnlockListeners();
    }
  };

  const onAudioUnlockGesture = (): void => {
    if (disposed) return;
    sound.unlock();
    if (sound.getState() === "running") {
      disarmAudioUnlockListeners();
    }
  };

  const unsubscribeAudioState = sound.onStateChange((state) => {
    syncAudioUnlockListeners(state);
  });

  armAudioUnlockListeners();

  const handleVisibilityVisible = (): void => {
    if (disposed) return;
    sound.unlock();
    syncAudioUnlockListeners();
  };

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    disarmAudioUnlockListeners();
    unsubscribeAudioState();
    sound.dispose();
  };

  return {
    sound,
    handleVisibilityVisible,
    dispose,
  };
}
