/**
 * Podium & Highlights Screen (`room.phase === "podium"`).
 *
 * - Responsive 3-column podium where 1st place is ALWAYS first on mobile (`order-1 sm:order-2`)
 *   and centered-tallest on desktop (`sm:order-2`, 2nd `order-2 sm:order-1`, 3rd `order-3`)!
 * - Confetti celebration respecting `prefers-reduced-motion`
 * - 3 Highlight cards: השם הכי נדיר 💎, השם הכי נפוץ 😅 (or collision fallback), הכי עקבי/ת 🎯
 * - 1-click Share / Copy WhatsApp summary (`formatShareSummary`)
 * - Play Again (same room) & Back to Home
 */

import { Crown, Gem, House, RotateCcw, Share2, Sparkles, Target, Trophy, Users } from "lucide";
import { computePodium, formatShareSummary, rankLeaderboard } from "@/engine";
import type { SoloCareerStats, SoloRarestNameRecord } from "@/network";
import type { AppRole, AudioCue, NameHighlightRecord, PodiumEntry, RoomState } from "@/types";
import { createSoloCareerStrip } from "../components/soloCareerStrip";
import {
  copyToClipboard,
  el,
  formatNumber,
  icon,
  isShareAbortError,
  triggerConfetti,
} from "../dom";

export interface PodiumCallbacks {
  onPlayAgain: () => void;
  onReturnHome: () => void;
  onNotify: (message: string) => void;
  onPlayCue: (cue: AudioCue) => void;
}

export interface PodiumOptions {
  soloMode?: boolean;
  soloCareerStats?: SoloCareerStats | null;
  isNewBestScore?: boolean;
  isNewRarestName?: boolean;
  soloMatchRarestName?: SoloRarestNameRecord | null;
}

export interface PodiumView {
  element: HTMLElement;
}

function buildNameHighlightBody(record: NameHighlightRecord, subtitle: string): HTMLElement {
  return el(
    "div",
    { className: "space-y-0.5" },
    el("div", {
      className: "text-xl font-black text-white",
      text: record.name,
    }),
    el("div", {
      className: "text-xs text-slate-300",
      text: subtitle,
    }),
  );
}

function buildNewPersonalBestBadge(): HTMLElement {
  return el(
    "span",
    {
      id: "podium-new-best-badge",
      className:
        "inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full bg-amber-400/20 border border-amber-300/60 text-amber-200 text-xs font-black shadow-sm",
    },
    icon(Sparkles, "w-3.5 h-3.5 text-amber-300 shrink-0"),
    el("span", { text: "שיא אישי חדש!" }),
  );
}

function buildPodiumColumn(
  entry: PodiumEntry,
  slot: 1 | 2 | 3,
  isMe: boolean,
  useCenterFirstOrder: boolean,
  showNewBestBadge = false,
): HTMLElement {
  const medal = entry.rank === 1 ? "🥇" : entry.rank === 2 ? "🥈" : "🥉";
  const rankClasses =
    entry.rank === 1
      ? "podium-first sm:min-h-[235px] sm:-mt-4"
      : entry.rank === 2
        ? "podium-second sm:min-h-[195px]"
        : "podium-third sm:min-h-[175px]";
  // Apply desktop center-first ordering only for 3 entries with a sole rank-1 winner;
  // otherwise keep natural rank order so tied co-winners sit side by side at equal height.
  const orderClasses = useCenterFirstOrder
    ? slot === 1
      ? "order-1 sm:order-2"
      : slot === 2
        ? "order-2 sm:order-1"
        : "order-3"
    : slot === 1
      ? "order-1"
      : slot === 2
        ? "order-2"
        : "order-3";

  return el(
    "article",
    {
      className: `rounded-3xl p-5 flex flex-col items-center justify-end text-center gap-2 ${orderClasses} ${rankClasses} ${isMe ? "ring-2 ring-indigo-400/70" : ""}`,
      dataset: { podiumSlot: String(slot), podiumRank: String(entry.rank) },
    },
    entry.rank === 1 ? el("span", { className: "text-amber-300" }, icon(Crown, "w-7 h-7")) : null,
    el("div", {
      className: "text-3xl leading-none",
      text: medal,
      attrs: { "aria-hidden": "true" },
    }),
    el("div", {
      className: "text-xs font-bold text-slate-300",
      text: `מקום ${entry.rank}`,
    }),
    el("h2", {
      className: "text-xl font-black text-white break-words max-w-full",
      text: entry.player.nickname,
    }),
    el("div", {
      className:
        "px-3.5 py-1 rounded-full bg-slate-950/75 border border-slate-700/80 text-base font-black text-amber-300",
      text: `${formatNumber(entry.player.score)} נק׳`,
    }),
    showNewBestBadge ? buildNewPersonalBestBadge() : null,
  );
}

