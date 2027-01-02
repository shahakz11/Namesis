/**
 * Podium screen full standings card with signature-diffed rendering, team and
 * individual modes, ready badges, and host kick / transfer-host moderation.
 */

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
import {
  buildIsolatedMemberRoster,
  createTeamBadge,
  getTeamColorTokens,
} from "../../components/teamBadge";
import {
  createStandingsTransferControls,
  createTransferConfirmPrompt,
  createTransferHostConfirmationController,
  isTransferEligiblePlayer,
  TRANSFER_ARMED_ROW_CLASS,
} from "../../components/transferHostButton";
import { decorativeIcon, el, formatNumber } from "../../dom";
import { mutateContainerPreservingFocus } from "../../domFocus";
import { buildNewPersonalBestBadge, type PodiumViewTab } from "./podiumStage";

interface PodiumStandingsCardOptions {
  initialRoom: RoomState;
  isHost: boolean;
  soloMode: boolean;
  hasDailyChallenge: boolean;
  isTeamMode: boolean;
  localPlayerId: string | null;
  isNewBestScore?: boolean;
  relayFailoverActive?: boolean;
  getActiveTab: () => PodiumViewTab;
  getFallbackFocusTargets: () => HTMLElement[];
  onKickPlayer?: (playerId: string) => void;
  onTransferHost?: (playerId: string) => void;
}

interface PodiumStandingsCardView {
  element: HTMLElement;
  render: (room: RoomState) => void;
  resetAndRender: () => void;
  dispose: () => void;
}

