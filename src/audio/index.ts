/**
 * Web Audio & Sound Effects module contract (Wave 2 implementation target).
 *
 * Synthesizes all 9 cues defined in docs/GAME_SPEC.md §7.6 using Web Audio API
 * (zero external audio files), honors browser autoplay policies via `unlock()`,
 * and persists mute state in `localStorage` under `namesis_muted`.
 */

import type { AudioCue } from "@/types";

export const AUDIO_MODULE_READY = true;

export const AUDIO_MUTE_STORAGE_KEY = "namesis_muted";

export interface PlayCueOptions {
  /** Used by `reveal_step` to step pitch upward per revealed card */
  stepIndex?: number;
}

export interface SoundController {
  isMuted(): boolean;
  setMuted(muted: boolean): void;
  toggleMuted(): boolean;
  /** Lazily creates and resumes AudioContext inside a user gesture */
  unlock(): void;
  play(cue: AudioCue, options?: PlayCueOptions): void;
  dispose(): void;
}

export function createSoundController(): SoundController {
  let muted = false;
  return {
    isMuted: () => muted,
    setMuted(value: boolean) {
      muted = value;
    },
    toggleMuted() {
      muted = !muted;
      return muted;
    },
    unlock() {
      // Implemented in Wave 2
    },
    play(_cue: AudioCue, _options?: PlayCueOptions) {
      // Implemented in Wave 2
    },
    dispose() {
      // Implemented in Wave 2
    },
  };
}