export function createPodiumScreen(
  room: RoomState,
  role: AppRole,
  localPlayerId: string | null,
  shareUrl: string,
  callbacks: PodiumCallbacks,
  options: PodiumOptions = {},
): PodiumView {
  const isHost = role === "host";
  const soloMode = Boolean(options.soloMode);
  const players = Object.values(room.players);
  const podiumEntries = computePodium(players);
  const fullStandings = rankLeaderboard(players);

  // Trigger podium celebration audio + reduced-motion-safe confetti
  callbacks.onPlayCue("podium_fanfare");
  triggerConfetti("podium");

  const header = el(
    "header",
    { className: "text-center space-y-2 pt-2" },
    el(
      "div",
      {
        className:
          "inline-flex items-center gap-2 px-4 py-1.5 rounded-full bg-amber-400/15 border border-amber-400/40 text-amber-200 text-xs font-bold",
      },
      icon(Trophy, "w-4 h-4 text-amber-300"),
      el("span", { text: `סיום משחק • ${room.settings.roundsCount} סיבובים` }),
    ),
    el("h1", {
      className: "text-3xl sm:text-4xl font-black brand-wordmark",
      text: "פודיום המנצחים!",
    }),
  );

  // Adaptive podium grid: centered 1-col, centered 2-col, or 3-col
  const firstPlaceCount = podiumEntries.filter((entry) => entry.rank === 1).length;
  const useCenterFirstOrder = podiumEntries.length === 3 && firstPlaceCount === 1;
  const podiumGridClass =
    podiumEntries.length <= 1
      ? "grid grid-cols-1 max-w-sm mx-auto w-full gap-4 items-end pt-3"
      : podiumEntries.length === 2
        ? "grid grid-cols-1 sm:grid-cols-2 max-w-2xl mx-auto w-full gap-4 items-end pt-3"
        : "grid grid-cols-1 sm:grid-cols-3 gap-4 items-end pt-3";

  const podiumGrid = el(
    "section",
    {
      id: "podium-grid",
      className: podiumGridClass,
      attrs: { "aria-label": "שלושת המקומות הראשונים" },
    },
    ...podiumEntries.map((entry, idx) => {
      const isMe = entry.player.id === localPlayerId;
      return buildPodiumColumn(
        entry,
        (idx + 1) as 1 | 2 | 3,
        isMe,
        useCenterFirstOrder,
        soloMode && isMe && Boolean(options.isNewBestScore),
      );
    }),
  );

  // 3 Highlight Cards
  const highlightCards: HTMLElement[] = [];

  // 1. Rarest Overall
  highlightCards.push(
    el(
      "article",
      {
        className: "glass-card rounded-2xl p-4 space-y-1.5 border border-violet-400/35",
      },
      el(
        "div",
        { className: "flex items-center gap-1.5 text-xs font-bold text-violet-300" },
        icon(Gem, "w-4 h-4"),
        el("span", { text: "השם הכי נדיר 💎" }),
      ),
      room.rarestOverall
        ? buildNameHighlightBody(
            room.rarestOverall,
            `רק ${formatNumber(room.rarestOverall.count)} בישראל • ${room.rarestOverall.nickname}`,
          )
        : el("div", {
            className: "text-sm text-slate-400",
            text: "לא נמצא שם תקף במשחק זה",
          }),
    ),
  );

  // 2. Most Common Blunder (or Duplicate Telepathy fallback if none >= 5,000)
  const hasBigBlunder = Boolean(room.mostCommonOverall && room.mostCommonOverall.count >= 5000);
  const showDuplicateTelepathy = !hasBigBlunder && room.totalDuplicateCollisions > 0;
  highlightCards.push(
    el(
      "article",
      {
        className: "glass-card rounded-2xl p-4 space-y-1.5 border border-rose-400/30",
      },
      el(
        "div",
        { className: "flex items-center gap-1.5 text-xs font-bold text-rose-300" },
        icon(Sparkles, "w-4 h-4"),
        el("span", {
          text: showDuplicateTelepathy ? "טלפתיה במשחק 💥" : "השם הכי נפוץ 😅",
        }),
      ),
      showDuplicateTelepathy
        ? el(
            "div",
            { className: "space-y-0.5" },
            el("div", {
              className: "text-xl font-black text-white",
              text: `${formatNumber(room.totalDuplicateCollisions)} התנגשויות`,
            }),
            el("div", {
              className: "text-xs text-slate-300",
              text: "בחרתם בדיוק את אותם שמות!",
            }),
          )
        : room.mostCommonOverall
          ? buildNameHighlightBody(
              room.mostCommonOverall,
              `${formatNumber(room.mostCommonOverall.count)} בישראל • ${room.mostCommonOverall.nickname}`,
            )
          : el("div", {
              className: "text-sm text-slate-400",
              text: "משחק נקי מפדיחות!",
            }),
    ),
  );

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
        el("span", { text: "הכי עקבי/ת 🎯" }),
      ),
      room.mostConsistentPlayer
        ? el(
            "div",
            { className: "space-y-0.5" },
            el("div", {
              className: "text-xl font-black text-white",
              text: room.mostConsistentPlayer.nickname,
            }),
            el("div", {
              className: "text-xs text-slate-300",
              text: `${room.mostConsistentPlayer.validRounds} סיבובים תקפים • ${room.mostConsistentPlayer.firstPlaceCount} ניצחונות`,
            }),
          )
        : el("div", {
            className: "text-sm text-slate-400",
            text: "עדיין אין נתונים",
          }),
    ),
  );

  const highlightsGrid = el(
    "section",
    {
      className: "grid grid-cols-1 sm:grid-cols-3 gap-3",
      attrs: { "aria-label": "שיאי המשחק" },
    },
    ...highlightCards,
  );

  const soloCareerStrip =
    soloMode && options.soloCareerStats && options.soloCareerStats.gamesPlayed >= 1
      ? createSoloCareerStrip(options.soloCareerStats, {
          id: "podium-solo-stats-strip",
          isNewBestScore: options.isNewBestScore,
          isNewRarestName: options.isNewRarestName,
        })
      : null;

  // Full Standings for 4+ players
  const extraStandings =
    fullStandings.length > 3
      ? el(
          "section",
          { className: "glass-card rounded-3xl p-4 space-y-2" },
          el("h2", {
            className: "text-sm font-black text-slate-200",
            text: "דירוג מלא",
          }),
          el(
            "ol",
            { className: "space-y-1.5" },
            ...fullStandings.slice(3).map((entry) => {
              const showExtraNewBest =
                soloMode && entry.player.id === localPlayerId && Boolean(options.isNewBestScore);
              return el(
                "li",
                {
                  className:
                    "flex items-center justify-between gap-2 rounded-xl bg-slate-900/60 border border-slate-700/60 px-3.5 py-2 text-sm",
                },
                el(
                  "span",
                  { className: "font-bold text-white inline-flex items-center gap-2 flex-wrap" },
                  el("bdi", { attrs: { dir: "ltr" }, text: `#${entry.rank}` }),
                  " ",
                  el("bdi", { text: entry.player.nickname }),
                  showExtraNewBest ? buildNewPersonalBestBadge() : null,
                ),
                el("span", {
                  className: "font-black text-amber-300",
                  text: `${formatNumber(entry.player.score)} נק׳`,
                }),
              );
            }),
          ),
        )
      : null;

  // Share WhatsApp Summary + Play Again + Home Actions
  const shareBtn = el(
    "button",
    {
      id: "btn-share-summary",
      className:
        "w-full min-h-[52px] rounded-2xl bg-emerald-700 hover:bg-emerald-800 border border-emerald-300/40 text-white font-black text-base px-5 inline-flex items-center justify-center gap-2 transition",
      attrs: { type: "button" },
      on: {
        click: async () => {
          const summary = soloMode
            ? formatShareSummary(room, shareUrl, {
                soloMode: true,
                soloPlayerId: localPlayerId,
                soloRarestName: options.soloMatchRarestName,
                isNewBestScore: options.isNewBestScore,
              })
            : formatShareSummary(room, shareUrl);
          if (typeof navigator !== "undefined" && typeof navigator.share === "function") {
            try {
              await navigator.share({
                title: soloMode ? "Namesis — אתגר סולו!" : "Namesis — סיכום משחק!",
                text: summary,
              });
              return;
            } catch (err) {
              if (isShareAbortError(err)) {
                return;
              }
              // Fall back to clipboard
            }
          }
          const ok = await copyToClipboard(summary);
          callbacks.onNotify(
            ok ? "סיכום המשחק הועתק! אפשר להדביק בוואטסאפ" : "לא ניתן להעתיק אוטומטית",
          );
        },
      },
    },
    icon(Share2, "w-5 h-5"),
    el("span", { text: "שתף תוצאות לוואטסאפ" }),
  );

  const playAgainOrWaiting = isHost
    ? el(
        "button",
        {
          id: "btn-play-again",
          className:
            "flex-1 min-h-[52px] rounded-2xl btn-primary-glow text-white font-black text-base px-5 inline-flex items-center justify-center gap-2",
          attrs: { type: "button" },
          on: { click: () => callbacks.onPlayAgain() },
        },
        icon(RotateCcw, "w-5 h-5"),
        el("span", { text: soloMode ? "משחק חדש" : "משחק חדש באותו חדר" }),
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
          text: "ממתינים למארח למשחק חדש — הישארו בחדר למשחק חוזר",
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
      on: { click: () => callbacks.onReturnHome() },
    },
    icon(House, isHost ? "w-5 h-5" : "w-4 h-4"),
    el("span", { text: isHost ? "חזרה למסך הבית" : "יציאה למסך הבית" }),
  );

  const actionsCard = isHost
    ? el(
        "section",
        { className: "space-y-3 pt-1" },
        shareBtn,
        el("div", { className: "flex flex-col sm:flex-row gap-3" }, playAgainOrWaiting, homeBtn),
      )
    : el(
        "section",
        { className: "space-y-3 pt-1" },
        shareBtn,
        playAgainOrWaiting,
        el("div", { className: "flex justify-center pt-1" }, homeBtn),
      );

  const main = el(
    "div",
    {
      className: "relative z-10 flex-1 w-full max-w-4xl mx-auto px-4 pb-10 pt-2 space-y-6",
    },
    header,
    podiumGrid,
    highlightsGrid,
    soloCareerStrip,
    extraStandings,
    actionsCard,
  );

  return { element: main };
}
