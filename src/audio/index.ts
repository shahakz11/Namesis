/**
 * Web Audio & Sound Effects module boundary (Wave 2 implementation target).
 *
 * Planned responsibilities:
 * - Lazy Web Audio API context initialization honoring browser autoplay policies
 * - Synthesized sound cues for every AudioCue (tick, submit, reveal, rare_hit, duplicate, podium)
 * - Persistent mute state synced with GameSettings.soundEnabled
 */

import type { AudioCue } from "@/types";

export const AUDIO_MODULE_READY = true;

export interface SoundController {
  isMuted: () => boolean;
  setMuted: (muted: boolean) => void;
  play: (cue: AudioCue) => void;
}

export function createNoopSoundController(): SoundController {
  let muted = false;
  return {
    isMuted: () => muted,
    setMuted: (value: boolean) => {
      muted = value;
    },
    play: (_cue: AudioCue) => {
      // Implemented in Wave 2
    },
  };
}
