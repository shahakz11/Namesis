/**
 * Web Audio API Sound Effects & Procedural Ambient Music Synthesizer for Namesis.
 *
 * - Dual-channel gain bus: `sfxGain` & `musicGain` -> `masterGain` -> `ctx.destination`.
 * - Synthesizes all 9 cues defined in docs/GAME_SPEC.md §7.6 with smooth
 *   attack/release gain envelopes (zero external audio files, zero clicks/pops).
 * - Zero-asset procedural ambient loop scheduler for `"lobby"` (upbeat low-key groove)
 *   and `"input"` (subtle rhythmic pulse), with gentle ducking on `timer_urgent` and `reveal_step`.
 * - Honors iOS Safari / Chrome autoplay policies via lazy initialization & `unlock()`,
 *   respects `prefers-reduced-motion: reduce` (ambient music defaults to 0% unless opted in),
 *   fades out on tab hide (`visibilitychange`), and persists mute & channel volumes in `localStorage`.
 */

import type { AudioCue } from "@/types";
import { resolveAudioContextCtor } from "./contextCtor";

export const AUDIO_MUTE_STORAGE_KEY = "namesis_muted";
export const AUDIO_SFX_VOLUME_STORAGE_KEY = "namesis_sfx_volume";
export const AUDIO_MUSIC_VOLUME_STORAGE_KEY = "namesis_music_volume";

export const DEFAULT_SFX_VOLUME = 0.8;
export const DEFAULT_MUSIC_VOLUME = 0.35;

export type MusicTrack = "lobby" | "input" | null;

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
  getSfxVolume(): number;
  setSfxVolume(volume: number): void;
  getMusicVolume(): number;
  setMusicVolume(volume: number): void;
  setMusicTrack(track: MusicTrack): void;
  stopMusic(): void;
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

interface LoopStepNote {
  freq: number;
  durationSec: number;
  type: OscillatorType;
  gain: number;
  filterFreq?: number;
}

const SCHEDULER_INTERVAL_MS = 100;
const SCHEDULER_LOOKAHEAD_SEC = 0.2;
const DUCKING_FACTOR = 0.45;
const DUCKING_DURATION_MS = 350;

// Lobby groove: warm upbeat Cmaj7 / Am9 / Fmaj7 / G6 low-key party loop (16 eighth-note steps at ~108 BPM)
const LOBBY_STEP_SEC = 60 / 108 / 2;
const LOBBY_PATTERN: readonly (readonly LoopStepNote[])[] = [
  // Bar 1: Cmaj7
  [
    { freq: 130.81, durationSec: 0.42, type: "sine", gain: 0.09 },
    { freq: 329.63, durationSec: 0.22, type: "triangle", gain: 0.045, filterFreq: 1400 },
  ],
  [{ freq: 392.0, durationSec: 0.16, type: "sine", gain: 0.032 }],
  [{ freq: 493.88, durationSec: 0.2, type: "triangle", gain: 0.042, filterFreq: 1500 }],
  [],
  // Bar 2: Am9
  [
    { freq: 110.0, durationSec: 0.42, type: "sine", gain: 0.085 },
    { freq: 329.63, durationSec: 0.22, type: "triangle", gain: 0.042, filterFreq: 1350 },
  ],
  [{ freq: 392.0, durationSec: 0.15, type: "sine", gain: 0.03 }],
  [{ freq: 440.0, durationSec: 0.22, type: "triangle", gain: 0.042, filterFreq: 1500 }],
  [{ freq: 523.25, durationSec: 0.14, type: "sine", gain: 0.028 }],
  // Bar 3: Fmaj7
  [
    { freq: 174.61, durationSec: 0.42, type: "sine", gain: 0.08 },
    { freq: 349.23, durationSec: 0.22, type: "triangle", gain: 0.042, filterFreq: 1400 },
  ],
  [],
  [{ freq: 440.0, durationSec: 0.2, type: "triangle", gain: 0.04, filterFreq: 1500 }],
  [{ freq: 523.25, durationSec: 0.16, type: "sine", gain: 0.032 }],
  // Bar 4: G6
  [
    { freq: 196.0, durationSec: 0.38, type: "sine", gain: 0.08 },
    { freq: 392.0, durationSec: 0.2, type: "triangle", gain: 0.04, filterFreq: 1450 },
  ],
  [{ freq: 440.0, durationSec: 0.15, type: "sine", gain: 0.03 }],
  [{ freq: 493.88, durationSec: 0.2, type: "triangle", gain: 0.038, filterFreq: 1400 }],
  [],
];

