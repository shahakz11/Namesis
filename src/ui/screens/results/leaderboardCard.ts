/**
 * Results screen cumulative standings leaderboard with signature-diffed
 * rendering, rank delta indicators, and host kick moderation.
 */

import { ArrowDown, ArrowUp, Minus, Moon, Trophy, Users } from "lucide";
import { getCountryCalibration } from "@/engine/calibration";
import { rankLeaderboard, rankTeamLeaderboard } from "@/engine/scoring";
import { t } from "@/i18n";
import { getOwnRecordValue, type RoomState } from "@/types";
import { createPlayerAvatarBadge } from "../../components/avatarBadge";
import {
  createKickConfirmationController,
  createStandingsKickControls,
  KICK_ARMED_ROW_CLASS,
  reconcileStandingsKickRender,
} from "../../components/kickPlayerButton";
import { createTeamBadge, getTeamColorTokens } from "../../components/teamBadge";
import {
  createStandingsTransferControls,
  createTransferConfirmPrompt,
  createTransferHostConfirmationController,
  TRANSFER_ARMED_ROW_CLASS,
} from "../../components/transferHostButton";
import { el, formatNumber, icon } from "../../dom";
import { replaceChildrenPreservingFocus } from "../../domFocus";

interface LeaderboardCardOptions {
  initialRoom: RoomState;
  localPlayerId: string | null;
  previousRanks: ReadonlyMap<string, number>;
  canHostKick: boolean;
  canHostTransfer?: boolean;
  getFallbackFocusTarget: () => HTMLElement | null;
  onKickPlayer?: (playerId: string) => void;
  onTransferHost?: (playerId: string) => void;
  onArmKick: () => void;
  onClearKickPause?: () => void;
  onArmTransfer?: () => void;
  onClearTransferPause?: () => void;
}

interface LeaderboardCardView {
  element: HTMLElement;
  render: (room: RoomState) => void;
  dispose: () => void;
}

