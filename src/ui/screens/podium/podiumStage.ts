/**
 * Podium screen responsive 3-column stage (individual & team podium columns)
 * and accessible team/individual view tab switcher.
 */

import { Crown, Sparkles, Users } from "lucide";
import { formatRankOrdinal, t } from "@/i18n";
import type { PodiumEntry, TeamPodiumEntry } from "@/types";
import { createAccessibleTablist } from "../../components/accessibleTablist";
import { createPlayerAvatarBadge } from "../../components/avatarBadge";
import { buildIsolatedMemberRoster, getTeamColorTokens } from "../../components/teamBadge";
import { el, formatNumber, icon } from "../../dom";

export type PodiumViewTab = "team" | "individual";

interface PodiumStageOptions {
  isTeamMode: boolean;
  podiumEntries: readonly PodiumEntry[];
  teamPodiumEntries: readonly TeamPodiumEntry[];
  localPlayerId: string | null;
  localTeamId: string | null;
  soloMode: boolean;
  isNewBestScore?: boolean;
  onTabChange?: (nextTab: PodiumViewTab) => void;
}

interface PodiumStageView {
  tabBar: HTMLElement | null;
  grid: HTMLElement;
  getActiveTab: () => PodiumViewTab;
}

export function buildNewPersonalBestBadge(): HTMLElement {
  return el(
    "span",
    {
      id: "podium-new-best-badge",
      className:
        "inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full bg-amber-400/20 border border-amber-300/60 text-amber-200 text-xs font-black shadow-sm",
    },
    icon(Sparkles, "w-3.5 h-3.5 text-amber-300 shrink-0"),
    el("span", { text: t("podium.newPersonalBest") }),
  );
}

function getPodiumSlotOrderClass(slot: 1 | 2 | 3, useCenterFirstOrder: boolean): string {
  if (!useCenterFirstOrder || slot === 3) return `order-${slot}`;
  return slot === 1 ? "order-1 sm:order-2" : "order-2 sm:order-1";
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
  const orderClasses = getPodiumSlotOrderClass(slot, useCenterFirstOrder);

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
      text: t("podium.rankLabel", { rank: formatRankOrdinal(entry.rank) }),
    }),
    createPlayerAvatarBadge(entry.player, { size: "lg", className: "my-1" }),
    el("h2", {
      className: "text-xl font-black text-white break-words max-w-full",
      text: entry.player.nickname,
    }),
    el("div", {
      className:
        "px-3.5 py-1 rounded-full bg-slate-950/75 border border-slate-700/80 text-base font-black text-amber-300",
      text: t("count.points", { score: formatNumber(entry.player.score) }),
    }),
    showNewBestBadge ? buildNewPersonalBestBadge() : null,
  );
}

function buildTeamPodiumColumn(
  entry: TeamPodiumEntry,
  slot: 1 | 2 | 3,
  isMyTeam: boolean,
  useCenterFirstOrder: boolean,
): HTMLElement {
  const medal = entry.rank === 1 ? "🥇" : entry.rank === 2 ? "🥈" : "🥉";
  const tokens = getTeamColorTokens(entry.team.color);
  const rankClasses =
    entry.rank === 1
      ? "podium-first sm:min-h-[250px] sm:-mt-4"
      : entry.rank === 2
        ? "podium-second sm:min-h-[210px]"
        : "podium-third sm:min-h-[190px]";
  const orderClasses = getPodiumSlotOrderClass(slot, useCenterFirstOrder);

  return el(
    "article",
    {
      className: `rounded-3xl p-5 flex flex-col items-center justify-end text-center gap-2 border ${tokens.card} ${orderClasses} ${rankClasses} ${
        isMyTeam ? "ring-2 ring-indigo-400/70" : ""
      }`,
      dataset: {
        podiumSlot: String(slot),
        podiumRank: String(entry.rank),
        podiumTeamId: entry.team.id,
      },
    },
    entry.rank === 1 ? el("span", { className: "text-amber-300" }, icon(Crown, "w-7 h-7")) : null,
    el("div", {
      className: "text-3xl leading-none",
      text: medal,
      attrs: { "aria-hidden": "true" },
    }),
    el("div", {
      className: "text-xs font-bold text-slate-300",
      text: t("podium.rankLabel", { rank: formatRankOrdinal(entry.rank) }),
    }),
    el(
      "div",
      { className: "flex items-center justify-center gap-1.5 flex-wrap my-1" },
      ...entry.members.map((member) => createPlayerAvatarBadge(member, { size: "md" })),
    ),
    el(
      "h2",
      { className: `text-xl font-black break-words max-w-full ${tokens.headerText}` },
      el("bdi", { text: entry.team.name }),
    ),
    el(
      "p",
      { className: "text-xs font-semibold text-slate-300 max-w-full truncate" },
      ...buildIsolatedMemberRoster(entry.members),
    ),
    el("div", {
      className:
        "px-3.5 py-1 rounded-full bg-slate-950/75 border border-slate-700/80 text-base font-black text-amber-300 tabular-nums",
      text: t("podium.avgScore", { score: formatNumber(entry.averageScore) }),
    }),
  );
}

