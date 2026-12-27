/**
 * Shared 44px host kick-player icon button used across Lobby, Results, and Podium screens.
 */

import { X } from "lucide";
import { el, icon } from "../dom";

export interface KickPlayerButtonOptions {
  nickname: string;
  onClick: () => void;
  dataset: Record<string, string | undefined>;
  extraClassName?: string;
  title?: string;
}

const KICK_PLAYER_BUTTON_BASE_CLASS =
  "min-h-[44px] min-w-[44px] shrink-0 rounded-xl text-slate-300 hover:text-rose-200 hover:bg-rose-500/20 inline-flex items-center justify-center transition";

/**
 * Builds the standard 44x44px X-icon button for removing a player from the room.
 */
export function createKickPlayerButton(options: KickPlayerButtonOptions): HTMLButtonElement {
  const className = [KICK_PLAYER_BUTTON_BASE_CLASS, options.extraClassName]
    .filter(Boolean)
    .join(" ");

  return el(
    "button",
    {
      className,
      attrs: {
        type: "button",
        "aria-label": `הסרת שחקן ${options.nickname}`,
        title: options.title,
      },
      dataset: options.dataset,
      on: { click: options.onClick },
    },
    icon(X, "w-4 h-4"),
  );
}
