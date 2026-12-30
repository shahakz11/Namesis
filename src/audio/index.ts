/**
 * Web Audio API Sound Effects Synthesizer for Namesis.
 *
 * Synthesizes all 9 cues defined in docs/GAME_SPEC.md §7.6 with smooth
 * attack/release gain envelopes (zero external audio files, zero clicks/pops).
 * Honors iOS Safari / Chrome autoplay policies via lazy initialization & `unlock()`,
 * and persists mute state in `localStorage` under `namesis_muted`.
 */

import type { AudioCue } from "@/types";

export const AUDIO_MUTE_STORAGE_KEY = "namesis_muted";

export const ALL_AUDIO_CUES: readonly AudioCue[] = Object.freeze([
  "join",
  "countdown_tick",
  "round_start",
  "timer_urgent",
  "submit",
  "reveal_step",
  "rare_hit",
  "duplicate_buzzer",
  "podium_fanfare",
]);

export interface PlayCueOptions {
  /** Used by `reveal_step` to step pitch upward per revealed card */
  stepIndex?: number;
}

export type SoundContextState = AudioContextState | "interrupted" | "uninitialized";
export type SoundStateChangeListener = (state: SoundContextState) => void;

export interface SoundController {
  isMuted(): boolean;
  setMuted(muted: boolean): void;
  toggleMuted(): boolean;
  /** Current AudioContext state ("uninitialized" before context creation) */
  getState(): SoundContextState;
  /** Subscribe to AudioContext state transitions; returns an unsubscribe function */
  onStateChange(listener: SoundStateChangeListener): () => void;
  /** Lazily creates and resumes AudioContext inside a user gesture */
  unlock(): void;
  play(cue: AudioCue, options?: PlayCueOptions): void;
  dispose(): void;
}

interface NoteSpec {
  freq: number;
  startOffsetSec: number;
  durationSec: number;
  type: OscillatorType;
  gain?: number;
}

type AudioContextCtor = new () => AudioContext;

type GlobalWithWebkitAudio = typeof globalThis & {
  webkitAudioContext?: AudioContextCtor;
};

function resolveAudioContextCtor(): AudioContextCtor | null {
  try {
    if (typeof globalThis === "undefined") return null;
    const g = globalThis as GlobalWithWebkitAudio;
    return g.AudioContext ?? g.webkitAudioContext ?? null;
  } catch {
    // benign-catch: Web Audio constructor lookup may be blocked in restricted environments
    return null;
  }
}

function readContextState(ctx: AudioContext | null): SoundContextState {
  if (!ctx) return "uninitialized";
  try {
    return (ctx.state as AudioContextState | "interrupted") ?? "uninitialized";
  } catch {
    // benign-catch: reading AudioContext.state may fail on detached or restricted contexts
    return "uninitialized";
  }
}

function readPersistedMute(): boolean {
  try {
    if (typeof localStorage === "undefined") return false;
    return localStorage.getItem(AUDIO_MUTE_STORAGE_KEY) === "true";
  } catch {
    // benign-catch: localStorage unavailable in restricted/private browsing
    return false;
  }
}

function writePersistedMute(muted: boolean): void {
  try {
    if (typeof localStorage === "undefined") return;
    localStorage.setItem(AUDIO_MUTE_STORAGE_KEY, String(muted));
  } catch {
    // benign-catch: ignore storage quota or private-browsing errors
  }
}

