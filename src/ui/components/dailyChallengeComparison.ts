/**
 * Head-to-head Daily Challenge score comparison card used on the Podium screen
 * and in the Daily Summary modal when playing or viewing a friend-shared challenge.
 */

import { Equal, Flame, Trophy } from "lucide";
import { registerHeCatalog, t } from "@/i18n";
import { deferredHeCatalog } from "@/i18n/deferredHe";
import { el, formatNumber, icon } from "../dom";

registerHeCatalog(deferredHeCatalog);

export interface DailyChallengeComparisonOptions {
  playerScore: number;
  targetScore: number;
  challengerName?: string;
  id?: string;
}

export type DailyChallengeOutcome = "win" | "tie" | "loss";

export function evaluateDailyChallengeOutcome(
  playerScore: number,
  targetScore: number,
): { outcome: DailyChallengeOutcome; delta: number } {
  const delta = Math.round(playerScore) - Math.round(targetScore);
  if (delta > 0) return { outcome: "win", delta };
  if (delta === 0) return { outcome: "tie", delta: 0 };
  return { outcome: "loss", delta };
}

export function createDailyChallengeComparisonCard(
  options: DailyChallengeComparisonOptions,
): HTMLElement {
  const { playerScore, targetScore, challengerName, id = "daily-challenge-comparison" } = options;
  const { outcome, delta } = evaluateDailyChallengeOutcome(playerScore, targetScore);
  const absDelta = Math.abs(delta);
  const formattedPlayer = formatNumber(playerScore);
  const formattedTarget = formatNumber(targetScore);
  const formattedDelta = formatNumber(absDelta);

  const tone =
    outcome === "win"
      ? {
          cardClass: "border-emerald-400/45 bg-emerald-500/12",
          badgeClass: "bg-emerald-500/20 border-emerald-400/40 text-emerald-200",
          headlineClass: "text-emerald-200",
          deltaClass: "text-emerald-300",
          iconNode: Trophy,
        }
      : outcome === "tie"
        ? {
            cardClass: "border-amber-400/45 bg-amber-500/12",
            badgeClass: "bg-amber-500/20 border-amber-400/40 text-amber-200",
            headlineClass: "text-amber-200",
            deltaClass: "text-amber-300",
            iconNode: Equal,
          }
        : {
            cardClass: "border-rose-400/40 bg-rose-500/10",
            badgeClass: "bg-rose-500/20 border-rose-400/35 text-rose-200",
            headlineClass: "text-rose-200",
            deltaClass: "text-rose-300",
            iconNode: Flame,
          };

  const headlineChildren: Array<Node | string> =
    outcome === "win"
      ? challengerName
        ? [
            t("dailyComp.winChallengerPrefix"),
            el("bdi", { text: challengerName }),
            t("dailyComp.winChallengerSuffix"),
          ]
        : [t("dailyComp.winHeadline")]
      : outcome === "tie"
        ? challengerName
          ? [
              t("dailyComp.tieChallengerPrefix"),
              el("bdi", { text: challengerName }),
              t("dailyComp.tieChallengerSuffix"),
            ]
          : [t("dailyComp.tieHeadline")]
        : challengerName
          ? [
              t("dailyComp.lossChallengerPrefix"),
              el("bdi", { text: challengerName }),
              t("dailyComp.lossChallengerSuffix"),
            ]
          : [t("dailyComp.lossHeadline")];

  const deltaText =
    outcome === "win"
      ? t("dailyComp.winDelta", { delta: formattedDelta })
      : outcome === "tie"
        ? t("dailyComp.tieDelta", { target: formattedTarget })
        : t("dailyComp.lossDelta", { delta: formattedDelta });

  const ariaLabel =
    outcome === "win"
      ? t("dailyComp.winAria", { delta: formattedDelta })
      : outcome === "tie"
        ? t("dailyComp.tieAria", { target: formattedTarget })
        : t("dailyComp.lossAria", { delta: formattedDelta });

  return el(
    "div",
    {
      id,
      className: `rounded-2xl border p-3.5 text-center space-y-2 ${tone.cardClass}`,
      attrs: { role: "region", "aria-label": ariaLabel },
      dataset: {
        challengeOutcome: outcome,
        challengeDelta: String(delta),
      },
    },
    el(
      "div",
      { className: "inline-flex items-center justify-center gap-2" },
      el(
        "span",
        {
          className: `w-7 h-7 rounded-lg border flex items-center justify-center shrink-0 ${tone.badgeClass}`,
          attrs: { "aria-hidden": "true" },
        },
        icon(tone.iconNode, "w-4 h-4"),
      ),
      el(
        "span",
        { className: `font-black text-sm sm:text-base ${tone.headlineClass}` },
        ...headlineChildren,
      ),
    ),
    el("p", {
      className: `text-sm font-extrabold tabular-nums ${tone.deltaClass}`,
      text: deltaText,
    }),
    el(
      "div",
      { className: "flex items-center justify-center gap-3 flex-wrap text-xs text-slate-300" },
      el("span", {
        className: "tabular-nums",
        text: t("dailyComp.yourScore", { score: formattedPlayer }),
      }),
      el("span", { className: "text-slate-600", text: "•" }),
      el(
        "span",
        { className: "tabular-nums" },
        ...(challengerName
          ? [
              t("dailyComp.challengerTargetPrefix"),
              el("bdi", { text: challengerName }),
              t("dailyComp.challengerTargetSuffix", { score: formattedTarget }),
            ]
          : [t("dailyComp.challengeTarget", { score: formattedTarget })]),
      ),
    ),
  );
}
