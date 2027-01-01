/**
 * Results screen round cards, duplicate telepathy banner, gem bonus banner,
 * and name-insights inspect buttons.
 */

import { ChartColumn, Flame, Gem } from "lucide";
import type { getCountryMeta } from "@/data/countryMeta";
import type { CountryCalibration } from "@/engine/calibration";
import { formatLocalizedList, formatRankOrdinal, t } from "@/i18n";
import { getOwnRecordValue, type RoomState, type RoundResult } from "@/types";
import { announcePolite } from "../../announcer";
import { renderCanonicalizedName } from "../../bidi";
import { createPlayerAvatarBadge } from "../../components/avatarBadge";
import {
  getNonValidStatusBadge,
  RARITY_TIER_META,
  renderStatusBadgeContent,
  type StatusBadge,
} from "../../components/roundBadges";
import { createTeamBadge } from "../../components/teamBadge";
import { decorativeIcon, el, formatNumber, icon } from "../../dom";

function formatRankBadge(result: RoundResult): StatusBadge {
  if (result.status === "valid" && result.rank !== null) {
    if (result.rank === 1) {
      return {
        text: t("results.rank1"),
        glyph: "🥇",
        iconPosition: "leading",
        className: "border-amber-400/60 bg-amber-400/20 text-amber-200",
      };
    }
    if (result.rank === 2) {
      return {
        text: t("results.rank2"),
        glyph: "🥈",
        iconPosition: "leading",
        className: "border-slate-300/45 bg-slate-300/15 text-slate-100",
      };
    }
    if (result.rank === 3) {
      return {
        text: t("results.rank3"),
        glyph: "🥉",
        iconPosition: "leading",
        className: "border-orange-400/45 bg-orange-500/15 text-orange-200",
      };
    }
    return {
      text: t("results.rankN", { rank: formatRankOrdinal(result.rank) }),
      className: "border-indigo-400/40 bg-indigo-500/15 text-indigo-200",
    };
  }

  return getNonValidStatusBadge(result.status);
}

function buildDuplicateCallouts(results: readonly RoundResult[]): string[] {
  const byName = new Map<string, string[]>();
  for (const res of results) {
    if (res.status !== "duplicate") continue;
    const key = res.canonicalName || res.submittedName;
    const list = byName.get(key) ?? [];
    list.push(res.nickname);
    byName.set(key, list);
  }
  const messages: string[] = [];
  for (const [name, nicks] of byName) {
    if (nicks.length >= 2) {
      messages.push(t("results.telepathy", { names: formatLocalizedList(nicks), word: name }));
    }
  }
  return messages;
}

interface ResultCardsOptions {
  room: RoomState;
  results: readonly RoundResult[];
  validResults: readonly RoundResult[];
  localPlayerId: string | null;
  isFinalRound: boolean;
  isSkippedRound: boolean;
  countryMeta: ReturnType<typeof getCountryMeta>;
  calibration: CountryCalibration;
  hasInsightsCandidates: boolean;
  onInspectName: (name: string) => void;
}

interface ResultCardsView {
  duplicateBanner: HTMLElement | null;
  duplicateCallouts: readonly string[];
  cardsList: HTMLElement;
  cardByPlayerId: Map<string, { card: HTMLElement; result: RoundResult }>;
  gemBanner: HTMLElement | null;
  syncInspectButtonStyles: (activeName: string | null) => void;
  unlockInspectButtons: () => void;
}