export function createPodiumStage(options: PodiumStageOptions): PodiumStageView {
  const {
    isTeamMode,
    podiumEntries,
    teamPodiumEntries,
    localPlayerId,
    localTeamId,
    soloMode,
    isNewBestScore,
    onTabChange,
  } = options;

  let activePodiumTab: PodiumViewTab = isTeamMode ? "team" : "individual";

  const podiumGrid = el("section", {
    id: "podium-grid",
    className: "",
    attrs: isTeamMode ? undefined : { "aria-label": t("podium.topThreeAria") },
  });

  const renderPodiumGrid = (): void => {
    if (isTeamMode && activePodiumTab === "team") {
      const teamFirstCount = teamPodiumEntries.filter((entry) => entry.rank === 1).length;
      const useTeamCenterFirst = teamPodiumEntries.length === 3 && teamFirstCount === 1;
      podiumGrid.className =
        teamPodiumEntries.length <= 1
          ? "grid grid-cols-1 max-w-sm mx-auto w-full gap-4 items-end pt-3"
          : teamPodiumEntries.length === 2
            ? "grid grid-cols-1 sm:grid-cols-2 max-w-2xl mx-auto w-full gap-4 items-end pt-3"
            : "grid grid-cols-1 sm:grid-cols-3 gap-4 items-end pt-3";
      podiumGrid.replaceChildren(
        ...teamPodiumEntries.map((entry, idx) =>
          buildTeamPodiumColumn(
            entry,
            (idx + 1) as 1 | 2 | 3,
            Boolean(localTeamId && entry.team.id === localTeamId),
            useTeamCenterFirst,
          ),
        ),
      );
      return;
    }

    const firstPlaceCount = podiumEntries.filter((entry) => entry.rank === 1).length;
    const useCenterFirstOrder = podiumEntries.length === 3 && firstPlaceCount === 1;
    podiumGrid.className =
      podiumEntries.length <= 1
        ? "grid grid-cols-1 max-w-sm mx-auto w-full gap-4 items-end pt-3"
        : podiumEntries.length === 2
          ? "grid grid-cols-1 sm:grid-cols-2 max-w-2xl mx-auto w-full gap-4 items-end pt-3"
          : "grid grid-cols-1 sm:grid-cols-3 gap-4 items-end pt-3";
    podiumGrid.replaceChildren(
      ...podiumEntries.map((entry, idx) => {
        const isMe = entry.player.id === localPlayerId;
        return buildPodiumColumn(
          entry,
          (idx + 1) as 1 | 2 | 3,
          isMe,
          useCenterFirstOrder,
          soloMode && isMe && Boolean(isNewBestScore),
        );
      }),
    );
  };

  renderPodiumGrid();

  let podiumTabBar: HTMLElement | null = null;

  if (isTeamMode) {
    const podiumTabs = createAccessibleTablist<PodiumViewTab>({
      id: "podium-view-tabs",
      className: "flex items-center justify-center gap-2",
      ariaLabel: t("podium.viewToggleAria"),
      value: activePodiumTab,
      panel: podiumGrid,
      activeTabClass:
        "min-h-[40px] px-4 rounded-xl bg-amber-400 text-slate-950 font-black text-xs sm:text-sm inline-flex items-center gap-1.5 transition",
      inactiveTabClass:
        "min-h-[40px] px-4 rounded-xl bg-slate-900/80 hover:bg-slate-800 border border-slate-700/80 text-slate-200 font-bold text-xs sm:text-sm inline-flex items-center gap-1.5 transition",
      tabs: [
        {
          value: "team",
          id: "btn-podium-tab-team",
          content: [icon(Users, "w-4 h-4 shrink-0"), el("span", { text: t("podium.teamTab") })],
        },
        {
          value: "individual",
          id: "btn-podium-tab-individual",
          content: [el("span", { text: t("podium.individualTab") })],
        },
      ],
      onChange: (nextTab) => {
        activePodiumTab = nextTab;
        renderPodiumGrid();
        onTabChange?.(nextTab);
      },
    });
    podiumTabBar = podiumTabs.element;
  }

  return {
    tabBar: podiumTabBar,
    grid: podiumGrid,
    getActiveTab: () => activePodiumTab,
  };
}
