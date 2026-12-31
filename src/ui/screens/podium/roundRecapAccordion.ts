/**
 * Podium screen round-by-round history accordion (pure DOM builder).
 */

import { ChevronDown } from "lucide";
import { getCountryMeta } from "@/data/countryMeta";
import { getConstraintById } from "@/engine/constraints";
import { t } from "@/i18n";
import {
  type ConstraintId,
  DEFAULT_COUNTRY_CODE,
  type GameCountry,
  getOwnRecordValue,
  type RoomState,
  type RoundResult,
  type UiLocale,
} from "@/types";
import {
  applyCountryNameAttributes,
  applyUiLocaleAttributes,
  isolateCountryNameText,
  renderCanonicalizedName,
} from "../../bidi";
import {
  getNonValidStatusBadge,
  getRarityTierBadge,
  renderStatusBadgeContent,
  type StatusBadge,
} from "../../components/roundBadges";
import { decorativeIcon, el, formatNumber, icon } from "../../dom";

function getRecapStatusBadge(result: RoundResult): StatusBadge | null {
  if (result.status === "valid") {
    if (!result.rarityTier) return null;
    return getRarityTierBadge(result.rarityTier, {
      legendaryBorderClass: "border-violet-400/50",
    });
  }

  return getNonValidStatusBadge(result.status, {
    duplicate: {
      text: t("podium.duplicate"),
      glyph: "💥",
      iconPosition: "trailing",
      className: "border-rose-400/45 bg-rose-500/20 text-rose-200",
    },
  });
}

function formatRecapPopulation(count: number, country?: GameCountry, locale?: UiLocale): string {
  if (count <= 0) return "";
  const countryMeta = getCountryMeta(country, locale);
  if (count < 100) {
    return countryMeta.formatOnlyInCountry(formatNumber(count), locale);
  }
  return countryMeta.formatCountInCountry(formatNumber(count));
}

function buildRecapPlayerRow(
  result: RoundResult,
  isMe: boolean,
  country?: GameCountry,
  locale?: UiLocale,
): HTMLElement {
  const statusBadge = getRecapStatusBadge(result);
  const nameDisplay = renderCanonicalizedName(
    result.submittedName,
    result.canonicalName,
    result.status,
    country,
  );
  const populationText = formatRecapPopulation(result.count, country, locale);
  const pointsClass =
    result.points > 0
      ? result.rank === 1
        ? "text-amber-300"
        : "text-indigo-300"
      : "text-slate-400";

  return el(
    "li",
    {
      className: `flex flex-wrap sm:flex-nowrap items-center justify-between gap-2.5 rounded-xl bg-slate-900/75 border px-3.5 py-2.5 ${
        isMe ? "border-indigo-400/50" : "border-slate-800/80"
      }`,
      dataset: { recapPlayerId: result.playerId, recapStatus: result.status },
    },
    el(
      "div",
      { className: "flex flex-wrap items-center gap-x-3 gap-y-1 min-w-0 flex-1" },
      el(
        "span",
        { className: "font-bold text-sm text-white inline-flex items-center gap-1.5 shrink-0" },
        el("bdi", { text: result.nickname }),
        isMe
          ? el("span", {
              className:
                "px-1.5 py-0.5 rounded-full bg-indigo-500/25 text-indigo-200 text-[10px] font-bold",
              text: t("results.you"),
            })
          : null,
      ),
      result.status === "no_submission"
        ? el("span", { className: "text-sm font-semibold text-amber-200 break-words" }, nameDisplay)
        : applyCountryNameAttributes(
            el(
              "span",
              { className: "text-sm font-semibold text-amber-200 break-words" },
              nameDisplay,
            ),
            country,
          ),
      populationText
        ? el("span", {
            className: "text-xs text-slate-400",
            text: populationText,
          })
        : null,
    ),
    el(
      "div",
      { className: "flex items-center gap-2 shrink-0 ms-auto" },
      statusBadge
        ? el(
            "span",
            {
              className: `px-2.5 py-0.5 rounded-full border text-xs font-bold whitespace-nowrap ${statusBadge.className}`,
            },
            renderStatusBadgeContent(statusBadge),
          )
        : null,
      result.points > 0
        ? el(
            "span",
            {
              className: `text-sm font-black tabular-nums whitespace-nowrap ${pointsClass}`,
            },
            el("bdi", {
              attrs: { dir: "ltr" },
              text: `+${formatNumber(result.points)}`,
            }),
            t("podium.pointsSuffix"),
          )
        : el("span", {
            className: `text-sm font-black tabular-nums whitespace-nowrap ${pointsClass}`,
            text: t("podium.zeroPoints"),
          }),
    ),
  );
}

