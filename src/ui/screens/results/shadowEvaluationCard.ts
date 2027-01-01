/**
 * Results screen spectator/non-playing shadow guess evaluation card.
 * Asynchronously loads the country name database and renders hypothetical
 * rank, points breakdown, duplicate notice, and rarity meter.
 */

import { Eye } from "lucide";
import type { getCountryMeta } from "@/data/countryMeta";
import type { CountryCalibration } from "@/engine/calibration";
import { loadNameDatabaseForCountry } from "@/engine/database";
import { evaluateShadowGuess, type ShadowGuessEvaluation } from "@/engine/shadowGuess";
import { formatLocalizedList, t } from "@/i18n";
import type { RoomState, RoundResult } from "@/types";
import { renderCanonicalizedName } from "../../bidi";
import {
  getNonValidStatusBadge,
  RARITY_TIER_META,
  renderStatusBadgeContent,
  type StatusBadge,
} from "../../components/roundBadges";
import { decorativeIcon, el, formatNumber, icon } from "../../dom";
import { loadShadowGuess } from "../../shadowGuessStore";

function formatShadowRankBadge(evaluation: ShadowGuessEvaluation): StatusBadge {
  if (evaluation.status === "valid" && evaluation.hypotheticalRank !== null) {
    if (evaluation.hypotheticalRank === 1) {
      return {
        text: t("results.shadowWouldRank1"),
        glyph: "🥇",
        iconPosition: "leading",
        className: "border-amber-400/60 bg-amber-400/20 text-amber-200",
      };
    }
    if (evaluation.hypotheticalRank === 2) {
      return {
        text: t("results.shadowWouldRank2"),
        glyph: "🥈",
        iconPosition: "leading",
        className: "border-slate-300/45 bg-slate-300/15 text-slate-100",
      };
    }
    if (evaluation.hypotheticalRank === 3) {
      return {
        text: t("results.shadowWouldRank3"),
        glyph: "🥉",
        iconPosition: "leading",
        className: "border-orange-400/45 bg-orange-500/15 text-orange-200",
      };
    }
    return {
      text: t("results.shadowWouldRankN", { rank: evaluation.hypotheticalRank }),
      className: "border-cyan-400/45 bg-cyan-500/15 text-cyan-200",
    };
  }
  return getNonValidStatusBadge(evaluation.status);
}

interface ShadowEvaluationCardOptions {
  room: RoomState;
  results: readonly RoundResult[];
  localPlayerId: string | null;
  isSkippedRound: boolean;
  countryMeta: ReturnType<typeof getCountryMeta>;
  calibration: CountryCalibration;
  roundMultiplier: 1 | 2;
}

interface ShadowEvaluationCardView {
  element: HTMLElement | null;
  dispose: () => void;
}

