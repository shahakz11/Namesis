/**
 * Results screen cumulative standings leaderboard with signature-diffed
 * rendering, rank delta indicators, and host kick moderation.
 */

import { ArrowDown, ArrowUp, Minus, Moon, Trophy } from "lucide";
import { getCountryCalibration } from "@/engine/calibration";
import { rankLeaderboard } from "@/engine/scoring";
import { t } from "@/i18n";
import type { RoomState } from "@/types";
import { createPlayerAvatarBadge } from "../../components/avatarBadge";
import {
  createKickConfirmationController,
  createStandingsKickControls,
  KICK_ARMED_ROW_CLASS,
  reconcileStandingsKickRender,
} from "../../components/kickPlayerButton";
import { el, formatNumber, icon } from "../../dom";
import { replaceChildrenPreservingFocus } from "../../domFocus";

interface LeaderboardCardOptions {
  initialRoom: RoomState;
  localPlayerId: string | null;
  previousRanks: ReadonlyMap<string, number>;
  canHostKick: boolean;
  getFallbackFocusTarget: () => HTMLElement | null;
  onKickPlayer?: (playerId: string) => void;
  onArmKick: () => void;
  onClearKickPause?: () => void;
}

interface LeaderboardCardView {
  element: HTMLElement;
  render: (room: RoomState) => void;
  dispose: () => void;
}

