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
import { resolveAudioContextCtor } from "@/audio/contextCtor";
import {
  AUDIO_MUSIC_VOLUME_STORAGE_KEY,
  AUDIO_MUTE_STORAGE_KEY,
  AUDIO_SFX_VOLUME_STORAGE_KEY,
} from "@/network/storageKeys";
import type { AudioCue } from "@/types";
import { audioLoader } from "../loaders/engineLoaders";

interface LazySoundShellHandle {
  sound: SoundController;
  handleVisibilityVisible: () => void;
  dispose: () => void;
}

interface DeferredSoundInternals {
  sound: SoundController;
  resumeBootstrappedOnVisible: () => void;
}

interface PendingCue {
  cue: AudioCue;
  options?: PlayCueOptions;
}

const MAX_PENDING_CUES = 8;

function readContextState(ctx: AudioContext | null): SoundContextState {
  if (!ctx) return "uninitialized";
  try {
    return (ctx.state as SoundContextState) ?? "uninitialized";
  } catch {
    // benign-catch: reading AudioContext.state may fail on detached or restricted contexts
    return "uninitialized";
  }
}

function createDeferredSoundController(): DeferredSoundInternals {
  const preloaded = audioLoader.get();
  if (preloaded) {
    return {
      sound: preloaded.createSoundController(),
      resumeBootstrappedOnVisible: () => {},
    };
  }
  let controller: SoundController | null = null;
  let bootstrappedCtx: AudioContext | null = null;
  let loadInFlight = false;
  let soundDisposed = false;
  let unsubscribeInnerState: (() => void) | null = null;
  let lastNotifiedState: SoundContextState = "uninitialized";
  const pendingCues: PendingCue[] = [];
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
    muted =
      typeof localStorage !== "undefined" &&
      localStorage.getItem(AUDIO_MUTE_STORAGE_KEY) === "true";
  } catch {
    // benign-catch: localStorage unavailable in restricted/private browsing
    muted = false;
  }
  let sfxVolume = readVol(AUDIO_SFX_VOLUME_STORAGE_KEY, 0.8);
  let musicVolume = readVol(AUDIO_MUSIC_VOLUME_STORAGE_KEY, isReducedMotion() ? 0 : 0.35);
  let desiredTrack: MusicTrack = null;
  const persistMute = (next: boolean): void => {
    try {
      if (typeof localStorage !== "undefined") {
        localStorage.setItem(AUDIO_MUTE_STORAGE_KEY, String(next));
      }
    } catch {
      // benign-catch: ignore storage quota or private-browsing errors
    }
  };

  const emitState = (state: SoundContextState): void => {
    if (soundDisposed) return;
    lastNotifiedState = state;
    for (const listener of [...stateListeners]) {
      try {
        listener(state);
      } catch {
        // benign-catch: never let audio state subscriber errors disrupt UI lifecycle
      }
    }
  };

  const emitStateIfChanged = (state: SoundContextState): void => {
    if (soundDisposed || state === lastNotifiedState) return;
    emitState(state);
  };

  const handleBootstrapStateChange = (): void => {
    if (soundDisposed || controller || !bootstrappedCtx) return;
    emitState(readContextState(bootstrappedCtx));
  };

  const attachBootstrapStateListener = (ctx: AudioContext): void => {
    try {
      if (typeof ctx.addEventListener === "function") {
        ctx.addEventListener("statechange", handleBootstrapStateChange);
      } else if ("onstatechange" in ctx) {
        ctx.onstatechange = handleBootstrapStateChange;
      }
    } catch {
      // benign-catch: ignore listener registration errors on partial AudioContext implementations
    }
  };

  const detachBootstrapStateListener = (ctx: AudioContext): void => {
    try {
      if (typeof ctx.removeEventListener === "function") {
        ctx.removeEventListener("statechange", handleBootstrapStateChange);
      } else if ("onstatechange" in ctx && ctx.onstatechange === handleBootstrapStateChange) {
        ctx.onstatechange = null;
      }
    } catch {
      // benign-catch: ignore listener removal errors during context handoff or teardown
    }
  };

  const closeBootstrappedContext = (): void => {
    if (!bootstrappedCtx) return;
    const ctx = bootstrappedCtx;
    bootstrappedCtx = null;
    detachBootstrapStateListener(ctx);
    try {
      if (typeof ctx.close === "function" && readContextState(ctx) !== "closed") {
        const res = ctx.close();
        if (res && typeof res.catch === "function") {
          res.catch(() => {
            // benign-catch: ignore AudioContext close errors during disposal
          });
        }
      }
    } catch {
      // benign-catch: ignore AudioContext close errors during disposal
    }
  };

  const resumeBootstrappedContext = (ctx: AudioContext): void => {
    const state = readContextState(ctx);
    if ((state === "suspended" || state === "interrupted") && typeof ctx.resume === "function") {
      try {
        const res = ctx.resume();
        emitStateIfChanged(readContextState(ctx));
        if (res && typeof res.then === "function") {
          res.then(
            () => {
              if (!soundDisposed && !controller && bootstrappedCtx === ctx) {
                emitStateIfChanged(readContextState(ctx));
              }
            },
            () => {
              // benign-catch: autoplay blocked until next user gesture
            },
          );
        }
      } catch {
        // benign-catch: ignore AudioContext resume errors before user gesture
      }
    }
  };

  const bootstrapContextInGesture = (): AudioContext | null => {
    if (soundDisposed || controller) return null;
    if (bootstrappedCtx && readContextState(bootstrappedCtx) === "closed") {
      detachBootstrapStateListener(bootstrappedCtx);
      bootstrappedCtx = null;
    }
    if (!bootstrappedCtx) {
      const Ctor = resolveAudioContextCtor();
      if (!Ctor) return null;
      try {
        bootstrappedCtx = new Ctor();
        lastNotifiedState = readContextState(bootstrappedCtx);
        attachBootstrapStateListener(bootstrappedCtx);
      } catch {
        // benign-catch: Web Audio API may be blocked or unavailable
        bootstrappedCtx = null;
        return null;
      }
    }
    resumeBootstrappedContext(bootstrappedCtx);
    return bootstrappedCtx;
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
      emitState(state);
    });
    emitStateIfChanged(controller.getState());
    if (pendingCues.length > 0) {
      const queued = pendingCues.splice(0, pendingCues.length);
      if (!muted && sfxVolume > 0) {
        for (const item of queued) {
          controller.play(item.cue, item.options);
        }
      }
    }
    return controller;
  };

  const handoffToModule = (
    mod: NonNullable<ReturnType<typeof audioLoader.get>>,
  ): SoundController => {
    const handedOffCtx = bootstrappedCtx;
    bootstrappedCtx = null;
    if (handedOffCtx) {
      detachBootstrapStateListener(handedOffCtx);
    }
    const created = handedOffCtx
      ? mod.createSoundController({ audioContext: handedOffCtx })
      : mod.createSoundController();
    return bindInnerController(created);
  };

  const ensureController = (onReady?: (ctrl: SoundController) => void): void => {
    if (soundDisposed) return;
    if (controller) {
      onReady?.(controller);
      return;
    }
    const loaded = audioLoader.get();
    if (loaded) {
      const created = handoffToModule(loaded);
      onReady?.(created);
      return;
    }
    if (loadInFlight) {
      return;
    }
    loadInFlight = true;
    void audioLoader
      .load()
      .then((mod) => {
        loadInFlight = false;
        if (soundDisposed) {
          closeBootstrappedContext();
          return;
        }
        if (!controller) {
          handoffToModule(mod);
        }
        if (controller) {
          onReady?.(controller);
        }
      })
      .catch(() => {
        // benign-catch: best-effort audio module load
        loadInFlight = false;
        pendingCues.length = 0;
      });
  };

  const sound: SoundController = {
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
        persistVol(AUDIO_SFX_VOLUME_STORAGE_KEY, sfxVolume);
      }
    },
    getMusicVolume: () => (controller ? controller.getMusicVolume() : musicVolume),
    setMusicVolume: (next: number) => {
      musicVolume = clampVol(next, musicVolume);
      if (controller) {
        controller.setMusicVolume(musicVolume);
      } else {
        persistVol(AUDIO_MUSIC_VOLUME_STORAGE_KEY, musicVolume);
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
    getState: () => (controller ? controller.getState() : readContextState(bootstrappedCtx)),
    onStateChange: (listener: SoundStateChangeListener) => {
      if (soundDisposed) return () => {};
      stateListeners.add(listener);
      return () => {
        stateListeners.delete(listener);
      };
    },
    unlock: () => {
      if (soundDisposed) return;
      if (controller) {
        controller.unlock();
        return;
      }
      // Synchronously create and resume AudioContext inside the active gesture stack
      // before awaiting the async audio chunk (required by Safari / iOS Safari).
      bootstrapContextInGesture();
      ensureController((ctrl) => {
        const state = ctrl.getState();
        if (state === "suspended" || state === "interrupted" || state === "uninitialized") {
          ctrl.unlock();
        }
      });
    },
    play: (cue: AudioCue, options?: PlayCueOptions) => {
      if (soundDisposed || muted || sfxVolume <= 0) return;
      if (controller) {
        controller.play(cue, options);
        return;
      }
      // Synchronously create and resume AudioContext inside the active gesture stack
      // before awaiting the async audio chunk, and queue the cue for immediate replay.
      bootstrapContextInGesture();
      const loaded = audioLoader.get();
      if (loaded) {
        const created = handoffToModule(loaded);
        created.play(cue, options);
        return;
      }
      if (pendingCues.length < MAX_PENDING_CUES) {
        pendingCues.push({ cue, options });
      }
      ensureController();
    },
    dispose: () => {
      soundDisposed = true;
      desiredTrack = null;
      pendingCues.length = 0;
      closeBootstrappedContext();
      unsubscribeInnerState?.();
      unsubscribeInnerState = null;
      stateListeners.clear();
      controller?.dispose();
      controller = null;
    },
  };

  return {
    sound,
    resumeBootstrappedOnVisible: () => {
      if (soundDisposed || controller || !bootstrappedCtx) return;
      resumeBootstrappedContext(bootstrappedCtx);
    },
  };
}

export function createLazySoundController(): LazySoundShellHandle {
  const { sound, resumeBootstrappedOnVisible } = createDeferredSoundController();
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
    resumeBootstrappedOnVisible();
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
