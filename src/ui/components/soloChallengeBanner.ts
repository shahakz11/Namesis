/**
 * Solo Challenge Invitation Banner component for the Home screen.
 *
 * Lazily loaded only when the user arrives via a validated `?solo=...` deep link,
 * keeping the standard Home landing bundle lean.
 */

import { Clock, Play, Sparkles, X, Zap } from "lucide";
import type { SoloChallengeConstraintMode } from "@/engine/soloSeedFormat";
import { type TranslationKey, t } from "@/i18n";
import {
  DEFAULT_GAME_SETTINGS,
  resolveRoundDurationSec,
  type SoloChallengeDeepLink,
} from "@/types";

export { extractSoloChallengeFromUrl } from "@/network/soloChallengeUrl";

import { el, formatNumber, icon } from "../dom";

interface SoloChallengeBannerOptions {
  challenge: SoloChallengeDeepLink;
  onAccept: (challenge: SoloChallengeDeepLink) => void;
  onDismiss: (bannerEl: HTMLElement) => void;
}

function getConstraintModeLabelKey(mode: SoloChallengeConstraintMode): TranslationKey {
  switch (mode) {
    case "spicy":
      return "soloBanner.modeSpicy";
    case "none":
      return "soloBanner.modeNone";
    default:
      return "soloBanner.modeClassic";
  }
}

