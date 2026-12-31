/**
 * Shared Web Audio `AudioContext` constructor resolver with Safari
 * `webkitAudioContext` fallback.
 *
 * Kept in a tiny zero-dependency leaf module so both the initial shell
 * bootstrapper (`src/ui/shell/lazySoundController.ts`) and the deferred
 * synthesizer chunk (`src/audio/index.ts`) share the exact same lookup
 * without pulling the synthesizer into the initial entry bundle.
 */

type AudioContextCtor = new () => AudioContext;

export function resolveAudioContextCtor(): AudioContextCtor | null {
  try {
    if (typeof globalThis === "undefined") return null;
    const scope = globalThis as typeof globalThis & {
      webkitAudioContext?: AudioContextCtor;
    };
    return scope.AudioContext ?? scope.webkitAudioContext ?? null;
  } catch {
    // benign-catch: Web Audio constructor lookup may be blocked in restricted environments
    return null;
  }
}
