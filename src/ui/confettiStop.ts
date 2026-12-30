/**
 * Lightweight confetti cancellation bridge so the entry shell (`app.ts`) can stop
 * active confetti without pulling `confetti.ts` into the initial landing bundle.
 */

let activeStopConfetti: (() => void) | null = null;

export function registerConfettiStopper(stopper: () => void): void {
  activeStopConfetti = stopper;
}

export function stopActiveConfetti(): void {
  activeStopConfetti?.();
}