export function createLeaderboardCard(options: LeaderboardCardOptions): LeaderboardCardView {
  const { localPlayerId, previousRanks, canHostKick } = options;
  const canHostTransfer = Boolean(options.canHostTransfer && options.onTransferHost);

  const leaderboardList = el("ol", { className: "space-y-2" });
  let latestRoom = options.initialRoom;
  let lastLeaderboardSignature: string | null = null;
  const hasTeams = (room: RoomState): boolean =>
    room.settings.teamMode === true && Boolean(room.teams && Object.keys(room.teams).length > 0);
  let activeTab: "team" | "individual" = hasTeams(options.initialRoom) ? "team" : "individual";

  const headingEl = el("h2", {
    className: "text-lg font-black text-white",
    text: activeTab === "team" ? t("results.teamCumulativeTitle") : t("results.cumulativeTitle"),
  });

  const tabBtnClass = (selected: boolean): string =>
    selected
      ? "min-h-[36px] px-3 rounded-xl bg-amber-400 text-slate-950 font-black text-xs inline-flex items-center gap-1.5 transition"
      : "min-h-[36px] px-3 rounded-xl bg-slate-900/80 hover:bg-slate-800 border border-slate-700/80 text-slate-200 font-bold text-xs inline-flex items-center gap-1.5 transition";

  const teamTabBtn = el(
    "button",
    {
      id: "btn-results-tab-team",
      className: tabBtnClass(activeTab === "team"),
      attrs: {
        type: "button",
        role: "tab",
        "aria-selected": String(activeTab === "team"),
      },
      on: {
        click: () => {
          if (activeTab === "team") return;
          activeTab = "team";
          lastLeaderboardSignature = null;
          renderLeaderboard(latestRoom);
        },
      },
    },
    icon(Users, "w-3.5 h-3.5 shrink-0"),
    el("span", { text: t("results.teamTab") }),
  );

  const individualTabBtn = el(
    "button",
    {
      id: "btn-results-tab-individual",
      className: tabBtnClass(activeTab === "individual"),
      attrs: {
        type: "button",
        role: "tab",
        "aria-selected": String(activeTab === "individual"),
      },
      on: {
        click: () => {
          if (activeTab === "individual") return;
          activeTab = "individual";
          lastLeaderboardSignature = null;
          renderLeaderboard(latestRoom);
        },
      },
    },
    el("span", { text: t("results.individualTab") }),
  );

  const tabList = el(
    "div",
    {
      id: "results-standings-tabs",
      className: "inline-flex items-center gap-1.5",
      attrs: {
        role: "tablist",
        "aria-label": t("results.standingsTabAria"),
        hidden: !hasTeams(options.initialRoom),
      },
    },
    teamTabBtn,
    individualTabBtn,
  );

  const leaderboardCard = el(
    "section",
    {
      id: "leaderboard-card",
      className: "reveal-card glass-card rounded-3xl p-5 space-y-3",
      attrs: { "aria-hidden": "true", tabindex: "-1" },
    },
    el(
      "div",
      { className: "flex items-center justify-between gap-2 flex-wrap" },
      el(
        "div",
        { className: "flex items-center gap-2" },
        icon(Trophy, "w-5 h-5 text-amber-300"),
        headingEl,
      ),
      tabList,
    ),
    leaderboardList,
  );

  const transferConfirmController = createTransferHostConfirmationController({
    enabled: canHostTransfer,
    container: leaderboardList,
    getArmedRow: (playerId) =>
      leaderboardList.querySelector(`[data-leaderboard-player-id="${playerId}"]`),
    onStateChange: (change) => {
      if (change.reason === "arm") {
        kickConfirmController.reset();
        options.onArmTransfer?.();
      } else {
        options.onClearTransferPause?.();
      }
      renderLeaderboard(
        latestRoom,
        undefined,
        undefined,
        change.focusConfirmForId,
        change.focusTriggerForId,
      );
    },
  });

  const kickConfirmController = createKickConfirmationController({
    enabled: canHostKick,
    container: leaderboardList,
    getArmedRow: (playerId) =>
      leaderboardList.querySelector(`[data-leaderboard-player-id="${playerId}"]`),
    onStateChange: (change) => {
      if (change.reason === "arm") {
        transferConfirmController.reset();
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
    focusTransferConfirmForId?: string,
    focusTransferTriggerForId?: string,
  ): void => {
    latestRoom = targetRoom;
    const isTeamMode = hasTeams(targetRoom);
    if (!isTeamMode) {
      activeTab = "individual";
    }
    tabList.hidden = !isTeamMode;
    teamTabBtn.className = tabBtnClass(activeTab === "team");
    teamTabBtn.setAttribute("aria-selected", String(activeTab === "team"));
    individualTabBtn.className = tabBtnClass(activeTab === "individual");
    individualTabBtn.setAttribute("aria-selected", String(activeTab === "individual"));
    headingEl.textContent =
      isTeamMode && activeTab === "team"
        ? t("results.teamCumulativeTitle")
        : t("results.cumulativeTitle");

    const players = Object.values(targetRoom.players);
    if (kickConfirmController.reconcile(players)) {
      options.onClearKickPause?.();
    }
    if (transferConfirmController.reconcile(players)) {
      options.onClearTransferPause?.();
    }
    const { signature } = reconcileStandingsKickRender({
      players,
      controller: kickConfirmController,
      lastSignature: lastLeaderboardSignature,
      focusConfirmForId,
      focusKickForId,
    });
    const fullSignature = `${activeTab}|${isTeamMode ? 1 : 0}|${canHostTransfer ? 1 : 0}|${transferConfirmController.getArmedPlayerId() ?? ""}|${signature}`;
    const needsFocus =
      Boolean(focusConfirmForId) ||
      Boolean(focusKickForId) ||
      Boolean(focusTransferConfirmForId) ||
      Boolean(focusTransferTriggerForId);
    if (!needsFocus && fullSignature === lastLeaderboardSignature) return;
    lastLeaderboardSignature = fullSignature;

    const fragment = document.createDocumentFragment();

    if (isTeamMode && activeTab === "team" && targetRoom.teams) {
      const teamStandings = rankTeamLeaderboard(targetRoom.teams, players, {
        roundResults: targetRoom.roundResults,
        currentRound: targetRoom.round,
        calibration: getCountryCalibration(targetRoom.settings.country),
      });
      const localPlayer = localPlayerId
        ? getOwnRecordValue(targetRoom.players, localPlayerId)
        : undefined;

      for (const entry of teamStandings) {
        const tokens = getTeamColorTokens(entry.team.color);
        const isMyTeam = Boolean(localPlayer?.teamId && localPlayer.teamId === entry.team.id);
        const roundAvg = entry.roundAveragePoints;
        const memberCountLabel =
          entry.members.length === 1
            ? t("results.teamMemberOne")
            : t("results.teamMembersCount", { count: entry.members.length });

        fragment.appendChild(
          el(
            "li",
            {
              className: `flex items-center justify-between gap-3 rounded-2xl px-3.5 py-2.5 border transition ${tokens.card} ${
                isMyTeam ? "ring-2 ring-indigo-400/60" : ""
              }`,
              dataset: { leaderboardTeamId: entry.team.id },
            },
            el(
              "div",
              { className: "flex-1 flex items-center gap-2.5 min-w-0" },
              el("span", {
                className:
                  "w-8 h-8 rounded-xl bg-slate-900/80 border border-white/15 flex items-center justify-center font-black text-sm text-amber-300 shrink-0",
                text: `#${entry.rank}`,
                attrs: { dir: "ltr" },
              }),
              el(
                "div",
                { className: "min-w-0 space-y-1" },
                el(
                  "div",
                  { className: "flex items-center gap-2 flex-wrap" },
                  createTeamBadge(entry.team),
                  el("span", {
                    className: "text-xs font-semibold text-slate-300",
                    text: memberCountLabel,
                  }),
                ),
                el(
                  "div",
                  { className: "flex items-center gap-1 flex-wrap" },
                  ...entry.members.map((member) =>
                    el(
                      "span",
                      {
                        className:
                          "inline-flex items-center gap-1 text-xs font-semibold text-slate-200 bg-slate-950/45 rounded-full ps-1 pe-2 py-0.5",
                      },
                      createPlayerAvatarBadge(member, { size: "xs" }),
                      el("bdi", { className: "truncate max-w-[90px]", text: member.nickname }),
                    ),
                  ),
                ),
              ),
            ),
            el(
              "div",
              { className: "text-end shrink-0 space-y-0.5" },
              el(
                "div",
                { className: "font-black text-base text-amber-200 tabular-nums" },
                t("count.points", { score: formatNumber(entry.averageScore) }),
                " ",
                el("span", {
                  className: "text-[11px] font-bold text-slate-300",
                  text: t("results.teamAvgSuffix"),
                }),
              ),
              roundAvg > 0
                ? el("div", {
                    className: "text-xs font-bold text-emerald-300 tabular-nums",
                    text: `+${formatNumber(roundAvg)}`,
                    attrs: { dir: "ltr" },
                  })
                : null,
            ),
          ),
        );
      }

      replaceChildrenPreservingFocus(leaderboardList, fragment, {
        itemSelector: 'button[data-kick-btn="true"]',
        fallbacks: [options.getFallbackFocusTarget(), leaderboardCard],
      });
      return;
    }

    const standings = rankLeaderboard(
      players,
      previousRanks,
      getCountryCalibration(targetRoom.settings.country),
    );

    for (const entry of standings) {
      const isMe = entry.player.id === localPlayerId;
      const { isArmed: isTransferArmed, controls: rawTransferControls } =
        createStandingsTransferControls({
          player: entry.player,
          canHostTransfer,
          controller: transferConfirmController,
          onTransferHost: (id) => {
            options.onTransferHost?.(id);
            options.onClearTransferPause?.();
          },
        });
      const { isArmed, controls: rawKickControls } = createStandingsKickControls({
        player: entry.player,
        canHostKick,
        controller: kickConfirmController,
        onKick: (id) => {
          options.onKickPlayer?.(id);
          options.onClearKickPause?.();
        },
      });
      const transferControls = isArmed ? null : rawTransferControls;
      const kickControls = isTransferArmed ? null : rawKickControls;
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

      const entryTeam =
        isTeamMode && entry.player.teamId
          ? getOwnRecordValue(targetRoom.teams, entry.player.teamId)
          : undefined;
      fragment.appendChild(
        el(
          "li",
          {
            className: `flex ${isArmed || isTransferArmed ? "flex-wrap" : "flex-nowrap"} items-center justify-between gap-2 rounded-2xl px-3.5 py-2.5 border transition ${
              isArmed
                ? KICK_ARMED_ROW_CLASS
                : isTransferArmed
                  ? TRANSFER_ARMED_ROW_CLASS
                  : isMe
                    ? "border-indigo-400/50 bg-indigo-500/15"
                    : "border-slate-700/60 bg-slate-900/60"
            }`,
            dataset: {
              leaderboardPlayerId: entry.player.id,
              ...(isArmed ? { kickArmed: "true" } : {}),
              ...(isTransferArmed ? { transferArmed: "true" } : {}),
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
            entryTeam ? createTeamBadge(entryTeam, { compact: true }) : null,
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
            transferControls,
            kickControls,
          ),
          isTransferArmed
            ? el(
                "div",
                { className: "basis-full ps-[42px] -mt-1" },
                createTransferConfirmPrompt(entry.player.nickname),
              )
            : null,
        ),
      );
    }

    replaceChildrenPreservingFocus(leaderboardList, fragment, {
      itemSelector: 'button[data-kick-btn="true"], button[data-transfer-host-btn="true"]',
      fallbacks: [options.getFallbackFocusTarget(), leaderboardCard],
    });
    kickConfirmController.applyFocus(leaderboardList, focusConfirmForId, focusKickForId);
    transferConfirmController.applyFocus(
      leaderboardList,
      focusTransferConfirmForId,
      focusTransferTriggerForId,
    );
  };

  renderLeaderboard(options.initialRoom);

  return {
    element: leaderboardCard,
    render: (room: RoomState) => {
      renderLeaderboard(room);
    },
    dispose: () => {
      kickConfirmController.dispose();
      transferConfirmController.dispose();
    },
  };
}