export function buildRoundRecapAccordion(
  room: RoomState,
  localPlayerId: string | null,
  locale?: UiLocale,
): HTMLElement | null {
  const roundNumberSet = new Set<number>();
  for (const key of Object.keys(room.roundResults)) {
    const num = Number(key);
    if (
      Number.isInteger(num) &&
      num >= 1 &&
      Array.isArray(
        getOwnRecordValue(room.roundResults as Record<string, RoundResult[]>, String(num)),
      )
    ) {
      roundNumberSet.add(num);
    }
  }
  if (Array.isArray(room.skippedRounds)) {
    for (const num of room.skippedRounds) {
      if (Number.isInteger(num) && num >= 1) {
        roundNumberSet.add(num);
      }
    }
  }
  const roundNumbers = Array.from(roundNumberSet).sort((a, b) => a - b);

  if (roundNumbers.length === 0) {
    return null;
  }

  const itemsContainer = el("div", {
    id: "podium-recap-list",
    className: "space-y-2.5",
  });

  const country = room.settings.country ?? DEFAULT_COUNTRY_CODE;

  for (const roundNum of roundNumbers) {
    const results =
      getOwnRecordValue(room.roundResults as Record<string, RoundResult[]>, String(roundNum)) ?? [];
    const constraintId = room.roundConstraints
      ? getOwnRecordValue(room.roundConstraints as Record<string, ConstraintId>, String(roundNum))
      : undefined;
    const constraintLabel = constraintId
      ? getConstraintById(constraintId, country, locale).label
      : t("podium.normalRound");

    const validResults = results.filter((r) => r.status === "valid");
    const winners = validResults.filter((r) => r.rank === 1);
    const rarestValid = validResults
      .filter((r) => r.count > 0)
      .reduce<RoundResult | null>((best, curr) => {
        if (!best || curr.count < best.count) return curr;
        return best;
      }, null);

    const duplicateGroups = new Set<string>();
    for (const res of results) {
      if (res.status === "duplicate") {
        duplicateGroups.add(res.canonicalName || res.submittedName || res.playerId);
      }
    }
    const collisionCount = duplicateGroups.size;

    const triggerId = `recap-round-trigger-${roundNum}`;
    const panelId = `recap-round-panel-${roundNum}`;

    const roundBadge = el("span", {
      className:
        "px-2.5 py-1 rounded-full bg-slate-800 border border-slate-700/80 text-slate-100 text-xs font-black shrink-0",
      text: t("podium.roundLabel", { round: roundNum }),
    });

    const constraintBadge = el("span", {
      className:
        "px-2.5 py-1 rounded-full bg-indigo-500/15 border border-indigo-400/30 text-indigo-200 text-xs font-bold",
      text: constraintLabel,
    });
    if (constraintId) {
      applyUiLocaleAttributes(constraintBadge, locale);
    }

    const isSkippedRound = Boolean(room.skippedRounds?.includes(roundNum));

    const winnerSummary = isSkippedRound
      ? el("span", {
          className:
            "px-2.5 py-0.5 rounded-full bg-amber-500/20 border border-amber-400/40 text-amber-200 text-xs font-bold whitespace-nowrap",
          text: t("podium.roundSkippedShort"),
          dataset: { recapSkipped: "true" },
        })
      : winners.length > 0
        ? el(
            "span",
            { className: "text-xs sm:text-sm text-slate-200" },
            winners.length === 1 ? t("podium.winnerSinglePrefix") : t("podium.winnerPluralPrefix"),
            el(
              "strong",
              {
                className: "font-black text-white",
              },
              ...winners.flatMap((winner, index) =>
                index > 0
                  ? [", ", el("bdi", { text: winner.nickname })]
                  : [el("bdi", { text: winner.nickname })],
              ),
            ),
          )
        : el("span", {
            className: "text-xs sm:text-sm text-slate-400",
            text: t("podium.noWinner"),
          });

    const rarestName =
      !isSkippedRound && rarestValid ? rarestValid.canonicalName || rarestValid.submittedName : "";
    const rarestChip = rarestName
      ? el(
          "span",
          {
            className: "text-xs sm:text-sm font-bold text-violet-300",
          },
          decorativeIcon("💎"),
          " ",
          isolateCountryNameText(rarestName, country),
        )
      : null;

    const collisionBadge =
      !isSkippedRound && collisionCount > 0
        ? el(
            "span",
            {
              className:
                "px-2.5 py-0.5 rounded-full bg-rose-500/20 border border-rose-400/40 text-rose-200 text-xs font-bold whitespace-nowrap",
              dataset: { recapCollision: String(collisionCount) },
            },
            decorativeIcon("💥"),
            " ",
            collisionCount === 1
              ? t("podium.telepathySingle")
              : t("podium.telepathyMany", { count: formatNumber(collisionCount) }),
          )
        : null;

    const chevron = el(
      "span",
      {
        className: "text-slate-400 transition-transform duration-200 shrink-0",
        attrs: { "aria-hidden": "true" },
      },
      icon(ChevronDown, "w-5 h-5"),
    );

    const panel = el(
      "div",
      {
        id: panelId,
        className: "px-3.5 pb-3.5 pt-2.5 border-t border-slate-700/60",
        attrs: {
          role: "region",
          "aria-labelledby": triggerId,
          hidden: true,
        },
      },
      isSkippedRound
        ? el(
            "div",
            {
              className:
                "rounded-xl border border-amber-400/45 bg-amber-500/15 px-4 py-3 text-center space-y-1",
              dataset: { recapSkippedNotice: String(roundNum) },
            },
            el("p", {
              className: "text-sm font-black text-amber-100",
              text: t("results.skippedTitle"),
            }),
            el("p", {
              className: "text-xs font-medium text-amber-200/85",
              text: t("podium.roundSkippedDesc"),
            }),
          )
        : results.length > 0
          ? el(
              "ul",
              { className: "space-y-2" },
              ...results.map((res) =>
                buildRecapPlayerRow(
                  res,
                  res.playerId === localPlayerId,
                  room.settings.country,
                  locale,
                ),
              ),
            )
          : el("p", {
              className: "text-xs text-slate-400 text-center py-2",
              text: t("podium.noSubmissions"),
            }),
    );

    const itemWrapper = el("div", {
      className:
        "rounded-2xl bg-slate-900/60 border border-slate-700/65 overflow-hidden transition-colors",
      dataset: { recapRound: String(roundNum) },
    });

    const trigger = el(
      "button",
      {
        id: triggerId,
        className:
          "w-full min-h-[44px] flex items-center justify-between gap-3 px-3.5 py-3 text-start hover:bg-slate-800/60 transition-colors",
        attrs: {
          type: "button",
          "aria-expanded": "false",
          "aria-controls": panelId,
        },
        on: {
          click: () => {
            const willExpand = trigger.getAttribute("aria-expanded") !== "true";
            trigger.setAttribute("aria-expanded", willExpand ? "true" : "false");
            panel.hidden = !willExpand;
            chevron.classList.toggle("rotate-180", willExpand);
            chevron.classList.toggle("text-indigo-300", willExpand);
            chevron.classList.toggle("text-slate-400", !willExpand);
            itemWrapper.classList.toggle("border-indigo-400/55", willExpand);
            itemWrapper.classList.toggle("bg-slate-800/65", willExpand);
            itemWrapper.classList.toggle("border-slate-700/65", !willExpand);
            itemWrapper.classList.toggle("bg-slate-900/60", !willExpand);
            roundBadge.classList.toggle("bg-indigo-500/30", willExpand);
            roundBadge.classList.toggle("border-indigo-400/50", willExpand);
            roundBadge.classList.toggle("text-indigo-100", willExpand);
            roundBadge.classList.toggle("bg-slate-800", !willExpand);
            roundBadge.classList.toggle("border-slate-700/80", !willExpand);
            roundBadge.classList.toggle("text-slate-100", !willExpand);
          },
        },
      },
      el(
        "div",
        { className: "flex items-center gap-2 flex-wrap min-w-0 flex-1" },
        roundBadge,
        constraintBadge,
        winnerSummary,
        rarestChip,
        collisionBadge,
      ),
      chevron,
    );

    itemWrapper.appendChild(trigger);
    itemWrapper.appendChild(panel);
    itemsContainer.appendChild(itemWrapper);
  }

  return el(
    "section",
    {
      id: "podium-round-recap",
      className: "glass-card rounded-3xl p-4 sm:p-5 space-y-3",
      attrs: { "aria-label": t("podium.roundHistoryAria") },
    },
    el(
      "div",
      { className: "flex items-center justify-between gap-2 flex-wrap" },
      el("h2", {
        className: "text-base sm:text-lg font-black text-white",
        text: t("podium.roundHistoryTitle"),
      }),
      el("span", {
        className: "text-xs text-slate-400",
        text: t("podium.roundHistoryHint"),
      }),
    ),
    itemsContainer,
  );
}
