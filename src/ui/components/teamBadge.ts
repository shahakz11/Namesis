/**
 * Shared visual tokens and squad badge pill component for Team Mode.
 * All color pairs are tuned for WCAG 2.2 AA contrast on Namesis's dark surfaces.
 */

import type { Player, Team, TeamColor } from "@/types";
import { type DomChild, el } from "../dom";

interface TeamCanvasColors {
  readonly cardTop: string;
  readonly cardBottom: string;
  readonly cardBorder: string;
  readonly accent: string;
  readonly headerText: string;
  readonly avatarTop: string;
  readonly avatarBottom: string;
}

interface TeamColorTokens {
  card: string;
  dot: string;
  headerText: string;
  badge: string;
  podiumBar: string;
  canvas: TeamCanvasColors;
}

const TEAM_COLOR_TOKENS: Record<TeamColor, TeamColorTokens> = {
  crimson: {
    card: "border-rose-500/35 bg-rose-500/10",
    dot: "bg-rose-400",
    headerText: "text-rose-200",
    badge: "border-rose-400/45 bg-rose-500/20 text-rose-100",
    podiumBar: "from-rose-500/30 to-rose-600/15 border-rose-400/45",
    canvas: {
      cardTop: "rgba(244, 63, 94, 0.34)",
      cardBottom: "rgba(24, 28, 52, 0.90)",
      cardBorder: "rgba(251, 113, 133, 0.58)",
      accent: "#fb7185",
      headerText: "#fecdd3",
      avatarTop: "rgba(244, 63, 94, 0.42)",
      avatarBottom: "rgba(136, 19, 55, 0.82)",
    },
  },
  cobalt: {
    card: "border-sky-500/35 bg-sky-500/10",
    dot: "bg-sky-400",
    headerText: "text-sky-200",
    badge: "border-sky-400/45 bg-sky-500/20 text-sky-100",
    podiumBar: "from-sky-500/30 to-sky-600/15 border-sky-400/45",
    canvas: {
      cardTop: "rgba(14, 165, 233, 0.34)",
      cardBottom: "rgba(24, 28, 52, 0.90)",
      cardBorder: "rgba(56, 189, 248, 0.58)",
      accent: "#38bdf8",
      headerText: "#bae6fd",
      avatarTop: "rgba(14, 165, 233, 0.42)",
      avatarBottom: "rgba(12, 74, 110, 0.82)",
    },
  },
  emerald: {
    card: "border-emerald-500/35 bg-emerald-500/10",
    dot: "bg-emerald-400",
    headerText: "text-emerald-200",
    badge: "border-emerald-400/45 bg-emerald-500/20 text-emerald-100",
    podiumBar: "from-emerald-500/30 to-emerald-600/15 border-emerald-400/45",
    canvas: {
      cardTop: "rgba(16, 185, 129, 0.34)",
      cardBottom: "rgba(24, 28, 52, 0.90)",
      cardBorder: "rgba(52, 211, 153, 0.58)",
      accent: "#34d399",
      headerText: "#a7f3d0",
      avatarTop: "rgba(16, 185, 129, 0.42)",
      avatarBottom: "rgba(6, 78, 59, 0.82)",
    },
  },
  amber: {
    card: "border-amber-500/35 bg-amber-500/10",
    dot: "bg-amber-400",
    headerText: "text-amber-200",
    badge: "border-amber-400/45 bg-amber-500/20 text-amber-100",
    podiumBar: "from-amber-500/30 to-amber-600/15 border-amber-400/45",
    canvas: {
      cardTop: "rgba(245, 158, 11, 0.34)",
      cardBottom: "rgba(24, 28, 52, 0.90)",
      cardBorder: "rgba(251, 191, 36, 0.58)",
      accent: "#fbbf24",
      headerText: "#fde68a",
      avatarTop: "rgba(245, 158, 11, 0.42)",
      avatarBottom: "rgba(120, 53, 15, 0.82)",
    },
  },
};

export function getTeamColorTokens(color: TeamColor): TeamColorTokens {
  return TEAM_COLOR_TOKENS[color] ?? TEAM_COLOR_TOKENS.crimson;
}

export function createTeamBadge(
  team: Team,
  options?: { compact?: boolean; prefix?: string },
): HTMLSpanElement {
  const tokens = getTeamColorTokens(team.color);
  const compact = options?.compact === true;
  return el(
    "span",
    {
      className: `inline-flex items-center gap-1.5 rounded-full border font-bold leading-none ${
        compact ? "px-2 py-0.5 text-[11px]" : "px-2.5 py-1 text-xs"
      } ${tokens.badge}`,
    },
    el("span", {
      className: `rounded-full shrink-0 ${compact ? "w-1.5 h-1.5" : "w-2 h-2"} ${tokens.dot}`,
      attrs: { "aria-hidden": "true" },
    }),
    el(
      "span",
      { className: "truncate max-w-[11rem]" },
      options?.prefix ? `${options.prefix}: ` : null,
      el("bdi", { text: team.name }),
    ),
  );
}

/**
 * Builds `<bdi>`-isolated member nicknames separated by `" · "` so mixed-script
 * squad rosters preserve visual reading order in both RTL and LTR layouts.
 */
export function buildIsolatedMemberRoster(members: readonly Player[]): DomChild[] {
  const children: DomChild[] = [];
  for (let i = 0; i < members.length; i += 1) {
    if (i > 0) children.push(" · ");
    const member = members[i];
    if (member) {
      children.push(el("bdi", { text: member.nickname }));
    }
  }
  return children;
}
