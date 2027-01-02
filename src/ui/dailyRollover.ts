/**
 * Shared midnight rollover-aware Daily Challenge countdown controller.
 *
 * Compares `getDailyDateKey(undefined, country)` against the rendered `renderedDateKey`
 * on every 1-second interval tick AND whenever the document resumes visibility
 * (`visibilitychange`). When rollover is detected, stops ticking immediately (never
 * wrapping to `23:59:59`), removes the visibility listener, and invokes `onRollover` once.
 */

import {
  formatDailyCountdown,
  getDailyDateKey,
  getMsUntilNextDailyReset,
} from "@/engine/dailyDate";
import { type CountryCode, DEFAULT_COUNTRY_CODE } from "@/types";

interface DailyRolloverControllerOptions {
  renderedDateKey: string;
  country?: CountryCode;
  onTick: (formattedCountdown: string, remainingMs: number) => void;
  onRollover: (nextDateKey: string) => void;
  intervalMs?: number;
}

export interface DailyRolloverController {
  dispose: () => void;
}

export function createDailyRolloverController(
  options: DailyRolloverControllerOptions,
): DailyRolloverController {
  const {
    renderedDateKey,
    country = DEFAULT_COUNTRY_CODE,
    onTick,
    onRollover,
    intervalMs = 1_000,
  } = options;

  let stopped = false;
  let intervalId: number | null = null;
  let visibilityAttached = false;
  const hasWindow = typeof window !== "undefined";
  const hasDocument = typeof document !== "undefined";
  const isHidden = (): boolean => hasDocument && document.visibilityState === "hidden";

  const stopInterval = (): void => {
    if (intervalId !== null && hasWindow) {
      window.clearInterval(intervalId);
      intervalId = null;
    }
  };

  const startInterval = (): void => {
    if (!stopped && intervalId === null && hasWindow && !isHidden()) {
      intervalId = window.setInterval(evaluate, intervalMs);
    }
  };

  const cleanup = (): void => {
    stopInterval();
    if (visibilityAttached && hasDocument) {
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      visibilityAttached = false;
    }
  };

  const evaluate = (): void => {
    if (stopped) return;
    const currentDateKey = getDailyDateKey(undefined, country);
    if (currentDateKey !== renderedDateKey) {
      stopped = true;
      cleanup();
      onRollover(currentDateKey);
      return;
    }
    const remainingMs = getMsUntilNextDailyReset(undefined, country);
    onTick(formatDailyCountdown(remainingMs), remainingMs);
  };

  function handleVisibilityChange(): void {
    if (stopped) return;
    if (isHidden()) {
      stopInterval();
      return;
    }
    evaluate();
    startInterval();
  }

  startInterval();
  if (hasDocument) {
    document.addEventListener("visibilitychange", handleVisibilityChange);
    visibilityAttached = true;
  }

  return {
    dispose: () => {
      if (stopped) return;
      stopped = true;
      cleanup();
    },
  };
}
