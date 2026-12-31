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

export interface DailyRolloverControllerOptions {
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

  let disposed = false;
  let rolledOver = false;
  let intervalId: number | null = null;
  let visibilityAttached = false;

  const cleanup = (): void => {
    if (intervalId !== null && typeof window !== "undefined") {
      window.clearInterval(intervalId);
      intervalId = null;
    }
    if (visibilityAttached && typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      visibilityAttached = false;
    }
  };

  const evaluate = (): void => {
    if (disposed || rolledOver) return;
    const currentDateKey = getDailyDateKey(undefined, country);
    if (currentDateKey !== renderedDateKey) {
      rolledOver = true;
      cleanup();
      onRollover(currentDateKey);
      return;
    }
    const remainingMs = getMsUntilNextDailyReset(undefined, country);
    onTick(formatDailyCountdown(remainingMs), remainingMs);
  };

  function handleVisibilityChange(): void {
    if (typeof document !== "undefined" && document.visibilityState === "hidden") {
      return;
    }
    evaluate();
  }

  if (typeof window !== "undefined") {
    intervalId = window.setInterval(evaluate, intervalMs);
  }
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", handleVisibilityChange);
    visibilityAttached = true;
  }

  return {
    dispose: () => {
      if (disposed) return;
      disposed = true;
      cleanup();
    },
  };
}