export function createLeaderboardCard(options: LeaderboardCardOptions): LeaderboardCardView {
  const { localPlayerId, previousRanks, canHostKick } = options;

  const leaderboardList = el("ol", { className: "space-y-2" });
  let latestRoom = options.initialRoom;
  let lastLeaderboardSignature: string | null = null;

  const leaderboardCard = el(
    "section",
    {
      id: "leaderboard-card",
      className: "reveal-card glass-card rounded-3xl p-5 space-y-3",
      attrs: { "aria-hidden": "true", tabindex: "-1" },
    },
    el(
      "div",
      { className: "flex items-center gap-2" },
      icon(Trophy, "w-5 h-5 text-amber-300"),
      el("h2", { className: "text-lg font-black text-white", text: t("results.cumulativeTitle") }),
    ),
    leaderboardList,
  );

  const kickConfirmController = createKickConfirmationController({
    enabled: canHostKick,
    container: leaderboardList,
    getArmedRow: (playerId) =>
      leaderboardList.querySelector(`[data-leaderboard-player-id="${playerId}"]`),
    onStateChange: (change) => {
      if (change.reason === "arm") {
        options.onArmKick();
      } else {
        options.onClearKickPause?.();
      }
      renderLeaderboard(latestRoom, change.focusConfirmForId, change.focusKickForId);
    },
  });

  const renderLeaderboard = (
    targetRoom: RoomState,
    focusConfirmForId?: string,
    focusKickForId?: string,
  ): void => {
    latestRoom = targetRoom;
    const players = Object.values(targetRoom.players);
    if (kickConfirmController.reconcile(players)) {
      options.onClearKickPause?.();
    }
    const { shouldRender, signature } = reconcileStandingsKickRender({
      players,
      controller: kickConfirmController,
      lastSignature: lastLeaderboardSignature,
      focusConfirmForId,
      focusKickForId,
    });
    if (!shouldRender) return;
    lastLeaderboardSignature = signature;

    const standings = rankLeaderboard(
      players,
      previousRanks,
      getCountryCalibration(targetRoom.settings.country),
    );
    const fragment = document.createDocumentFragment();

    for (const entry of standings) {
      const isMe = entry.player.id === localPlayerId;
      const { isArmed, controls: kickControls } = createStandingsKickControls({
        player: entry.player,
        canHostKick,
        controller: kickConfirmController,
        onKick: (id) => {
          options.onKickPlayer?.(id);
          options.onClearKickPause?.();
        },
      });
      const absRankDelta = Math.abs(entry.rankDelta);
      const deltaNode =
        entry.rankDelta > 0
          ? el(
              "span",
              { className: "inline-flex items-center text-emerald-300 text-xs font-bold shrink-0" },
              icon(ArrowUp, "w-3.5 h-3.5"),
              el("span", {
                attrs: { "aria-hidden": "true" },
                text: String(entry.rankDelta),
              }),
              el("span", {
                className: "sr-only",
                text:
                  entry.rankDelta === 1
                    ? t("results.rankUpOne")
                    : t("results.rankUpMany", { delta: entry.rankDelta }),
              }),
            )
          : entry.rankDelta < 0
            ? el(
                "span",
                { className: "inline-flex items-center text-rose-300 text-xs font-bold shrink-0" },
                icon(ArrowDown, "w-3.5 h-3.5"),
                el("span", {
                  attrs: { "aria-hidden": "true" },
                  text: String(absRankDelta),
                }),
                el("span", {
                  className: "sr-only",
                  text:
                    absRankDelta === 1
                      ? t("results.rankDownOne")
                      : t("results.rankDownMany", { delta: absRankDelta }),
                }),
              )
            : el(
                "span",
                { className: "inline-flex items-center text-slate-500 text-xs shrink-0" },
                icon(Minus, "w-3.5 h-3.5"),
                el("span", {
                  className: "sr-only",
                  text: t("results.rankSame"),
                }),
              );

      fragment.appendChild(
        el(
          "li",
          {
            className: `flex ${isArmed ? "flex-wrap" : "flex-nowrap"} items-center justify-between gap-2 rounded-2xl px-3.5 py-2.5 border transition ${
              isArmed
                ? KICK_ARMED_ROW_CLASS
                : isMe
                  ? "border-indigo-400/50 bg-indigo-500/15"
                  : "border-slate-700/60 bg-slate-900/60"
            }`,
            dataset: {
              leaderboardPlayerId: entry.player.id,
              ...(isArmed ? { kickArmed: "true" } : {}),
            },
          },
          el(
            "div",
            { className: "flex-1 flex items-center gap-2.5 min-w-0" },
            el("span", {
              className:
                "w-8 h-8 rounded-xl bg-slate-800 border border-slate-700 flex items-center justify-center font-black text-sm text-amber-300 shrink-0",
              text: `#${entry.rank}`,
              attrs: { dir: "ltr" },
            }),
            createPlayerAvatarBadge(entry.player, { size: "sm" }),
            el("span", {
              className: "font-bold text-white truncate",
              text: entry.player.nickname,
            }),
            entry.player.isAfkBenched
              ? el(
                  "span",
                  {
                    className:
                      "inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-slate-800/90 border border-slate-600/60 text-[11px] font-bold text-slate-300 shrink-0",
                    dataset: { awayBadge: "true" },
                  },
                  icon(Moon, "w-3 h-3 text-amber-300/80 shrink-0"),
                  el("span", { text: t("results.awayBadge") }),
                )
              : null,
            deltaNode,
          ),
          el(
            "div",
            { className: "flex items-center gap-1.5 shrink-0 ms-auto" },
            el("span", {
              className: "font-black text-base text-amber-200 shrink-0 tabular-nums",
              text: t("count.points", { score: formatNumber(entry.player.score) }),
            }),
            kickControls,
          ),
        ),
      );
    }

    replaceChildrenPreservingFocus(leaderboardList, fragment, {
      itemSelector: 'button[data-kick-btn="true"]',
      fallbacks: [options.getFallbackFocusTarget(), leaderboardCard],
    });
    kickConfirmController.applyFocus(leaderboardList, focusConfirmForId, focusKickForId);
  };

  renderLeaderboard(options.initialRoom);

  return {
    element: leaderboardCard,
    render: (room: RoomState) => {
      renderLeaderboard(room);
    },
    dispose: () => {
      kickConfirmController.dispose();
    },
  };
}