// Input pulse: subtle focused rhythmic heartbeat (8 eighth-note steps at 120 BPM)
const INPUT_STEP_SEC = 60 / 120 / 2;
const INPUT_PATTERN: readonly (readonly LoopStepNote[])[] = [
  [
    { freq: 110.0, durationSec: 0.18, type: "sine", gain: 0.085 },
    { freq: 220.0, durationSec: 0.1, type: "triangle", gain: 0.028, filterFreq: 900 },
  ],
  [{ freq: 329.63, durationSec: 0.08, type: "sine", gain: 0.02 }],
  [{ freq: 164.81, durationSec: 0.14, type: "sine", gain: 0.055 }],
  [{ freq: 392.0, durationSec: 0.08, type: "sine", gain: 0.02 }],
  [
    { freq: 110.0, durationSec: 0.18, type: "sine", gain: 0.08 },
    { freq: 246.94, durationSec: 0.1, type: "triangle", gain: 0.026, filterFreq: 950 },
  ],
  [{ freq: 329.63, durationSec: 0.08, type: "sine", gain: 0.02 }],
  [{ freq: 146.83, durationSec: 0.14, type: "sine", gain: 0.055 }],
  [{ freq: 440.0, durationSec: 0.075, type: "sine", gain: 0.018 }],
];

export function clampAudioVolume(value: number, fallback = 0): number {
  if (!Number.isFinite(value)) return Math.max(0, Math.min(1, fallback));
  return Math.max(0, Math.min(1, value));
}

