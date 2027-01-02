/**
 * URL query-parameter sync helpers, document title formatter, and shared
 * seat-claim timeout constant for the Namesis UI shell.
 */

import { validateDailyDateKey } from "@/engine/dailyDate";
import { t } from "@/i18n";
import {
  extractCountryFromUrl,
  extractDailyChallengeFromUrl,
  extractLaunchModeFromUrl,
  extractRoomCodeFromUrl,
} from "@/network/url";
import type { DailyChallengeDeepLink } from "@/types";
import { type AppScreen, type GameCountry, isValidGameCountry, type RoundPhase } from "@/types";
import { isValidRoomCode } from "@/typesValidators";

export const SEAT_CLAIM_TIMEOUT_MS = 10_000;

interface DocumentTitleOptions {
  screen: AppScreen;
  phase?: RoundPhase | null;
  round?: number;
  roundsCount?: number;
  isSoloSession?: boolean;
}

/**
 * Formats a descriptive localized document title for the active screen and round phase
 * (WCAG 2.2 SC 2.4.2, Sufficient Technique G88 & Advisory Technique G127).
 * Places the active phase before the `Namesis` suffix so truncated tabs and
 * screen readers announce the current view first.
 */
export function formatDocumentTitle(options: DocumentTitleOptions): string {
  const { screen, phase, isSoloSession = false } = options;
  if (screen === "home" || !phase) {
    return t("title.home");
  }

  const suffix = t("title.suffix");
  const round =
    typeof options.round === "number" && Number.isFinite(options.round) && options.round > 0
      ? Math.floor(options.round)
      : 0;
  const roundsCount =
    typeof options.roundsCount === "number" &&
    Number.isFinite(options.roundsCount) &&
    options.roundsCount > 0
      ? Math.floor(options.roundsCount)
      : 0;
  const roundLabel =
    round > 0
      ? roundsCount > 0
        ? t("title.roundOf", { round, roundsCount })
        : t("title.round", { round })
      : "";

  switch (phase) {
    case "lobby":
      return `${isSoloSession ? t("title.soloLobby") : t("title.lobby")} — ${suffix}`;
    case "countdown":
      return roundLabel
        ? `${t("title.countdown")} • ${roundLabel} — ${suffix}`
        : `${t("title.countdown")} — ${suffix}`;
    case "input":
    case "finalizing":
      return roundLabel ? `${roundLabel} — ${suffix}` : `${t("title.chooseName")} — ${suffix}`;
    case "results":
      return roundLabel
        ? `${t("title.resultsWithRound", { roundLabel })} — ${suffix}`
        : `${t("title.results")} — ${suffix}`;
    case "podium":
      return `${t("title.podium")} — ${suffix}`;
  }
}

export function syncDocumentTitle(options: DocumentTitleOptions): void {
  if (typeof document === "undefined") return;
  const nextTitle = formatDocumentTitle(options);
  if (document.title !== nextTitle) {
    document.title = nextTitle;
  }
}

function mutateUrlSearchParams(mutate: (params: URLSearchParams) => boolean): void {
  try {
    const url = new URL(window.location.href);
    if (!mutate(url.searchParams)) {
      return;
    }
    window.history.replaceState(
      window.history.state,
      "",
      `${url.pathname}${url.search}${url.hash}`,
    );
  } catch {
    // benign-catch: ignore history API restrictions
  }
}

export function updateUrlRoomParam(roomCode: string | null): void {
  mutateUrlSearchParams((params) => {
    if (roomCode && isValidRoomCode(roomCode)) {
      params.set("room", roomCode);
    } else {
      params.delete("room");
    }
    return true;
  });
}

export function updateUrlCountryParam(country: GameCountry | null): void {
  mutateUrlSearchParams((params) => {
    if (country && isValidGameCountry(country)) {
      params.set("country", country);
    } else {
      params.delete("country");
    }
    return true;
  });
}

function clearUrlParams(keys: readonly string[]): void {
  mutateUrlSearchParams((params) => {
    if (!keys.some((key) => params.has(key))) {
      return false;
    }
    for (const key of keys) {
      params.delete(key);
    }
    return true;
  });
}

export function clearUrlDailyParams(): void {
  clearUrlParams(["daily", "c", "target", "by"]);
}

export function clearUrlPresetParams(): void {
  clearUrlParams(["preset", "c", "n"]);
}

export function clearUrlSoloChallengeParams(): void {
  clearUrlParams(["solo", "c", "r", "m", "target", "t", "x", "by"]);
}

export function clearUrlModeParam(): void {
  clearUrlParams(["mode"]);
}

interface InitialUrlDeepLinks {
  urlRoomCode: string;
  initialDailyChallenge: DailyChallengeDeepLink | null;
  rejectedInitialDailyDateStatus: "pre_launch" | "future" | null;
  hasPresetQuery: boolean;
  hasSoloQuery: boolean;
  urlLaunchMode: "solo" | "daily" | null;
  urlCountry: GameCountry | null;
  hasAnyDeepLink: boolean;
}

export function parseInitialUrlDeepLinks(rawInitialSearch: string): InitialUrlDeepLinks {
  const urlRoomCode = extractRoomCodeFromUrl(rawInitialSearch) ?? "";
  const rawInitialDailyChallenge: DailyChallengeDeepLink | null = urlRoomCode
    ? null
    : extractDailyChallengeFromUrl(rawInitialSearch);
  const initialDailyDateStatus = rawInitialDailyChallenge
    ? validateDailyDateKey(
        rawInitialDailyChallenge.dateKey,
        undefined,
        rawInitialDailyChallenge.country,
      )
    : null;
  const initialDailyChallenge =
    initialDailyDateStatus === "valid" ? rawInitialDailyChallenge : null;
  const rejectedInitialDailyDateStatus: "pre_launch" | "future" | null =
    initialDailyDateStatus === "pre_launch" || initialDailyDateStatus === "future"
      ? initialDailyDateStatus
      : null;
  const noPriorDeepLink = !urlRoomCode && !initialDailyChallenge;
  const hasPresetQuery = noPriorDeepLink && /[?&]preset=/.test(rawInitialSearch);
  const hasSoloQuery =
    noPriorDeepLink &&
    !rejectedInitialDailyDateStatus &&
    !hasPresetQuery &&
    /[?&]solo=/.test(rawInitialSearch);
  const urlLaunchMode =
    !noPriorDeepLink || hasPresetQuery || hasSoloQuery
      ? null
      : extractLaunchModeFromUrl(rawInitialSearch);
  const urlCountry =
    rejectedInitialDailyDateStatus || hasSoloQuery ? null : extractCountryFromUrl(rawInitialSearch);
  const searchParams = new URLSearchParams(rawInitialSearch);
  const hasAnyDeepLink =
    Boolean(urlRoomCode) ||
    Boolean(initialDailyChallenge) ||
    Boolean(rejectedInitialDailyDateStatus) ||
    hasPresetQuery ||
    hasSoloQuery ||
    Boolean(urlLaunchMode) ||
    searchParams.has("room") ||
    searchParams.has("daily") ||
    searchParams.has("preset") ||
    searchParams.has("solo") ||
    searchParams.has("mode");
  return {
    urlRoomCode,
    initialDailyChallenge,
    rejectedInitialDailyDateStatus,
    hasPresetQuery,
    hasSoloQuery,
    urlLaunchMode,
    urlCountry,
    hasAnyDeepLink,
  };
}
