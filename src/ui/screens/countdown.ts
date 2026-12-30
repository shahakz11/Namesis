/**
 * Pre-Round Countdown Screen (`room.phase === "countdown"`).
 *
 * Full-focus 3-2-1 countdown with Round badge and bold Constraint Card preview
 * so everyone reads the rule before the input clock starts.
 */

import { Sparkles, Zap } from "lucide";
import { getConstraintById } from "@/engine";
import { registerHeCatalog, t } from "@/i18n";
import { deferredHeCatalog } from "@/i18n/deferredHe";
import {
  DEFAULT_COUNTRY_CODE,
  type RoomState,
  resolveRoundMultiplier,
  type UiLocale,
} from "@/types";
import { applyUiLocaleAttributes } from "../bidi";
import { el, icon } from "../dom";

registerHeCatalog(deferredHeCatalog);

export interface CountdownOptions {
  locale?: UiLocale;
  dailyChallenge?: boolean;
}

export interface CountdownView {
  element: HTMLElement;
  updateSeconds: (seconds: number) => void;
}

export function createCountdownScreen(
  room: RoomState,
  initialSeconds: number,
  options: CountdownOptions = {},
): CountdownView {
  const country = room.settings.country ?? DEFAULT_COUNTRY_CODE;
  const constraint = getConstraintById(room.constraint, country, options.locale);
  const isDoublePoints =
    resolveRoundMultiplier(room, { dailyChallenge: options.dailyChallenge }) > 1;
  let lastDisplayedSec = Math.max(1, initialSeconds);

  const numberEl = el("div", {
    id: "countdown-number",
    className:
      "countdown-pop text-8xl sm:text-9xl font-black brand-wordmark leading-none select-none",
    text: String(lastDisplayedSec),
    attrs: {
      "aria-live": "polite",
      "aria-atomic": "true",
    },
  });

  const constraintCard = el(
    "section",
    {
      className: "glass-card-highlight w-full max-w-lg rounded-3xl p-6 text-center space-y-2.5",
    },
    el(
      "div",
      {
        className:
          "inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-amber-400/15 border border-amber-400/35 text-amber-300 text-xs font-bold",
      },
      icon(Sparkles, "w-3.5 h-3.5"),
      el("span", { text: t("countdown.upcomingConstraint") }),
    ),
    applyUiLocaleAttributes(
      el("h1", {
        className: "text-2xl sm:text-3xl font-black text-white",
        text: constraint.label,
      }),
      options.locale,
    ),
    applyUiLocaleAttributes(
      el("p", {
        className: "text-base text-slate-200",
        text: constraint.description,
      }),
      options.locale,
    ),
  );

  const main = el(
    "div",
    {
      className:
        "relative z-10 flex-1 w-full max-w-2xl mx-auto px-4 py-8 flex flex-col items-center justify-center gap-7 text-center",
    },
    el(
      "div",
      { className: "flex items-center justify-center gap-2 flex-wrap" },
      el("div", {
        className: "px-4 py-1.5 rounded-full glass-pill text-sm font-black text-indigo-200",
        text: t("countdown.roundOf", { round: room.round, roundsCount: room.settings.roundsCount }),
      }),
      isDoublePoints
        ? el(
            "div",
            {
              id: "countdown-double-points-pill",
              className:
                "inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-full bg-amber-400 text-slate-950 text-xs sm:text-sm font-black shadow-[0_0_20px_rgba(245,158,11,0.45)]",
              dataset: { doublePoints: "true" },
            },
            icon(Zap, "w-3.5 h-3.5 shrink-0"),
            el(
              "span",
              {},
              t("countdown.finalRoundDoublePrefix"),
              el("bdi", { attrs: { dir: "ltr" }, text: "2×" }),
              t("countdown.finalRoundDoubleSuffix"),
            ),
          )
        : null,
    ),
    el(
      "div",
      { className: "space-y-2" },
      el("p", {
        className: "text-sm font-bold text-slate-300",
        text: t("countdown.getReady"),
      }),
      numberEl,
    ),
    constraintCard,
  );

  const updateSeconds = (seconds: number): void => {
    const clamped = Math.max(1, seconds);
    if (clamped === lastDisplayedSec) return;
    lastDisplayedSec = clamped;
    numberEl.textContent = String(clamped);
    // Restart pop animation cleanly without replacing the node
    numberEl.classList.remove("countdown-pop");
    void numberEl.offsetWidth;
    numberEl.classList.add("countdown-pop");
  };

  return {
    element: main,
    updateSeconds,
  };
}
