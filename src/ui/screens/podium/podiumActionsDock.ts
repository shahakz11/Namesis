/**
 * Podium screen actions dock: rematch / waiting banner, guest ready toggle,
 * ready counter pill with polite announcements, reaction tray, solo challenge
 * share card, daily actions, and role-branched layout.
 */

import { Calendar, ChartColumn, Check, House, Play, RotateCcw, Users } from "lucide";
import { t } from "@/i18n";
import { loadSingleKeyShortcutsEnabled } from "@/network/storage/preferences";
import { getOwnRecordValue, type ReactionEmoji, type RoomState } from "@/types";
import { announcePolite } from "../../announcer";
import { createReactionTray } from "../../components/reactions";
import { el, formatNumber, icon, shortcutKeycap, syncToggleButton } from "../../dom";
import type { DailyHubTab } from "../../modals/dailySummaryModal";
import type { ShareActionRowHandle } from "../../shareIntents";
import type { PodiumDailyChallengeInfo } from "./dailySummaryCard";
import type { PodiumSoloChallengeInfo } from "./podiumShare";

interface PodiumActionsDockOptions {
  initialRoom: RoomState;
  isHost: boolean;
  soloMode: boolean;
  isGuestPlayer: boolean;
  localPlayerId: string | null;
  localPlayerInitialScore: number;
  dailyChallenge: PodiumDailyChallengeInfo | null;
  soloChallenge: PodiumSoloChallengeInfo | null;
  shareRow: ShareActionRowHandle | null;
  shareImageBtnWrapper: HTMLElement | null;
  onPlayAgain: () => void;
  onReturnHome: () => void;
  onOpenDailyHub?: (initialTab: DailyHubTab) => void;
  onPlayNextUnplayed?: (dateKey: string) => void;
  onToggleReady?: (ready: boolean) => void;
  onSendReaction?: (emoji: ReactionEmoji) => void;
}

interface PodiumActionsDockView {
  element: HTMLElement;
  homeButton: HTMLElement;
  getStandingsFocusFallbacks: () => HTMLElement[];
  sync: (room: RoomState) => void;
  dispose: () => void;
}