export function createPodiumStandingsCard(
  options: PodiumStandingsCardOptions,
): PodiumStandingsCardView {
  const {
    isHost,
    soloMode,
    hasDailyChallenge,
    isTeamMode,
    localPlayerId,
    isNewBestScore,
    getActiveTab,
    getFallbackFocusTargets,
    onKickPlayer,
    onTransferHost,
  } = options;

  // Full Standings (always shown for 4+ players, or for host moderation when kickable players exist)
  const extraStandingsList = el("ol", { className: "space-y-1.5" });
  const extraStandingsHeading = el("h2", {
    className: "text-sm font-black text-slate-200",
    text: isTeamMode ? t("podium.teamStandingsTitle") : t("podium.fullStandings"),
  });
  let latestRoom = options.initialRoom;
  const extraStandings = el(
    "section",
    {
      id: "podium-standings-card",
      className: "glass-card rounded-3xl p-4 space-y-2",
    },
    extraStandingsHeading,
    extraStandingsList,
  );

  const canHostTransfer =
    isHost &&
    !soloMode &&
    !hasDailyChallenge &&
    Boolean(options.relayFailoverActive) &&
    Boolean(onTransferHost);

  const transferConfirmController = createTransferHostConfirmationController({
    enabled: canHostTransfer,
    container: extraStandingsList,
    getArmedRow: (playerId) =>
      extraStandingsList.querySelector(`[data-podium-standing-player-id="${playerId}"]`),
    onStateChange: (change) => {
      if (change.reason === "arm") {
        kickConfirmController.reset();
      }
      renderStandings(
        latestRoom,
        undefined,
        undefined,
        change.focusConfirmForId,
        change.focusTriggerForId,
      );
    },
  });

  const kickConfirmController = createKickConfirmationController({
    enabled: isHost && !soloMode && Boolean(onKickPlayer),
    container: extraStandingsList,
    getArmedRow: (playerId) =>
      extraStandingsList.querySelector(`[data-podium-standing-player-id="${playerId}"]`),
    onStateChange: (change) => {
      if (change.reason === "arm") {
        transferConfirmController.reset();
      }
      renderStandings(latestRoom, change.focusConfirmForId, change.focusKickForId);
    },
  });

  let lastStandingsSignature: string | null = null;

  const renderStandings = (
    targetRoom: RoomState,
    focusConfirmForId?: string,
    focusKickForId?: string,
    focusTransferConfirmForId?: string,
    focusTransferTriggerForId?: string,
  ): void => {
    latestRoom = targetRoom;
    const activePodiumTab = getActiveTab();
    const currentPlayers = Object.values(targetRoom.players);
    transferConfirmController.reconcile(currentPlayers);
    const { signature } = reconcileStandingsKickRender({
      players: currentPlayers,
      controller: kickConfirmController,
      lastSignature: lastStandingsSignature,
      focusConfirmForId,
      focusKickForId,
    });
    const fullStandingsSig = `${activePodiumTab}|${canHostTransfer ? 1 : 0}|${transferConfirmController.getArmedPlayerId() ?? ""}|${signature}`;
    const needsFocus =
      Boolean(focusConfirmForId) ||
      Boolean(focusKickForId) ||
      Boolean(focusTransferConfirmForId) ||
      Boolean(focusTransferTriggerForId);
    if (!needsFocus && fullStandingsSig === lastStandingsSignature) return;
    lastStandingsSignature = fullStandingsSig;

    extraStandingsHeading.textContent =
      isTeamMode && activePodiumTab === "team"
        ? t("podium.teamStandingsTitle")
        : t("podium.fullStandings");

    if (isTeamMode && activePodiumTab === "team" && targetRoom.teams) {
      const teamStandings = rankTeamLeaderboard(targetRoom.teams, currentPlayers, {
        roundResults: targetRoom.roundResults,
        calibration: getCountryCalibration(targetRoom.settings.country),
      });
      const fragment = document.createDocumentFragment();
      for (const entry of teamStandings) {
        const tokens = getTeamColorTokens(entry.team.color);
        fragment.appendChild(
          el(
            "li",
            {
              className: `flex flex-wrap items-center justify-between gap-2 rounded-xl border px-3.5 py-2 text-sm ${tokens.card}`,
              dataset: { podiumStandingTeamId: entry.team.id },
            },
            el(
              "span",
              {
                className: "inline-flex items-center gap-2 font-bold text-white min-w-0 flex-wrap",
              },
              el("bdi", { attrs: { dir: "ltr" }, text: `#${entry.rank}` }),
              createTeamBadge(entry.team),
              el(
                "span",
                { className: "text-xs font-semibold text-slate-300" },
                ...buildIsolatedMemberRoster(entry.members),
              ),
            ),
            el("span", {
              className: "font-black text-amber-300 tabular-nums shrink-0 ms-auto",
              text: t("podium.avgScore", { score: formatNumber(entry.averageScore) }),
            }),
          ),
        );
      }
      extraStandings.hidden = teamStandings.length === 0;
      extraStandingsList.replaceChildren(fragment);
      return;
    }

    const standings = rankLeaderboard(
      currentPlayers,
      undefined,
      getCountryCalibration(targetRoom.settings.country),
    );
    const canHostKick = isHost && !soloMode && Boolean(onKickPlayer);
    const hasKickable = canHostKick && standings.some((entry) => !entry.player.isHost);
    const hasTransferable =
      canHostTransfer && standings.some((entry) => isTransferEligiblePlayer(entry.player));
    const hasReadyGuest =
      !soloMode &&
      !hasDailyChallenge &&
      standings.some(
        (entry) =>
          Boolean(entry.player.ready) &&
          entry.player.connected &&
          !entry.player.isHost &&
          !entry.player.isBot,
      );
    const rows =
      hasKickable || hasTransferable || hasReadyGuest
        ? standings
        : standings.length > 3
          ? standings.slice(3)
          : [];

    const fragment = document.createDocumentFragment();
    for (const entry of rows) {
      const showExtraNewBest =
        soloMode && entry.player.id === localPlayerId && Boolean(isNewBestScore);
      const showReadyBadge =
        !soloMode &&
        !hasDailyChallenge &&
        Boolean(entry.player.ready) &&
        entry.player.connected &&
        !entry.player.isHost &&
        !entry.player.isBot;
      const { isArmed: isTransferArmed, controls: rawTransferControls } =
        createStandingsTransferControls({
          player: entry.player,
          canHostTransfer,
          controller: transferConfirmController,
          onTransferHost: (id) => onTransferHost?.(id),
        });
      const { isArmed, controls: rawKickControls } = createStandingsKickControls({
        player: entry.player,
        canHostKick,
        controller: kickConfirmController,
        onKick: (id) => onKickPlayer?.(id),
      });
      const transferControls = isArmed ? null : rawTransferControls;
      const kickControls = isTransferArmed ? null : rawKickControls;

      const entryTeam =
        isTeamMode && entry.player.teamId
          ? getOwnRecordValue(targetRoom.teams, entry.player.teamId)
          : undefined;

      fragment.appendChild(
        el(
          "li",
          {
            className: `flex flex-wrap items-center justify-between gap-2 rounded-xl border px-3.5 py-2 text-sm transition ${
              isArmed
                ? KICK_ARMED_ROW_CLASS
                : isTransferArmed
                  ? TRANSFER_ARMED_ROW_CLASS
                  : "bg-slate-900/60 border-slate-700/60"
            }`,
            dataset: {
              podiumStandingPlayerId: entry.player.id,
              ...(isArmed ? { kickArmed: "true" } : {}),
              ...(isTransferArmed ? { transferArmed: "true" } : {}),
            },
          },
          el(
            "div",
            { className: "min-w-0 flex-1" },
            el(
              "span",
              {
                className: "inline-flex items-center gap-2 font-bold text-white min-w-0 flex-wrap",
              },
              el("bdi", { attrs: { dir: "ltr" }, text: `#${entry.rank}` }),
              createPlayerAvatarBadge(entry.player, { size: "xs" }),
              el("bdi", { className: "truncate", text: entry.player.nickname }),
              entryTeam ? createTeamBadge(entryTeam, { compact: true }) : null,
              showReadyBadge
                ? el(
                    "span",
                    {
                      className:
                        "inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full bg-emerald-500/20 border border-emerald-500/35 text-emerald-300 text-[11px] font-bold shrink-0",
                      dataset: { readyBadge: "true" },
                    },
                    decorativeIcon("✓"),
                    " ",
                    el("span", { text: t("podium.badge.ready") }),
                  )
                : null,
              showExtraNewBest ? buildNewPersonalBestBadge() : null,
            ),
            isTransferArmed ? createTransferConfirmPrompt(entry.player.nickname) : null,
          ),
          el(
            "div",
            { className: "flex items-center gap-1.5 shrink-0 ms-auto" },
            el("span", {
              className: "font-black text-amber-300 tabular-nums",
              text: t("count.points", { score: formatNumber(entry.player.score) }),
            }),
            transferControls,
            kickControls,
          ),
        ),
      );
    }
    mutateContainerPreservingFocus(
      extraStandings,
      () => {
        extraStandings.hidden = rows.length === 0;
        extraStandingsList.replaceChildren(fragment);
      },
      {
        itemSelector: 'button[data-kick-btn="true"], button[data-transfer-host-btn="true"]',
        fallbacks: getFallbackFocusTargets(),
      },
    );
    kickConfirmController.applyFocus(extraStandingsList, focusConfirmForId, focusKickForId);
    transferConfirmController.applyFocus(
      extraStandingsList,
      focusTransferConfirmForId,
      focusTransferTriggerForId,
    );
  };

  return {
    element: extraStandings,
    render: (room: RoomState) => {
      renderStandings(room);
    },
    resetAndRender: () => {
      lastStandingsSignature = null;
      renderStandings(latestRoom);
    },
    dispose: () => {
      kickConfirmController.dispose();
      transferConfirmController.dispose();
    },
  };
}