export function createResultCards(options: ResultCardsOptions): ResultCardsView {
  const {
    room,
    results,
    validResults,
    localPlayerId,
    isFinalRound,
    isSkippedRound,
    countryMeta,
    calibration,
    hasInsightsCandidates,
  } = options;
  const country = countryMeta.code;

  const duplicateCallouts = buildDuplicateCallouts(results);
  const duplicateBanner =
    duplicateCallouts.length > 0
      ? el(
          "div",
          {
            id: "duplicate-callout-banner",
            className:
              "reveal-card rounded-2xl border border-pink-400/50 bg-pink-500/15 px-4 py-3 text-center space-y-1",
          },
          ...duplicateCallouts.map((msg) =>
            el(
              "p",
              { className: "text-sm sm:text-base font-black text-pink-100" },
              decorativeIcon("💥"),
              " ",
              msg,
            ),
          ),
        )
      : null;

  if (duplicateCallouts.length > 0) {
    announcePolite(duplicateCallouts.join(" "));
  }

  const inspectButtons: Array<{ name: string; button: HTMLButtonElement }> = [];
  const syncInspectButtonStyles = (activeName: string | null): void => {
    for (const { name, button } of inspectButtons) {
      const active = activeName !== null && name === activeName;
      button.setAttribute("aria-pressed", String(active));
      button.className = active
        ? "min-h-[44px] px-3 rounded-full bg-amber-400/20 border border-amber-400 text-amber-200 font-bold text-xs shadow-[0_0_12px_rgba(251,191,36,0.25)] inline-flex items-center gap-1.5 shrink-0 transition active:scale-[0.98]"
        : "min-h-[44px] px-3 rounded-full bg-slate-800/80 hover:bg-slate-700/90 border border-slate-600/75 hover:border-amber-400/45 text-slate-200 hover:text-white font-bold text-xs inline-flex items-center gap-1.5 shrink-0 transition active:scale-[0.98]";
    }
  };

  const cardByPlayerId = new Map<string, { card: HTMLElement; result: RoundResult }>();
  const cardsList = el("div", { className: "space-y-3" });

  if (isSkippedRound) {
    const skippedTitle = t("results.skippedTitle");
    const skippedSubtitle = isFinalRound
      ? t("results.skippedDescFinal")
      : t("results.skippedDescNext");
    cardsList.appendChild(
      el(
        "div",
        {
          id: "skipped-round-notice",
          className:
            "rounded-2xl border border-amber-400/45 bg-amber-500/15 px-5 py-4 text-center space-y-1",
        },
        el("p", {
          className: "text-base font-black text-amber-100",
          text: skippedTitle,
        }),
        el("p", {
          className: "text-sm font-medium text-amber-200/85",
          text: skippedSubtitle,
        }),
      ),
    );
    announcePolite(`${skippedTitle}. ${skippedSubtitle}`);
  } else if (results.length === 0 || validResults.length === 0) {
    cardsList.appendChild(
      el(
        "div",
        {
          className:
            "rounded-2xl border border-slate-700/70 bg-slate-900/70 px-5 py-4 text-center text-base font-bold text-slate-200",
        },
        decorativeIcon("😅"),
        " ",
        isFinalRound ? t("results.noValidFinal") : t("results.noValidNext"),
      ),
    );
  }

  for (const res of results) {
    const player = getOwnRecordValue(room.players, res.playerId);
    const playerTeam =
      room.settings.teamMode === true && player?.teamId
        ? getOwnRecordValue(room.teams, player.teamId)
        : undefined;
    const isMe = res.playerId === localPlayerId;
    const rankBadge = formatRankBadge(res);
    const tierMeta = res.rarityTier ? RARITY_TIER_META[res.rarityTier] : null;
    const isWinner = res.status === "valid" && res.rank === 1;

    const nameDisplay = renderCanonicalizedName(
      res.submittedName,
      res.canonicalName,
      res.status,
      country,
    );

    // Points display: positive gets emerald/amber `+N` (with rarity & multiplier math), zero gets neutral slate `0` (NEVER red `+0`!)
    const cardMultiplier = res.multiplier ?? 1;
    const pointsBreakdown =
      cardMultiplier > 1
        ? res.rarityBonus > 0
          ? el(
              "div",
              {
                className: "text-[11px] font-bold text-violet-200 tabular-nums",
                dataset: { multiplierBreakdown: "true" },
              },
              el(
                "bdi",
                { attrs: { dir: "ltr" } },
                `(${res.basePoints} + ${res.rarityBonus} `,
                decorativeIcon("💎"),
                ") ",
                el("span", { className: "text-amber-300 font-black", text: `× ${cardMultiplier}` }),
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
                `${res.basePoints} `,
                el("span", { className: "text-amber-300 font-black", text: `× ${cardMultiplier}` }),
              ),
            )
        : res.rarityBonus > 0
          ? el(
              "div",
              {
                className: "text-[11px] font-bold text-violet-200 tabular-nums",
                attrs: { dir: "ltr" },
              },
              `${res.basePoints} + ${res.rarityBonus} `,
              decorativeIcon("💎"),
            )
          : null;

    const pointsBlock =
      res.points > 0
        ? el(
            "div",
            { className: "text-end shrink-0 space-y-0.5" },
            el("div", {
              className: `text-xl sm:text-2xl font-black tabular-nums ${isWinner ? "text-amber-300" : "text-emerald-300"}`,
              text: `+${res.points}`,
              attrs: { dir: "ltr" },
            }),
            pointsBreakdown,
          )
        : el("div", {
            className: "text-xl font-black text-slate-400 shrink-0 tabular-nums",
            text: "0",
            attrs: { dir: "ltr" },
          });

    const inspectName = res.count > 0 ? (res.canonicalName || res.submittedName).trim() : "";
    const inspectBtn =
      countryMeta.hasInsightsData && inspectName && hasInsightsCandidates
        ? el(
            "button",
            {
              className: "",
              attrs: {
                type: "button",
                hidden: true,
                disabled: true,
                "aria-hidden": "true",
                "aria-pressed": "false",
                "aria-controls": "winner-insights-card",
                "aria-label": countryMeta.formatInsightsButtonAriaLabel(inspectName),
              },
              dataset: {
                inspectName,
                resultInspectBtn: "true",
              },
              on: {
                click: () => {
                  options.onInspectName(inspectName);
                },
              },
            },
            icon(ChartColumn, "w-3.5 h-3.5 shrink-0"),
            el("span", { text: countryMeta.insightsButtonLabel }),
          )
        : null;

    if (inspectBtn) {
      inspectButtons.push({ name: inspectName, button: inspectBtn });
    }

    const rarityRow =
      res.count > 0
        ? el(
            "div",
            {
              className: "flex flex-wrap items-center justify-between gap-3 pt-1",
              dataset: { cbsRarityRow: "true" },
            },
            el(
              "div",
              { className: "flex-1 min-w-[min(100%,240px)] space-y-1.5" },
              el(
                "div",
                {
                  className: "flex flex-wrap items-center justify-between gap-x-2 gap-y-1 text-xs",
                },
                el("span", {
                  className: "min-w-0 font-semibold text-slate-200 whitespace-nowrap",
                  text: countryMeta.formatPeopleInCountry(formatNumber(res.count)),
                }),
                tierMeta && res.rarityTier
                  ? el(
                      "span",
                      {
                        className: `px-2 py-0.5 rounded-full border font-bold whitespace-nowrap shrink-0 ${tierMeta.badgeClass}`,
                        dataset: { rarityTier: res.rarityTier },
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
                {
                  className: "w-full h-2 rounded-full bg-slate-950/90 overflow-hidden",
                },
                el("div", {
                  className: `rarity-bar-fill w-full h-full rounded-full ${tierMeta?.barClass ?? "bg-indigo-400"}`,
                  attrs: {
                    style: `transform: scaleX(${Math.max(8, Math.min(100, res.rarityPct)) / 100})`,
                  },
                }),
              ),
            ),
            inspectBtn,
          )
        : null;

    const card = el(
      "article",
      {
        className: `reveal-card glass-card rounded-2xl p-4 space-y-2 ${isMe ? "ring-1 ring-indigo-400/50" : ""}`,
        dataset: { resultPlayerId: res.playerId },
      },
      el(
        "div",
        { className: "flex items-start justify-between gap-3" },
        el(
          "div",
          { className: "min-w-0 space-y-1" },
          el(
            "div",
            { className: "flex items-center gap-1.5 flex-wrap" },
            el(
              "span",
              {
                className: `px-2.5 py-0.5 rounded-full border text-xs font-black ${rankBadge.className}`,
                dataset: { rankBadge: "true" },
              },
              renderStatusBadgeContent(rankBadge),
            ),
            createPlayerAvatarBadge(player ?? { id: res.playerId, isBot: false }, { size: "sm" }),
            el("span", {
              className: "font-black text-white text-base truncate max-w-[170px]",
              text: res.nickname,
            }),
            playerTeam ? createTeamBadge(playerTeam, { compact: true }) : null,
            isMe
              ? el("span", {
                  className:
                    "px-2 py-0.5 rounded-full bg-indigo-500/25 text-indigo-200 text-[11px] font-bold",
                  text: t("results.you"),
                })
              : null,
            player && player.streak >= 2
              ? el(
                  "span",
                  {
                    className:
                      "inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-orange-500/20 border border-orange-400/40 text-orange-200 text-[11px] font-bold",
                  },
                  icon(Flame, "w-3 h-3"),
                  el(
                    "span",
                    {},
                    t("results.streakPrefix"),
                    el("bdi", { attrs: { dir: "ltr" }, text: `×${player.streak}` }),
                  ),
                )
              : null,
          ),
          el(
            "div",
            { className: "text-lg sm:text-xl font-black text-amber-200 break-words" },
            nameDisplay,
          ),
        ),
        pointsBlock,
      ),
      rarityRow,
    );

    cardByPlayerId.set(res.playerId, { card, result: res });
    cardsList.appendChild(card);
  }

  const roundGems = validResults.filter((r) => r.rarityBonus > 0);
  const gemBanner =
    roundGems.length > 0
      ? el(
          "div",
          {
            id: "gem-bonus-banner",
            className:
              "reveal-card rounded-2xl border border-violet-400/45 bg-violet-500/15 px-4 py-2.5 text-xs sm:text-sm font-bold text-violet-100 flex items-center justify-center gap-2",
            attrs: { "aria-hidden": "true" },
          },
          icon(Gem, "w-4 h-4 text-violet-300 shrink-0"),
          el("span", {
            text: countryMeta.formatUltraRareBonus(
              calibration.ultraRareBonusPoints,
              calibration.ultraRareThreshold,
              formatLocalizedList(roundGems.map((g) => g.nickname)),
            ),
          }),
        )
      : null;

  return {
    duplicateBanner,
    duplicateCallouts,
    cardsList,
    cardByPlayerId,
    gemBanner,
    syncInspectButtonStyles,
    unlockInspectButtons: () => {
      for (const { button } of inspectButtons) {
        button.hidden = false;
        button.disabled = false;
        button.removeAttribute("aria-hidden");
      }
    },
  };
}