export function createPodiumActionsDock(options: PodiumActionsDockOptions): PodiumActionsDockView {
  const {
    initialRoom,
    isHost,
    soloMode,
    isGuestPlayer,
    localPlayerId,
    localPlayerInitialScore,
    dailyChallenge,
    soloChallenge,
    shareRow,
    shareImageBtnWrapper,
    onPlayAgain,
    onReturnHome,
    onOpenDailyHub,
    onPlayNextUnplayed,
    onToggleReady,
    onSendReaction,
  } = options;

  let latestRoom = initialRoom;
  const isArchiveDaily = Boolean(dailyChallenge?.isArchive);

  const nextUnplayedDateKey =
    isArchiveDaily && dailyChallenge?.nextUnplayedDateKey
      ? dailyChallenge.nextUnplayedDateKey
      : null;

  const playNextUnplayedBtn =
    nextUnplayedDateKey && onPlayNextUnplayed
      ? el(
          "button",
          {
            id: "btn-podium-play-next-unplayed",
            className:
              "w-full min-h-[52px] rounded-2xl bg-amber-400 hover:bg-amber-300 text-slate-950 font-black text-base px-5 inline-flex items-center justify-center gap-2 transition shadow-[0_0_24px_rgba(251,191,36,0.28)]",
            attrs: { type: "button" },
            dataset: { nextUnplayedDateKey },
            on: {
              click: () => {
                onPlayNextUnplayed(nextUnplayedDateKey);
              },
            },
          },
          icon(Play, "w-5 h-5 fill-current shrink-0"),
          el("span", { text: t("podium.playNextUnplayed") }),
        )
      : null;

  const dailyHubBtn =
    dailyChallenge && onOpenDailyHub
      ? el(
          "button",
          {
            id: "btn-podium-daily-hub",
            className:
              "w-full min-h-[52px] rounded-2xl bg-slate-900/75 hover:bg-slate-800/90 border border-amber-400/35 hover:border-amber-400/55 text-slate-100 font-black text-base px-5 inline-flex items-center justify-center gap-2 transition",
            attrs: { type: "button" },
            on: {
              click: () => {
                onOpenDailyHub(isArchiveDaily ? "archive" : "stats");
              },
            },
          },
          icon(isArchiveDaily ? Calendar : ChartColumn, "w-5 h-5 text-amber-300 shrink-0"),
          el("span", {
            text: isArchiveDaily ? t("modals.daily.openArchiveBtn") : t("podium.dailyHubBtn"),
          }),
        )
      : null;

  const initialSingleKeyShortcuts = loadSingleKeyShortcutsEnabled();
  const playAgainOrWaiting = isHost
    ? el(
        "button",
        {
          id: "btn-play-again",
          className:
            "flex-1 min-h-[52px] rounded-2xl btn-primary-glow text-white font-black text-base px-5 inline-flex items-center justify-center gap-2",
          attrs: {
            type: "button",
            "aria-keyshortcuts": initialSingleKeyShortcuts ? "Space Enter" : "Enter",
          },
          dataset: { keyshortcutsEnabled: "Space Enter", keyshortcutsDisabled: "Enter" },
          on: { click: () => onPlayAgain() },
        },
        icon(RotateCcw, "w-5 h-5"),
        el("span", {
          text: dailyChallenge
            ? t("podium.freeSoloGame")
            : soloMode
              ? t("podium.newGame")
              : t("podium.newGameSameRoom"),
        }),
        shortcutKeycap("Space", "on-accent", { hidden: !initialSingleKeyShortcuts }),
      )
    : el(
        "div",
        {
          id: "podium-guest-waiting",
          className:
            "glass-card rounded-2xl px-4 py-3.5 text-center text-sm font-bold text-slate-200 flex items-center justify-center gap-2 border border-indigo-400/30",
          attrs: { role: "status" },
        },
        icon(Users, "w-4 h-4 text-indigo-300 shrink-0"),
        el("span", {
          text: t("podium.waitingHostRematch"),
        }),
      );

  const homeBtn = el(
    "button",
    {
      id: "btn-podium-home",
      className: isHost
        ? "flex-1 min-h-[52px] rounded-2xl bg-slate-800/90 hover:bg-slate-700 border border-slate-600/80 text-white font-bold text-base px-5 inline-flex items-center justify-center gap-2 transition"
        : "min-h-[44px] rounded-xl bg-slate-900/60 hover:bg-slate-800/80 border border-slate-700/70 text-slate-300 hover:text-white font-semibold text-sm px-4 inline-flex items-center justify-center gap-2 transition",
      attrs: { type: "button" },
      on: { click: () => onReturnHome() },
    },
    icon(House, isHost ? "w-5 h-5" : "w-4 h-4"),
    el("span", { text: isHost ? t("podium.returnHome") : t("podium.exitHome") }),
  );

  const readyCounterText = el("span", {
    text: t("podium.readyCounter", { ready: 0, total: 0 }),
    dataset: { readyCounterText: "true" },
  });

  const readyCounterPill = el(
    "div",
    {
      id: "podium-ready-counter",
      className:
        "hidden inline-flex items-center justify-center gap-2 px-4 min-h-[52px] rounded-full bg-emerald-950/90 border border-emerald-500/40 text-emerald-300 text-sm font-bold whitespace-nowrap shadow-md shrink-0 tabular-nums",
      dataset: { readyCounter: "true" },
    },
    icon(Check, "w-4 h-4 text-emerald-400 shrink-0"),
    readyCounterText,
  );
  readyCounterPill.hidden = true;

  const guestReadyBtn = isGuestPlayer
    ? el("button", {
        id: "btn-podium-ready",
        className:
          "flex-1 min-h-[52px] rounded-2xl border font-black text-base px-5 inline-flex items-center justify-center gap-2 transition active:scale-[0.99]",
        text: t("podium.readyForRematch"),
        attrs: {
          type: "button",
          "aria-pressed": "false",
        },
        on: {
          click: () => {
            const self = localPlayerId
              ? getOwnRecordValue(latestRoom.players, localPlayerId)
              : undefined;
            const nextReady = !(self?.ready === true);
            onToggleReady?.(nextReady);
          },
        },
      })
    : null;

  let lastReadyCounterKey: string | null = null;

  const syncReadyState = (targetRoom: RoomState): void => {
    latestRoom = targetRoom;
    const playersList = Object.values(targetRoom.players);
    const humanGuests = playersList.filter((p) => !p.isHost && !p.isBot && p.connected);
    const readyGuestsCount = humanGuests.filter((p) => p.ready === true).length;
    const showReadyCounter =
      !soloMode && !dailyChallenge && humanGuests.length > 0 && (isHost || isGuestPlayer);
    const readyCounterKey = showReadyCounter ? `${readyGuestsCount}/${humanGuests.length}` : "";
    readyCounterPill.hidden = !showReadyCounter;
    readyCounterPill.classList.toggle("hidden", !showReadyCounter);
    if (showReadyCounter) {
      const readyLabel = t("podium.readyCounter", {
        ready: readyGuestsCount,
        total: humanGuests.length,
      });
      readyCounterText.textContent = readyLabel;
      if (lastReadyCounterKey !== null && lastReadyCounterKey !== readyCounterKey) {
        announcePolite(readyLabel);
      }
    }
    lastReadyCounterKey = readyCounterKey;
    if (guestReadyBtn) {
      const selfPlayer = localPlayerId
        ? getOwnRecordValue(targetRoom.players, localPlayerId)
        : undefined;
      const isReady = Boolean(selfPlayer?.ready);
      syncToggleButton(guestReadyBtn, { pressed: isReady });
      guestReadyBtn.replaceChildren(
        el("span", { text: t("podium.readyForRematch") }),
        ...(isReady ? [icon(Check, "w-4 h-4 text-emerald-300 shrink-0")] : []),
      );
      guestReadyBtn.className = isReady
        ? "flex-1 min-h-[52px] rounded-2xl border border-emerald-400/50 bg-emerald-500/20 hover:bg-emerald-500/25 text-emerald-200 font-black text-base px-5 inline-flex items-center justify-center gap-2 transition active:scale-[0.99] shadow-[0_0_20px_rgba(16,185,129,0.2)]"
        : "flex-1 min-h-[52px] rounded-2xl border border-emerald-500/35 bg-emerald-950/50 hover:bg-emerald-900/60 text-emerald-100 font-black text-base px-5 inline-flex items-center justify-center gap-2 transition active:scale-[0.99]";
    }
  };

  syncReadyState(initialRoom);

  const reactionTray = onSendReaction
    ? createReactionTray(onSendReaction, {
        id: "podium-reaction-tray",
      })
    : null;

  const soloChallengeShareCard =
    soloChallenge && shareRow
      ? el(
          "section",
          {
            id: "podium-solo-challenge-card",
            className: "glass-card rounded-3xl p-4 sm:p-5 space-y-3 border border-indigo-400/25",
            attrs: { "aria-label": t("podium.soloShareHeading") },
            dataset: {
              soloSeed: soloChallenge.seed,
              soloTargetScore: String(localPlayerInitialScore),
            },
          },
          el(
            "div",
            { className: "flex flex-col sm:flex-row sm:items-center justify-between gap-2" },
            el(
              "div",
              { className: "space-y-0.5 text-start" },
              el("h2", {
                className: "text-base sm:text-lg font-black text-white",
                text: t("podium.soloShareHeading"),
              }),
              el("p", {
                className: "text-xs sm:text-sm text-slate-300",
                text: t("podium.soloShareSubtitle", { count: initialRoom.settings.roundsCount }),
              }),
            ),
            el(
              "div",
              {
                id: "podium-solo-challenge-meta-pill",
                className:
                  "inline-flex items-center gap-1.5 self-start sm:self-center px-3 py-1 rounded-full bg-amber-400/15 border border-amber-400/35 text-amber-200 text-xs font-bold tabular-nums shrink-0",
              },
              el("span", { text: t("podium.soloSeedPillPrefix") }),
              el("bdi", {
                className: "font-mono",
                attrs: { dir: "ltr" },
                text: `#${soloChallenge.seed}`,
              }),
              el("span", {
                className: "text-amber-300/60",
                attrs: { "aria-hidden": "true" },
                text: "•",
              }),
              el("span", {
                text: t("podium.soloTargetPill", {
                  score: formatNumber(localPlayerInitialScore),
                }),
              }),
            ),
          ),
          shareRow.element,
          shareImageBtnWrapper,
        )
      : null;

  const actionsCard = isHost
    ? el(
        "section",
        { className: "space-y-3 pt-1" },
        reactionTray?.element ?? null,
        soloChallengeShareCard ?? shareImageBtnWrapper,
        soloChallengeShareCard ? null : (shareRow?.element ?? null),
        playNextUnplayedBtn,
        dailyHubBtn,
        el(
          "div",
          { className: "flex flex-col sm:flex-row sm:items-center gap-3" },
          playAgainOrWaiting,
          readyCounterPill,
          homeBtn,
        ),
      )
    : el(
        "section",
        { className: "space-y-3 pt-1" },
        shareImageBtnWrapper,
        shareRow?.element ?? null,
        playNextUnplayedBtn,
        dailyHubBtn,
        reactionTray?.element ?? null,
        guestReadyBtn
          ? el(
              "div",
              { className: "flex flex-col sm:flex-row sm:items-center gap-3" },
              guestReadyBtn,
              readyCounterPill,
            )
          : null,
        playAgainOrWaiting,
        el("div", { className: "flex justify-center pt-1" }, homeBtn),
      );

  return {
    element: actionsCard,
    homeButton: homeBtn,
    getStandingsFocusFallbacks: () => [
      playAgainOrWaiting,
      ...(shareRow ? [shareRow.primaryButton ?? shareRow.whatsappButton] : []),
      ...(playNextUnplayedBtn ? [playNextUnplayedBtn] : []),
      ...(dailyHubBtn ? [dailyHubBtn] : []),
      homeBtn,
    ],
    sync: syncReadyState,
    dispose: () => {
      reactionTray?.dispose();
    },
  };
}
