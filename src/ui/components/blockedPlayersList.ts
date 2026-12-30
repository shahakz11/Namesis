/**
 * Shared host-only blocked players list renderer and countdown refresh controller
 * used by both the Lobby banner (`src/ui/screens/lobby.ts`) and the mid-match
 * Blocked Players modal (`src/ui/modals.ts`).
 */

import { TriangleAlert } from "lucide";
import { t } from "@/i18n";
import { el, icon } from "../dom";

export interface BlockedPlayerInfo {
  playerId: string;
  nickname: string;
  expiresAt: number;
}

export type BlockedPlayersListVariant = "modal" | "banner";

export interface BlockedPlayersListControllerOptions {
  initialBlockedPlayers?: readonly BlockedPlayerInfo[];
  variant: BlockedPlayersListVariant;
  unblockAllButtonId: string;
  maxRefreshMs: number;
  minRefreshMs?: number;
  onEmpty: () => void;
  onRender: (headerRow: HTMLElement, rowsList: HTMLElement) => void;
  onUnblockPlayer?: (playerId: string) => void;
  onUnblockAllPlayers?: () => void;
}

export interface BlockedPlayersListController {
  update: (blockedPlayers: readonly BlockedPlayerInfo[]) => void;
  render: () => void;
  dispose: () => void;
}

/**
 * Formats the remaining temporary-block duration using the shared 45-second
 * threshold between "< 1 min" and "1 min".
 */
export const formatBlockedRemainingLabel = (expiresAt: number, now: number): string => {
  const remainingMs = Math.max(0, expiresAt - now);
  const remainingMin = Math.ceil(remainingMs / 60_000);
  if (remainingMin <= 1) {
    return remainingMs <= 45_000 ? t("lobby.blocked.lessThanMin") : t("lobby.blocked.oneMin");
  }
  return t("lobby.blocked.manyMins", { mins: remainingMin });
};

/**
 * Creates a controller that filters active blocked players, renders the header
 * and per-player unblock rows for either the modal or lobby banner variant, and
 * schedules a capped refresh timer until the next expiry or disposal.
 */
export function createBlockedPlayersListController(
  options: BlockedPlayersListControllerOptions,
): BlockedPlayersListController {
  const minRefreshMs = options.minRefreshMs ?? 0;
  let currentBlocked: BlockedPlayerInfo[] = [...(options.initialBlockedPlayers ?? [])];
  let refreshTimer: number | null = null;
  let disposed = false;

  const clearRefreshTimer = (): void => {
    if (refreshTimer !== null && typeof window !== "undefined") {
      window.clearTimeout(refreshTimer);
      refreshTimer = null;
    }
  };

  const render = (): void => {
    clearRefreshTimer();
    if (disposed) {
      return;
    }

    const now = Date.now();
    const active = currentBlocked.filter((entry) => entry.expiresAt > now);
    currentBlocked = active;

    if (active.length === 0) {
      options.onEmpty();
      return;
    }

    const isModal = options.variant === "modal";

    const headerActions =
      active.length >= 2 && options.onUnblockAllPlayers
        ? el(
            "button",
            {
              id: options.unblockAllButtonId,
              className: isModal
                ? "min-h-[44px] px-3.5 rounded-full bg-amber-400/15 hover:bg-amber-400/25 border border-amber-400/35 text-amber-200 font-bold text-xs active:scale-95 transition shrink-0 inline-flex items-center justify-center whitespace-nowrap"
                : "min-h-[44px] px-3 rounded-full bg-amber-400/15 hover:bg-amber-400/25 border border-amber-400/35 text-amber-200 font-bold text-xs active:scale-95 transition shrink-0 inline-flex items-center justify-center whitespace-nowrap",
              attrs: {
                type: "button",
                "aria-label": t("lobby.blocked.unblockAllAria"),
              },
              on: {
                click: () => {
                  options.onUnblockAllPlayers?.();
                },
              },
            },
            t("lobby.blocked.unblockAll"),
          )
        : null;

    const headingLabel = el("span", {
      className: "text-xs font-bold text-amber-300",
      text: t("lobby.blocked.heading", { count: active.length }),
    });

    const headerRow = el(
      "div",
      { className: "flex items-center justify-between gap-2" },
      isModal
        ? headingLabel
        : el(
            "div",
            { className: "flex items-center gap-1.5 min-w-0" },
            icon(TriangleAlert, "w-4 h-4 text-amber-400 shrink-0"),
            headingLabel,
          ),
      headerActions,
    );

    const rowsList = el(
      "ul",
      { className: isModal ? "space-y-2" : "space-y-1.5" },
      ...active.map((entry) => {
        const remainingLabel = formatBlockedRemainingLabel(entry.expiresAt, now);
        const rowLabel = isModal
          ? el(
              "span",
              {
                className:
                  "inline-flex items-center gap-1.5 min-w-0 text-sm font-semibold text-amber-100",
              },
              el("bdi", { className: "truncate", text: entry.nickname }),
              el("span", {
                className: "text-xs font-medium text-amber-200/80 shrink-0",
                text: `· ${remainingLabel}`,
              }),
            )
          : el("span", {
              className: "text-xs font-medium text-amber-100/90 truncate ps-5",
              text: `${entry.nickname} · ${remainingLabel}`,
            });

        return el(
          "li",
          {
            className: isModal
              ? "flex items-center justify-between gap-2.5 rounded-xl bg-amber-500/10 border border-amber-400/25 px-3 py-2"
              : "flex items-center justify-between gap-2",
            dataset: { blockedPlayerId: entry.playerId },
          },
          rowLabel,
          el(
            "button",
            {
              className:
                "min-h-[44px] px-3.5 rounded-full bg-amber-400/20 hover:bg-amber-400/30 border border-amber-400/40 text-amber-200 font-bold text-xs active:scale-95 transition shrink-0 inline-flex items-center justify-center whitespace-nowrap",
              attrs: {
                type: "button",
                "aria-label": t("lobby.blocked.unblockAria", { nickname: entry.nickname }),
              },
              dataset: { unblockPlayerId: entry.playerId },
              on: {
                click: () => {
                  options.onUnblockPlayer?.(entry.playerId);
                },
              },
            },
            t("lobby.blocked.unblock"),
          ),
        );
      }),
    );

    options.onRender(headerRow, rowsList);

    if (typeof window !== "undefined") {
      const soonestExpiryMs = active.reduce(
        (min, entry) => Math.min(min, Math.max(0, entry.expiresAt - now)),
        Number.POSITIVE_INFINITY,
      );
      const nextDelayMs = Math.min(
        options.maxRefreshMs,
        Math.max(minRefreshMs, soonestExpiryMs + 50),
      );
      refreshTimer = window.setTimeout(() => {
        refreshTimer = null;
        if (!disposed) {
          render();
        }
      }, nextDelayMs);
    }
  };

  const update = (blockedPlayers: readonly BlockedPlayerInfo[]): void => {
    currentBlocked = [...blockedPlayers];
    if (!disposed) {
      render();
    }
  };

  const dispose = (): void => {
    disposed = true;
    clearRefreshTimer();
  };

  return {
    update,
    render,
    dispose,
  };
}