function buildCueNotes(cue: AudioCue, options?: PlayCueOptions): readonly NoteSpec[] {
  switch (cue) {
    case "join":
      // 2-note sine chime: C5 (80ms) -> E5 (110ms)
      return [
        { freq: 523.25, startOffsetSec: 0, durationSec: 0.08, type: "sine", gain: 0.09 },
        { freq: 659.25, startOffsetSec: 0.075, durationSec: 0.11, type: "sine", gain: 0.09 },
      ];

    case "countdown_tick":
      // Short triangle pip: A4 (90ms)
      return [{ freq: 440, startOffsetSec: 0, durationSec: 0.09, type: "triangle", gain: 0.09 }];

    case "round_start":
      // Rising triad: C5 -> E5 -> G5 (triangle, 70ms each)
      return [
        { freq: 523.25, startOffsetSec: 0, durationSec: 0.075, type: "triangle", gain: 0.09 },
        { freq: 659.25, startOffsetSec: 0.07, durationSec: 0.075, type: "triangle", gain: 0.095 },
        { freq: 783.99, startOffsetSec: 0.14, durationSec: 0.11, type: "triangle", gain: 0.1 },
      ];

    case "timer_urgent":
      // Subtle crisp tick: 660Hz square at low gain (0.04, 50ms)
      return [{ freq: 660, startOffsetSec: 0, durationSec: 0.05, type: "square", gain: 0.04 }];

    case "submit":
      // Satisfying pop: 740Hz -> 988Hz sine (60ms + 90ms)
      return [
        { freq: 740, startOffsetSec: 0, durationSec: 0.06, type: "sine", gain: 0.085 },
        { freq: 987.77, startOffsetSec: 0.055, durationSec: 0.09, type: "sine", gain: 0.09 },
      ];

    case "reveal_step": {
      // Soft sine plink rising slightly per step (440Hz + idx * 45Hz, 80ms)
      const rawStep = options?.stepIndex ?? 0;
      const step = Number.isFinite(rawStep) ? Math.max(0, Math.min(12, Math.floor(rawStep))) : 0;
      return [
        {
          freq: 440 + step * 45,
          startOffsetSec: 0,
          durationSec: 0.08,
          type: "sine",
          gain: 0.08,
        },
      ];
    }

    case "rare_hit":
      // Sparkling arpeggio: C5 -> E5 -> G5 -> C6 triangle (85ms each)
      return [
        { freq: 523.25, startOffsetSec: 0, durationSec: 0.09, type: "triangle", gain: 0.09 },
        { freq: 659.25, startOffsetSec: 0.085, durationSec: 0.09, type: "triangle", gain: 0.095 },
        { freq: 783.99, startOffsetSec: 0.17, durationSec: 0.09, type: "triangle", gain: 0.1 },
        { freq: 1046.5, startOffsetSec: 0.255, durationSec: 0.18, type: "triangle", gain: 0.11 },
      ];

    case "duplicate_buzzer":
      // Playful descending sawtooth/triangle: 311Hz (Eb4) -> 233Hz (Bb3) (120ms + 180ms)
      return [
        { freq: 311.13, startOffsetSec: 0, durationSec: 0.12, type: "sawtooth", gain: 0.06 },
        { freq: 233.08, startOffsetSec: 0.11, durationSec: 0.18, type: "triangle", gain: 0.08 },
      ];

    case "podium_fanfare":
      // Triumphant major chord arpeggio: C5 -> E5 -> G5 -> C6 + sustained C major chord (350ms)
      return [
        { freq: 523.25, startOffsetSec: 0, durationSec: 0.095, type: "triangle", gain: 0.09 },
        { freq: 659.25, startOffsetSec: 0.09, durationSec: 0.095, type: "triangle", gain: 0.095 },
        { freq: 783.99, startOffsetSec: 0.18, durationSec: 0.095, type: "triangle", gain: 0.1 },
        { freq: 1046.5, startOffsetSec: 0.27, durationSec: 0.12, type: "triangle", gain: 0.105 },
        // Sustained major triad chord
        { freq: 523.25, startOffsetSec: 0.36, durationSec: 0.35, type: "sine", gain: 0.06 },
        { freq: 659.25, startOffsetSec: 0.36, durationSec: 0.35, type: "sine", gain: 0.06 },
        { freq: 783.99, startOffsetSec: 0.36, durationSec: 0.35, type: "sine", gain: 0.06 },
        { freq: 1046.5, startOffsetSec: 0.36, durationSec: 0.35, type: "triangle", gain: 0.07 },
      ];
  }
}

function scheduleNote(ctx: AudioContext, baseTime: number, note: NoteSpec): void {
  const osc = ctx.createOscillator();
  const gainNode = ctx.createGain();

  const startTime = baseTime + note.startOffsetSec;
  const endTime = startTime + note.durationSec;
  const attackTime = startTime + Math.min(0.008, note.durationSec * 0.25);
  const peakGain = Math.max(0.001, note.gain ?? 0.08);

  osc.type = note.type;
  osc.frequency.setValueAtTime(note.freq, startTime);

  // Smooth attack/release envelope prevents harsh DC clicks and pops
  gainNode.gain.setValueAtTime(0.0001, startTime);
  gainNode.gain.linearRampToValueAtTime(peakGain, attackTime);
  gainNode.gain.exponentialRampToValueAtTime(0.0001, endTime);

  osc.connect(gainNode);
  gainNode.connect(ctx.destination);

  osc.start(startTime);
  osc.stop(endTime + 0.005);
}