export function createSoloChallengeBanner(options: SoloChallengeBannerOptions): HTMLElement {
  const { challenge, onAccept, onDismiss } = options;

  const challengeHeadingChildren: Array<Node | string> = challenge.challengerName
    ? [
        t("soloBanner.headingPrefix"),
        t("soloBanner.fromConnector"),
        el("bdi", { text: challenge.challengerName }),
      ]
    : [t("soloBanner.invitedHeading")];

  const acceptChallengeBtn = el(
    "button",
    {
      id: "btn-accept-solo-challenge",
      className:
        "w-full min-h-[48px] rounded-2xl btn-daily-glow text-slate-950 font-black text-sm sm:text-base px-5 inline-flex items-center justify-center gap-2",
      attrs: { type: "button" },
      on: {
        click: () => {
          onAccept(challenge);
        },
      },
    },
    icon(Play, "w-4 h-4 shrink-0"),
    el("span", { text: t("soloBanner.acceptBtn") }),
  );

  let bannerEl!: HTMLElement;
  const dismissChallengeBtn = el(
    "button",
    {
      id: "btn-dismiss-solo-challenge",
      className:
        "w-8 h-8 rounded-full bg-white/10 hover:bg-white/20 text-slate-300 hover:text-white flex items-center justify-center transition-colors shrink-0",
      attrs: { type: "button", "aria-label": t("dailyBanner.dismissAria") },
      on: {
        click: () => {
          onDismiss(bannerEl);
        },
      },
    },
    icon(X, "w-4 h-4"),
  );

  const modeLabel = t(getConstraintModeLabelKey(challenge.constraintMode));
  const effectiveDurationSec = resolveRoundDurationSec(challenge.roundDurationSec ?? 30, {
    soloMode: true,
    dailyChallenge: false,
  });
  const effectiveFinalRoundMultiplier =
    challenge.finalRoundMultiplier ?? DEFAULT_GAME_SETTINGS.finalRoundMultiplier;

  const timerBadge = el(
    "span",
    {
      id: "home-solo-challenge-timer-badge",
      className:
        "inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[11px] font-bold bg-slate-800/80 border border-slate-600/60 text-slate-200 tabular-nums",
    },
    icon(Clock, "w-3 h-3 shrink-0 text-amber-300"),
    el("span", {
      text:
        effectiveDurationSec === 0
          ? t("soloBanner.timerUntimed")
          : t("soloBanner.timerSeconds", { sec: effectiveDurationSec }),
    }),
  );

  const multiplierBadge = el(
    "span",
    {
      id: "home-solo-challenge-multiplier-badge",
      className: effectiveFinalRoundMultiplier
        ? "inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[11px] font-bold bg-amber-400/15 border border-amber-400/35 text-amber-200"
        : "inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[11px] font-bold bg-slate-800/80 border border-slate-600/60 text-slate-200",
    },
    icon(
      Sparkles,
      effectiveFinalRoundMultiplier
        ? "w-3 h-3 shrink-0 text-amber-300"
        : "w-3 h-3 shrink-0 text-slate-300",
    ),
    effectiveFinalRoundMultiplier
      ? el(
          "span",
          {},
          t("soloBanner.finalMultiplierOnPrefix"),
          el("bdi", { className: "tabular-nums", attrs: { dir: "ltr" }, text: "2×" }),
        )
      : el("span", { text: t("soloBanner.finalMultiplierOff") }),
  );

  bannerEl = el(
    "section",
    {
      id: "home-solo-challenge-banner",
      className:
        "glass-card-daily rounded-3xl p-4 sm:p-5 flex flex-col gap-3.5 border-amber-400/60 shadow-[0_0_25px_rgba(245,158,11,0.14)]",
      attrs: {
        "aria-label": challenge.challengerName
          ? t("soloBanner.ariaFrom", {
              name: challenge.challengerName,
              score: formatNumber(challenge.targetScore),
            })
          : t("soloBanner.ariaInvited", { score: formatNumber(challenge.targetScore) }),
      },
      dataset: {
        soloSeed: challenge.seed,
        soloCountry: challenge.country,
        soloRoundsCount: String(challenge.roundsCount),
        soloConstraintMode: challenge.constraintMode,
        soloTargetScore: String(challenge.targetScore),
        soloRoundDurationSec: String(effectiveDurationSec),
        soloFinalRoundMultiplier: String(effectiveFinalRoundMultiplier),
      },
    },
    el(
      "div",
      { className: "flex items-center justify-between gap-2" },
      el(
        "div",
        { className: "flex items-center gap-2.5 min-w-0" },
        el(
          "span",
          {
            className:
              "w-10 h-10 rounded-xl bg-amber-500/20 border border-amber-400/35 text-amber-400 flex items-center justify-center shrink-0",
            attrs: { "aria-hidden": "true" },
          },
          icon(Zap, "w-5 h-5"),
        ),
        el(
          "h2",
          {
            id: "home-solo-challenge-heading",
            className: "text-base sm:text-lg font-extrabold text-white leading-snug break-words",
          },
          ...challengeHeadingChildren,
        ),
      ),
      dismissChallengeBtn,
    ),
    el(
      "div",
      {
        className:
          "rounded-2xl bg-slate-950/60 border border-amber-400/20 py-3 px-4 text-center space-y-1",
      },
      el("p", {
        id: "home-solo-challenge-target",
        className: "text-amber-300 font-extrabold text-base tabular-nums",
        text: t("dailyBanner.targetScore", { score: formatNumber(challenge.targetScore) }),
      }),
      el(
        "p",
        {
          id: "home-solo-challenge-subtitle",
          className:
            "text-slate-300 text-xs flex flex-wrap items-center justify-center gap-x-1.5 gap-y-0.5",
        },
        el("span", {
          text: t("soloBanner.subtitle", {
            rounds: challenge.roundsCount,
            mode: modeLabel,
          }),
        }),
        el("bdi", {
          id: "home-solo-challenge-seed",
          className: "font-mono text-amber-200/90",
          attrs: { dir: "ltr" },
          text: `#${challenge.seed}`,
        }),
      ),
      el(
        "div",
        {
          id: "home-solo-challenge-rules",
          className: "pt-1.5 flex flex-wrap items-center justify-center gap-1.5",
        },
        timerBadge,
        multiplierBadge,
      ),
    ),
    acceptChallengeBtn,
  );

  return bannerEl;
}
