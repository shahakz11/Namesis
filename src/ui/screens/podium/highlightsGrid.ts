/**
 * Podium screen 3-column highlights grid: Rarest Overall, Most Common Blunder
 * (or Duplicate Telepathy fallback), and Most Consistent Player.
 */

import { Gem, Sparkles, Target } from "lucide";
import type { getCountryMeta } from "@/data/countryMeta";
import { t } from "@/i18n";
import type { GameCountry, NameHighlightRecord, RoomState } from "@/types";
import { isolateCountryNameText } from "../../bidi";
import { type DomChild, decorativeSeparator, el, formatCount, formatNumber, icon } from "../../dom";
import type { PodiumInsightsController } from "./podiumInsightsController";

function buildNameHighlightBody(
  record: NameHighlightRecord,
  subtitle: DomChild | readonly DomChild[],
  country?: GameCountry,
): HTMLElement {
  const subtitleChildren = Array.isArray(subtitle) ? subtitle : [subtitle];
  return el(
    "div",
    { className: "space-y-0.5" },
    el(
      "div",
      { className: "text-xl font-black text-white" },
      isolateCountryNameText(record.name, country),
    ),
    el(
      "div",
      {
        className: "text-xs text-slate-300",
      },
      ...subtitleChildren,
    ),
  );
}

interface HighlightsGridOptions {
  room: RoomState;
  country: GameCountry;
  countryMeta: ReturnType<typeof getCountryMeta>;
  showDuplicateTelepathy: boolean;
  insightsController: PodiumInsightsController;
}

export function createHighlightsGrid(options: HighlightsGridOptions): HTMLElement {
  const { room, country, countryMeta, showDuplicateTelepathy, insightsController } = options;
  const highlightCards: HTMLElement[] = [];

  // 1. Rarest Overall
  highlightCards.push(
    el(
      "article",
      {
        className:
          "glass-card rounded-2xl p-4 flex flex-col justify-between gap-2 border border-violet-400/35",
      },
      el(
        "div",
        { className: "space-y-1.5" },
        el(
          "div",
          { className: "flex items-center gap-1.5 text-xs font-bold text-violet-300" },
          icon(Gem, "w-4 h-4"),
          el("span", { text: t("podium.rarestTitle") }),
        ),
        room.rarestOverall
          ? buildNameHighlightBody(
              room.rarestOverall,
              [
                countryMeta.formatOnlyInCountry(formatNumber(room.rarestOverall.count)),
                " ",
                decorativeSeparator(""),
                " ",
                room.rarestOverall.nickname,
              ],
              country,
            )
          : el("div", {
              className: "text-sm text-slate-400",
              text: t("podium.noValidName"),
            }),
      ),
      countryMeta.hasInsightsData && insightsController.rarestName
        ? el(
            "div",
            {},
            insightsController.buildInspectButton(insightsController.rarestName, "rarest"),
          )
        : null,
    ),
  );

  // 2. Most Common Blunder (or Duplicate Telepathy fallback if none >= 5,000)
  highlightCards.push(
    el(
      "article",
      {
        className:
          "glass-card rounded-2xl p-4 flex flex-col justify-between gap-2 border border-rose-400/30",
      },
      el(
        "div",
        { className: "space-y-1.5" },
        el(
          "div",
          { className: "flex items-center gap-1.5 text-xs font-bold text-rose-300" },
          icon(Sparkles, "w-4 h-4"),
          el("span", {
            text: showDuplicateTelepathy ? t("podium.telepathyTitle") : t("podium.mostCommonTitle"),
          }),
        ),
        showDuplicateTelepathy
          ? el(
              "div",
              { className: "space-y-0.5" },
              el("div", {
                className: "text-xl font-black text-white",
                text: formatCount(
                  room.totalDuplicateCollisions,
                  t("podium.collisionOne"),
                  t("podium.collisionOther"),
                ),
              }),
              el("div", {
                className: "text-xs text-slate-300",
                text: t("podium.sameNamesNote"),
              }),
            )
          : room.mostCommonOverall
            ? buildNameHighlightBody(
                room.mostCommonOverall,
                [
                  countryMeta.formatCountInCountry(formatNumber(room.mostCommonOverall.count)),
                  " ",
                  decorativeSeparator(""),
                  " ",
                  room.mostCommonOverall.nickname,
                ],
                country,
              )
            : el("div", {
                className: "text-sm text-slate-400",
                text: t("podium.cleanGame"),
              }),
      ),
      countryMeta.hasInsightsData && insightsController.mostCommonName
        ? el(
            "div",
            {},
            insightsController.buildInspectButton(insightsController.mostCommonName, "most_common"),
          )
        : null,
    ),
  );

  insightsController.syncInspectButtons();

  // 3. Most Consistent Player
  highlightCards.push(
    el(
      "article",
      {
        className: "glass-card rounded-2xl p-4 space-y-1.5 border border-emerald-400/35",
      },
      el(
        "div",
        { className: "flex items-center gap-1.5 text-xs font-bold text-emerald-300" },
        icon(Target, "w-4 h-4"),
        el("span", { text: t("podium.mostConsistentTitle") }),
      ),
      room.mostConsistentPlayer
        ? el(
            "div",
            { className: "space-y-0.5" },
            el("div", {
              className: "text-xl font-black text-white",
              text: room.mostConsistentPlayer.nickname,
            }),
            el(
              "div",
              {
                className: "text-xs text-slate-300",
              },
              formatCount(
                room.mostConsistentPlayer.validRounds,
                t("podium.validRoundOne"),
                t("podium.validRoundOther"),
              ),
              " ",
              decorativeSeparator(""),
              " ",
              formatCount(
                room.mostConsistentPlayer.firstPlaceCount,
                t("podium.winOne"),
                t("podium.winOther"),
              ),
            ),
          )
        : el("div", {
            className: "text-sm text-slate-400",
            text: t("podium.noDataYet"),
          }),
    ),
  );

  return el(
    "section",
    {
      className: "grid grid-cols-1 sm:grid-cols-3 gap-3",
      attrs: { "aria-label": t("podium.highlightsAria") },
    },
    ...highlightCards,
  );
}