export function createShadowEvaluationCard(
  options: ShadowEvaluationCardOptions,
): ShadowEvaluationCardView {
  const {
    room,
    results,
    localPlayerId,
    isSkippedRound,
    countryMeta,
    calibration,
    roundMultiplier,
  } = options;
  const country = countryMeta.code;

  let disposed = false;

  const localHasOfficialResult =
    localPlayerId !== null && results.some((r) => r.playerId === localPlayerId);
  const savedShadowGuess =
    !localHasOfficialResult && !isSkippedRound ? loadShadowGuess(room.code, room.round) : null;

  const shadowResultsCard: HTMLElement | null = savedShadowGuess
    ? el(
        "section",
        {
          id: "shadow-results-card",
          className:
            "reveal-card glass-card rounded-2xl p-4 sm:p-5 space-y-2.5 border border-cyan-400/45 bg-gradient-to-b from-cyan-500/10 to-indigo-500/5 shadow-[0_0_24px_-8px_rgba(34,211,238,0.2)]",
          attrs: { "aria-hidden": "true" },
          dataset: { shadowResults: "true" },
        },
        el(
          "div",
          { className: "flex items-center gap-1.5" },
          el(
            "span",
            {
              className:
                "inline-flex items-center gap-1.5 px-3 py-0.5 rounded-full bg-cyan-500/15 border border-cyan-400/35 text-cyan-200 text-xs font-bold",
            },
            icon(Eye, "w-3.5 h-3.5 text-cyan-300 shrink-0"),
            el("span", { text: t("results.shadowBadge") }),
          ),
        ),
        el("p", {
          className: "text-sm font-medium text-slate-300",
          text: t("results.shadowEvaluating"),
        }),
      )
    : null;

  if (shadowResultsCard && savedShadowGuess) {
    const renderShadowEvaluation = (evaluation: ShadowGuessEvaluation): void => {
      const rankBadge = formatShadowRankBadge(evaluation);
      const tierMeta = evaluation.rarityTier ? RARITY_TIER_META[evaluation.rarityTier] : null;
      const nameDisplay = renderCanonicalizedName(
        evaluation.submittedName,
        evaluation.canonicalName,
        evaluation.status,
        country,
      );

      const shadowMultiplier = evaluation.multiplier ?? 1;
      const shadowPointsBreakdown =
        shadowMultiplier > 1
          ? evaluation.rarityBonus > 0
            ? el(
                "div",
                {
                  className: "text-[11px] font-bold text-violet-200 tabular-nums",
                  dataset: { multiplierBreakdown: "true" },
                },
                el(
                  "bdi",
                  { attrs: { dir: "ltr" } },
                  `(${evaluation.basePoints} + ${evaluation.rarityBonus} `,
                  decorativeIcon("💎"),
                  ") ",
                  el("span", {
                    className: "text-amber-300 font-black",
                    text: `× ${shadowMultiplier}`,
                  }),
                ),
              )
            : el(
                "div",
                {
                  className: "text-[11px] font-bold text-slate-300 tabular-nums",
                  dataset: { multiplierBreakdown: "true" },
                },
                el(
                  "bdi",
                  { attrs: { dir: "ltr" } },
                  `${evaluation.basePoints} `,
                  el("span", {
                    className: "text-amber-300 font-black",
                    text: `× ${shadowMultiplier}`,
                  }),
                ),
              )
          : evaluation.rarityBonus > 0
            ? el(
                "div",
                {
                  className: "text-[11px] font-bold text-violet-200 tabular-nums",
                  attrs: { dir: "ltr" },
                },
                `${evaluation.basePoints} + ${evaluation.rarityBonus} `,
                decorativeIcon("💎"),
              )
            : null;

      const pointsBlock =
        evaluation.points > 0
          ? el(
              "div",
              { className: "text-end shrink-0 space-y-0.5" },
              el("div", {
                className: `text-xl sm:text-2xl font-black tabular-nums ${
                  evaluation.hypotheticalRank === 1 ? "text-amber-300" : "text-cyan-300"
                }`,
                text: `+${evaluation.points}`,
                attrs: { dir: "ltr" },
                dataset: { shadowPoints: String(evaluation.points) },
              }),
              shadowPointsBreakdown,
              el("div", {
                className: "text-[11px] font-semibold text-slate-300",
                text: t("results.shadowHypotheticalPts"),
              }),
            )
          : el("div", {
              className: "text-xl font-black text-slate-400 shrink-0 tabular-nums",
              text: "0",
              attrs: { dir: "ltr" },
              dataset: { shadowPoints: "0" },
            });

      const duplicateNotice =
        evaluation.status === "duplicate" && evaluation.duplicateWithNicknames.length > 0
          ? el(
              "p",
              {
                id: "shadow-duplicate-notice",
                className:
                  "rounded-xl border border-pink-400/40 bg-pink-500/15 px-3 py-2 text-xs sm:text-sm font-bold text-pink-100",
              },
              decorativeIcon("💥"),
              " ",
              t("results.shadowDuplicateNotice", {
                names: formatLocalizedList(evaluation.duplicateWithNicknames),
              }),
            )
          : null;

      const rarityRow =
        evaluation.count > 0
          ? el(
              "div",
              { className: "space-y-1.5 pt-1", dataset: { shadowRarityRow: "true" } },
              el(
                "div",
                { className: "flex items-center justify-between gap-2 text-xs" },
                el("span", {
                  className: "font-semibold text-slate-200",
                  text: countryMeta.formatPeopleInCountry(formatNumber(evaluation.count)),
                }),
                tierMeta && evaluation.rarityTier
                  ? el(
                      "span",
                      {
                        className: `px-2 py-0.5 rounded-full border font-bold ${tierMeta.badgeClass}`,
                        dataset: { shadowRarityTier: evaluation.rarityTier },
                      },
                      renderStatusBadgeContent({
                        text: tierMeta.label,
                        glyph: tierMeta.glyph,
                        iconPosition: "trailing",
                      }),
                    )
                  : null,
              ),
              el(
                "div",
                { className: "w-full h-2 rounded-full bg-slate-950/90 overflow-hidden" },
                el("div", {
                  className: `rarity-bar-fill w-full h-full rounded-full ${tierMeta?.barClass ?? "bg-cyan-400"}`,
                  attrs: {
                    style: `transform: scaleX(${Math.max(8, Math.min(100, evaluation.rarityPct)) / 100})`,
                  },
                }),
              ),
            )
          : null;

      shadowResultsCard.dataset["shadowStatus"] = evaluation.status;
      if (evaluation.hypotheticalRank !== null) {
        shadowResultsCard.dataset["shadowRank"] = String(evaluation.hypotheticalRank);
      }

      const children: HTMLElement[] = [
        el(
          "div",
          { className: "flex items-start justify-between gap-3" },
          el(
            "div",
            { className: "min-w-0 space-y-1.5" },
            el(
              "div",
              { className: "flex items-center gap-1.5 flex-wrap" },
              el(
                "span",
                {
                  className:
                    "inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-cyan-500/15 border border-cyan-400/35 text-cyan-200 text-xs font-bold",
                },
                icon(Eye, "w-3.5 h-3.5 text-cyan-300 shrink-0"),
                el("span", { text: t("results.shadowBadge") }),
              ),
              el(
                "span",
                {
                  className: `px-2.5 py-0.5 rounded-full border text-xs font-black ${rankBadge.className}`,
                  dataset: { shadowRankBadge: "true" },
                },
                renderStatusBadgeContent(rankBadge),
              ),
            ),
            el(
              "div",
              {
                id: "shadow-results-name",
                className: "text-lg sm:text-xl font-black text-cyan-100 break-words",
              },
              nameDisplay,
            ),
          ),
          pointsBlock,
        ),
      ];
      if (duplicateNotice) children.push(duplicateNotice);
      if (rarityRow) children.push(rarityRow);
      children.push(
        el("p", {
          className: "text-[11px] font-medium text-slate-400",
          text: t("results.shadowLocalOnlyNote"),
        }),
      );
      shadowResultsCard.replaceChildren(...children);
    };

    void loadNameDatabaseForCountry(country)
      .then((db) =>
        evaluateShadowGuess(savedShadowGuess, room.constraint, results, db, calibration, {
          multiplier: roundMultiplier,
        }),
      )
      .then((evaluation) => {
        if (disposed) return;
        renderShadowEvaluation(evaluation);
      })
      .catch(() => {
        // benign-catch: shadow guess DB load failure handled via inline unavailable notice
        if (disposed) return;
        shadowResultsCard.replaceChildren(
          el(
            "span",
            {
              className:
                "inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-cyan-500/15 border border-cyan-400/35 text-cyan-200 text-xs font-bold",
            },
            icon(Eye, "w-3.5 h-3.5 text-cyan-300 shrink-0"),
            el("span", { text: t("results.shadowBadge") }),
          ),
          el("p", {
            className: "text-sm font-medium text-slate-300",
            text: t("results.shadowEvalUnavailable"),
          }),
        );
      });
  }

  return {
    element: shadowResultsCard,
    dispose: () => {
      disposed = true;
    },
  };
}
