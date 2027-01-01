/**
 * Shared visual tokens and squad badge pill component for Team Mode.
 * All color pairs are tuned for WCAG 2.2 AA contrast on Namesis's dark surfaces.
 */

import type { Player, Team, TeamColor } from "@/types";
import { type DomChild, el } from "../dom";

interface TeamColorTokens {
  card: string;
  dot: string;
  headerText: string;
  badge: string;
  podiumBar: string;
}

const TEAM_COLOR_TOKENS: Record<TeamColor, TeamColorTokens> = {
  crimson: {
    card: "border-rose-500/35 bg-rose-500/10",
    dot: "bg-rose-400",
    headerText: "text-rose-200",
    badge: "border-rose-400/45 bg-rose-500/20 text-rose-100",
    podiumBar: "from-rose-500/30 to-rose-600/15 border-rose-400/45",
  },
  cobalt: {
    card: "border-sky-500/35 bg-sky-500/10",
    dot: "bg-sky-400",
    headerText: "text-sky-200",
    badge: "border-sky-400/45 bg-sky-500/20 text-sky-100",
    podiumBar: "from-sky-500/30 to-sky-600/15 border-sky-400/45",
  },
  emerald: {
    card: "border-emerald-500/35 bg-emerald-500/10",
    dot: "bg-emerald-400",
    headerText: "text-emerald-200",
    badge: "border-emerald-400/45 bg-emerald-500/20 text-emerald-100",
    podiumBar: "from-emerald-500/30 to-emerald-600/15 border-emerald-400/45",
  },
  amber: {
    card: "border-amber-500/35 bg-amber-500/10",
    dot: "bg-amber-400",
    headerText: "text-amber-200",
    badge: "border-amber-400/45 bg-amber-500/20 text-amber-100",
    podiumBar: "from-amber-500/30 to-amber-600/15 border-amber-400/45",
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