function isReducedMotionPreferred(): boolean {
  try {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return false;
    }
    return Boolean(window.matchMedia("(prefers-reduced-motion: reduce)").matches);
  } catch {
    // benign-catch: matchMedia may be unavailable in restricted environments
    return false;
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

function readPersistedVolume(storageKey: string, fallback: number): number {
  try {
    if (typeof localStorage === "undefined") return fallback;
    const raw = localStorage.getItem(storageKey);
    if (raw === null || raw.trim() === "") return fallback;
    const parsed = Number.parseFloat(raw);
    return Number.isFinite(parsed) ? clampAudioVolume(parsed, fallback) : fallback;
  } catch {
    // benign-catch: localStorage unavailable in restricted/private browsing
    return fallback;
  }
}

function writePersistedVolume(storageKey: string, volume: number): void {
  try {
    if (typeof localStorage === "undefined") return;
    localStorage.setItem(storageKey, String(clampAudioVolume(volume)));
  } catch {
    // benign-catch: ignore storage quota or private-browsing errors
  }
}

function readInitialMusicVolume(): number {
  const defaultMusic = isReducedMotionPreferred() ? 0 : DEFAULT_MUSIC_VOLUME;
  return readPersistedVolume(AUDIO_MUSIC_VOLUME_STORAGE_KEY, defaultMusic);
}

function rampGainValue(
  gainParam: AudioParam,
  target: number,
  now: number,
  timeConstantSec = 0.03,
): void {
  const safeTarget = Math.max(0, Math.min(1, target));
  try {
    if (typeof gainParam.setTargetAtTime === "function") {
      gainParam.setTargetAtTime(safeTarget, now, timeConstantSec);
      return;
    }
    if (typeof gainParam.linearRampToValueAtTime === "function") {
      gainParam.linearRampToValueAtTime(safeTarget, now + timeConstantSec * 2);
      return;
    }
    if (typeof gainParam.setValueAtTime === "function") {
      gainParam.setValueAtTime(safeTarget, now);
    }
  } catch {
    // benign-catch: ignore parameter scheduling errors on partial/closing AudioContexts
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

function scheduleNote(
  ctx: AudioContext,
  destination: AudioNode,
  baseTime: number,
  note: NoteSpec,
): void {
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
  gainNode.connect(destination);

  osc.start(startTime);
  osc.stop(endTime + 0.005);
}

function scheduleLoopNote(
  ctx: AudioContext,
  destination: AudioNode,
  startTime: number,
  note: LoopStepNote,
): void {
  const osc = ctx.createOscillator();
  const envGain = ctx.createGain();

  const endTime = startTime + note.durationSec;
  const attackTime = startTime + Math.min(0.02, note.durationSec * 0.25);
  const peakGain = Math.max(0.001, note.gain);

  osc.type = note.type;
  osc.frequency.setValueAtTime(note.freq, startTime);

  envGain.gain.setValueAtTime(0.0001, startTime);
  envGain.gain.linearRampToValueAtTime(peakGain, attackTime);
  envGain.gain.exponentialRampToValueAtTime(0.0001, endTime);

  if (note.filterFreq && typeof ctx.createBiquadFilter === "function") {
    try {
      const filter = ctx.createBiquadFilter();
      filter.type = "lowpass";
      filter.frequency.setValueAtTime(note.filterFreq, startTime);
      osc.connect(filter);
      filter.connect(envGain);
    } catch {
      // benign-catch: fall back to direct oscillator->envelope routing if BiquadFilter fails
      osc.connect(envGain);
    }
  } else {
    osc.connect(envGain);
  }

  envGain.connect(destination);
  osc.start(startTime);
  osc.stop(endTime + 0.01);
}

export function createSoundController(options?: {
  audioContext?: AudioContext | null;
}): SoundController {
  let muted = readPersistedMute();
  let sfxVolume = readPersistedVolume(AUDIO_SFX_VOLUME_STORAGE_KEY, DEFAULT_SFX_VOLUME);
  let musicVolume = readInitialMusicVolume();
  let desiredTrack: MusicTrack = null;
  let activeLoopTrack: MusicTrack = null;
  let pageHidden = typeof document !== "undefined" && document.visibilityState === "hidden";

  let audioCtx: AudioContext | null = null;
  let masterGain: GainNode | null = null;
  let sfxGain: GainNode | null = null;
  let musicGain: GainNode | null = null;

  let schedulerTimer: ReturnType<typeof setInterval> | null = null;
  let duckingTimer: ReturnType<typeof setTimeout> | null = null;
  let isDucking = false;
  let nextStepTime = 0;
  let stepIndex = 0;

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

  function syncBusGains(timeConstantSec = 0.03): void {
    if (!audioCtx || !masterGain || !sfxGain || !musicGain) return;
    const now = audioCtx.currentTime;
    const masterTarget = muted ? 0 : 1;
    const sfxTarget = sfxVolume;
    const musicActive =
      desiredTrack !== null && !muted && !pageHidden && musicVolume > 0 && !disposed;
    const musicTarget = musicActive ? musicVolume * (isDucking ? DUCKING_FACTOR : 1) : 0;

    rampGainValue(masterGain.gain, masterTarget, now, timeConstantSec);
    rampGainValue(sfxGain.gain, sfxTarget, now, timeConstantSec);
    rampGainValue(musicGain.gain, musicTarget, now, timeConstantSec);
  }

  function clearDuckingTimer(): void {
    if (duckingTimer !== null) {
      clearTimeout(duckingTimer);
      duckingTimer = null;
    }
    isDucking = false;
  }

  function triggerMusicDucking(): void {
    if (
      !audioCtx ||
      !musicGain ||
      desiredTrack === null ||
      muted ||
      musicVolume <= 0 ||
      pageHidden
    ) {
      return;
    }
    isDucking = true;
    syncBusGains(0.02);
    if (duckingTimer !== null) {
      clearTimeout(duckingTimer);
    }
    duckingTimer = setTimeout(() => {
      duckingTimer = null;
      isDucking = false;
      if (!disposed) {
        syncBusGains(0.08);
      }
    }, DUCKING_DURATION_MS);
  }

  function stopLoopScheduler(): void {
    if (schedulerTimer !== null) {
      clearInterval(schedulerTimer);
      schedulerTimer = null;
    }
    activeLoopTrack = null;
  }

  function schedulePendingLoopSteps(): void {
    if (
      disposed ||
      !audioCtx ||
      !musicGain ||
      !activeLoopTrack ||
      muted ||
      pageHidden ||
      musicVolume <= 0 ||
      readContextState(audioCtx) !== "running"
    ) {
      return;
    }

    const pattern = activeLoopTrack === "lobby" ? LOBBY_PATTERN : INPUT_PATTERN;
    const stepSec = activeLoopTrack === "lobby" ? LOBBY_STEP_SEC : INPUT_STEP_SEC;
    const now = audioCtx.currentTime;

    // Prevent catch-up burst after backgrounding or timer throttling
    if (nextStepTime < now - stepSec) {
      nextStepTime = now + 0.02;
    }

    while (nextStepTime < now + SCHEDULER_LOOKAHEAD_SEC) {
      const notes = pattern[stepIndex % pattern.length];
      if (notes) {
        for (const note of notes) {
          try {
            scheduleLoopNote(audioCtx, musicGain, nextStepTime, note);
          } catch {
            // benign-catch: never let ambient synth note errors disrupt gameplay
          }
        }
      }
      nextStepTime += stepSec;
      stepIndex = (stepIndex + 1) % pattern.length;
    }
  }

  function syncMusicPlayback(): void {
    const shouldPlay =
      !disposed &&
      desiredTrack !== null &&
      !muted &&
      !pageHidden &&
      musicVolume > 0 &&
      audioCtx !== null &&
      musicGain !== null &&
      readContextState(audioCtx) === "running";

    if (!shouldPlay) {
      stopLoopScheduler();
      syncBusGains(0.04);
      return;
    }

    if (activeLoopTrack !== desiredTrack || schedulerTimer === null) {
      stopLoopScheduler();
      activeLoopTrack = desiredTrack;
      stepIndex = 0;
      nextStepTime = (audioCtx?.currentTime ?? 0) + 0.02;
      syncBusGains(0.08);
      schedulePendingLoopSteps();
      schedulerTimer = setInterval(schedulePendingLoopSteps, SCHEDULER_INTERVAL_MS);
    } else {
      syncBusGains(0.04);
    }
  }

  function emitStateIfChanged(): void {
    if (disposed || !audioCtx) return;
    const nextState = readContextState(audioCtx);
    if (nextState !== lastNotifiedState) {
      lastNotifiedState = nextState;
      notifyStateListeners(nextState);
    }
    syncMusicPlayback();
  }

  const handleStateChange = (): void => {
    if (disposed || !audioCtx) return;
    try {
      const nextState = readContextState(audioCtx);
      lastNotifiedState = nextState;
      notifyStateListeners(nextState);
      syncMusicPlayback();
    } catch {
      // benign-catch: ignore statechange handler errors so audio lifecycle stays resilient
    }
  };

  const handleVisibilityChange = (): void => {
    if (disposed) return;
    pageHidden = typeof document !== "undefined" && document.visibilityState === "hidden";
    if (pageHidden) {
      clearDuckingTimer();
      stopLoopScheduler();
      syncBusGains(0.015);
    } else {
      if (audioCtx) {
        const state = readContextState(audioCtx);
        if (state === "suspended" || state === "interrupted") {
          const prevNotified = lastNotifiedState;
          resumeIfSuspended(audioCtx);
          if (lastNotifiedState === prevNotified) {
            const nextState = readContextState(audioCtx);
            lastNotifiedState = nextState;
            notifyStateListeners(nextState);
          }
          return;
        }
      }
      syncMusicPlayback();
    }
  };

  if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
    document.addEventListener("visibilitychange", handleVisibilityChange);
  }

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

  function disconnectBusNodes(): void {
    for (const node of [musicGain, sfxGain, masterGain]) {
      if (!node) continue;
      try {
        if (typeof node.disconnect === "function") {
          node.disconnect();
        }
      } catch {
        // benign-catch: ignore disconnect errors during teardown
      }
    }
    musicGain = null;
    sfxGain = null;
    masterGain = null;
  }

  function attachContext(ctx: AudioContext): AudioContext | null {
    try {
      audioCtx = ctx;
      masterGain = audioCtx.createGain();
      sfxGain = audioCtx.createGain();
      musicGain = audioCtx.createGain();

      masterGain.connect(audioCtx.destination);
      sfxGain.connect(masterGain);
      musicGain.connect(masterGain);

      const now = audioCtx.currentTime;
      masterGain.gain.setValueAtTime(muted ? 0 : 1, now);
      sfxGain.gain.setValueAtTime(sfxVolume, now);
      musicGain.gain.setValueAtTime(0, now);

      lastNotifiedState = readContextState(audioCtx);
      attachStateChangeListener(audioCtx);
      return audioCtx;
    } catch {
      // benign-catch: Web Audio API may be blocked or unavailable
      detachStateChangeListener(ctx);
      disconnectBusNodes();
      audioCtx = null;
      return null;
    }
  }

  function ensureContext(): AudioContext | null {
    if (disposed) return null;
    if (audioCtx && audioCtx.state !== "closed") {
      return audioCtx;
    }
    if (audioCtx) {
      detachStateChangeListener(audioCtx);
      disconnectBusNodes();
      audioCtx = null;
    }
    const Ctor = resolveAudioContextCtor();
    if (!Ctor) return null;
    try {
      return attachContext(new Ctor());
    } catch {
      // benign-catch: Web Audio API may be blocked or unavailable
      disconnectBusNodes();
      audioCtx = null;
      return null;
    }
  }

  if (options?.audioContext && readContextState(options.audioContext) !== "closed") {
    attachContext(options.audioContext);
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
    } else if (state === "running") {
      syncMusicPlayback();
    }
  }

  return {
    isMuted(): boolean {
      return muted;
    },

    setMuted(value: boolean): void {
      muted = Boolean(value);
      writePersistedMute(muted);
      syncMusicPlayback();
    },

    toggleMuted(): boolean {
      muted = !muted;
      writePersistedMute(muted);
      syncMusicPlayback();
      return muted;
    },

    getSfxVolume(): number {
      return sfxVolume;
    },

    setSfxVolume(volume: number): void {
      sfxVolume = clampAudioVolume(volume, sfxVolume);
      writePersistedVolume(AUDIO_SFX_VOLUME_STORAGE_KEY, sfxVolume);
      syncBusGains(0.02);
    },

    getMusicVolume(): number {
      return musicVolume;
    },

    setMusicVolume(volume: number): void {
      musicVolume = clampAudioVolume(volume, musicVolume);
      writePersistedVolume(AUDIO_MUSIC_VOLUME_STORAGE_KEY, musicVolume);
      syncMusicPlayback();
    },

    setMusicTrack(track: MusicTrack): void {
      if (disposed) return;
      desiredTrack = track;
      // Autoplay compliance: never instantiate or resume AudioContext here.
      // Music starts automatically once unlock() brings AudioContext to "running".
      syncMusicPlayback();
    },

    stopMusic(): void {
      desiredTrack = null;
      clearDuckingTimer();
      stopLoopScheduler();
      syncBusGains(0.04);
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
      if (disposed || muted || sfxVolume <= 0) return;
      const ctx = ensureContext();
      if (!ctx || !sfxGain) return;

      try {
        resumeIfSuspended(ctx);
        if (cue === "timer_urgent" || cue === "reveal_step") {
          triggerMusicDucking();
        }
        const notes = buildCueNotes(cue, options);
        const baseTime = ctx.currentTime;
        for (const note of notes) {
          scheduleNote(ctx, sfxGain, baseTime, note);
        }
      } catch {
        // benign-catch: never let audio synthesis errors disrupt gameplay
      }
    },

    dispose(): void {
      if (disposed) return;
      disposed = true;
      desiredTrack = null;
      clearDuckingTimer();
      stopLoopScheduler();
      stateListeners.clear();
      if (typeof document !== "undefined" && typeof document.removeEventListener === "function") {
        document.removeEventListener("visibilitychange", handleVisibilityChange);
      }
      if (audioCtx) {
        const ctx = audioCtx;
        audioCtx = null;
        detachStateChangeListener(ctx);
        disconnectBusNodes();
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