export function createSoundController(): SoundController {
  let muted = readPersistedMute();
  let audioCtx: AudioContext | null = null;
  let disposed = false;
  let lastNotifiedState: SoundContextState = "uninitialized";
  const stateListeners = new Set<SoundStateChangeListener>();

  function notifyStateListeners(state: SoundContextState): void {
    for (const listener of [...stateListeners]) {
      try {
        listener(state);
      } catch {
        // benign-catch: never let subscriber errors disrupt audio or gameplay
      }
    }
  }

  function emitStateIfChanged(): void {
    if (disposed || !audioCtx) return;
    const nextState = readContextState(audioCtx);
    if (nextState !== lastNotifiedState) {
      lastNotifiedState = nextState;
      notifyStateListeners(nextState);
    }
  }

  const handleStateChange = (): void => {
    if (disposed || !audioCtx) return;
    try {
      const nextState = readContextState(audioCtx);
      lastNotifiedState = nextState;
      notifyStateListeners(nextState);
    } catch {
      // benign-catch: ignore statechange handler errors so audio lifecycle stays resilient
    }
  };

  function attachStateChangeListener(ctx: AudioContext): void {
    try {
      if (typeof ctx.addEventListener === "function") {
        ctx.addEventListener("statechange", handleStateChange);
      } else if ("onstatechange" in ctx) {
        ctx.onstatechange = handleStateChange;
      }
    } catch {
      // benign-catch: ignore listener registration errors on partial AudioContext implementations
    }
  }

  function detachStateChangeListener(ctx: AudioContext): void {
    try {
      if (typeof ctx.removeEventListener === "function") {
        ctx.removeEventListener("statechange", handleStateChange);
      } else if ("onstatechange" in ctx && ctx.onstatechange === handleStateChange) {
        ctx.onstatechange = null;
      }
    } catch {
      // benign-catch: ignore listener removal errors during context teardown
    }
  }

  function ensureContext(): AudioContext | null {
    if (disposed) return null;
    if (audioCtx && audioCtx.state !== "closed") {
      return audioCtx;
    }
    if (audioCtx) {
      detachStateChangeListener(audioCtx);
      audioCtx = null;
    }
    const Ctor = resolveAudioContextCtor();
    if (!Ctor) return null;
    try {
      audioCtx = new Ctor();
      lastNotifiedState = readContextState(audioCtx);
      attachStateChangeListener(audioCtx);
      return audioCtx;
    } catch {
      // benign-catch: Web Audio API may be blocked or unavailable
      audioCtx = null;
      return null;
    }
  }

  function resumeIfSuspended(ctx: AudioContext): void {
    const state = readContextState(ctx);
    if ((state === "suspended" || state === "interrupted") && typeof ctx.resume === "function") {
      try {
        const res = ctx.resume();
        emitStateIfChanged();
        if (res && typeof res.then === "function") {
          res.then(
            () => {
              emitStateIfChanged();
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
  }

  return {
    isMuted(): boolean {
      return muted;
    },

    setMuted(value: boolean): void {
      muted = Boolean(value);
      writePersistedMute(muted);
    },

    toggleMuted(): boolean {
      muted = !muted;
      writePersistedMute(muted);
      return muted;
    },

    getState(): SoundContextState {
      return readContextState(audioCtx);
    },

    onStateChange(listener: SoundStateChangeListener): () => void {
      if (disposed) return () => {};
      stateListeners.add(listener);
      return () => {
        stateListeners.delete(listener);
      };
    },

    unlock(): void {
      if (disposed) return;
      const ctx = ensureContext();
      if (!ctx) return;
      resumeIfSuspended(ctx);
    },

    play(cue: AudioCue, options?: PlayCueOptions): void {
      if (disposed || muted) return;
      const ctx = ensureContext();
      if (!ctx) return;

      try {
        resumeIfSuspended(ctx);
        const notes = buildCueNotes(cue, options);
        const baseTime = ctx.currentTime;
        for (const note of notes) {
          scheduleNote(ctx, baseTime, note);
        }
      } catch {
        // benign-catch: never let audio synthesis errors disrupt gameplay
      }
    },

    dispose(): void {
      if (disposed) return;
      disposed = true;
      stateListeners.clear();
      if (audioCtx) {
        const ctx = audioCtx;
        audioCtx = null;
        detachStateChangeListener(ctx);
        try {
          if (typeof ctx.close === "function" && ctx.state !== "closed") {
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
      }
    },
  };
}
