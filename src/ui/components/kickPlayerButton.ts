/**
 * Shared 44px host kick-player button and two-tap inline confirmation helper
 * used across Lobby, Input, Results, and Podium screens.
 */

import { X } from "lucide";
import { registerHeCatalog, t } from "@/i18n";
import { deferredHeCatalog } from "@/i18n/deferredHe";
import type { Player } from "@/types";
import { el, icon } from "../dom";

registerHeCatalog(deferredHeCatalog);

export const KICK_CONFIRM_TIMEOUT_MS = 0;

export const KICK_ARMED_ROW_CLASS =
  "bg-rose-950/25 border-rose-400/50 shadow-[0_0_16px_rgba(244,63,94,0.12)]";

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
 * Connected human players always require two-tap confirmation before kicking.
 * Bots and disconnected players may be removed immediately in one tap.
 */
export function requiresKickConfirmation(player: Player): boolean {
  return !player.isHost && !player.isBot && player.connected;
}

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
        "aria-label": t("kR", { nickname: options.nickname }),
        title: options.title,
      },
      dataset: options.dataset,
      on: { click: options.onClick },
    },
    icon(X, "w-4 h-4"),
  );
}

export interface KickConfirmStateChange {
  reason: "arm" | "cancel" | "timeout";
  armedPlayerId: string | null;
  previousPlayerId: string | null;
  focusConfirmForId?: string;
  focusKickForId?: string;
}

export interface KickConfirmationControllerOptions {
  enabled: boolean;
  container: HTMLElement;
  getArmedRow: (playerId: string) => Element | null;
  onStateChange: (change: KickConfirmStateChange) => void;
  timeoutMs?: number;
}

export interface KickConfirmationController {
  getArmedPlayerId: () => string | null;
  isArmed: (playerId: string) => boolean;
  arm: (playerId: string) => void;
  cancel: (options?: { restoreFocus?: boolean }) => void;
  confirm: (playerId: string, onKick: (id: string) => void) => void;
  reset: () => void;
  reconcile: (players: readonly Player[]) => boolean;
  applyFocus: (container: HTMLElement, focusConfirmForId?: string, focusKickForId?: string) => void;
  dispose: () => void;
}

/**
 * Shared state controller for two-tap inline kick confirmation.
 * Handles arming, optional timeout disarmament (disabled by default via timeoutMs = 0),
 * Escape cancellation, and outside pointerdown dismissal.
 */
export function createKickConfirmationController(
  options: KickConfirmationControllerOptions,
): KickConfirmationController {
  const timeoutMs = options.timeoutMs ?? KICK_CONFIRM_TIMEOUT_MS;
  let armedPlayerId: string | null = null;
  let disarmTimer: number | null = null;

  const clearDisarmTimer = (): void => {
    if (disarmTimer !== null && typeof window !== "undefined") {
      window.clearTimeout(disarmTimer);
      disarmTimer = null;
    }
  };

  const reset = (): void => {
    clearDisarmTimer();
    armedPlayerId = null;
  };

  const isFocusInsideArmedRow = (playerId: string): boolean => {
    if (typeof document === "undefined" || !(document.activeElement instanceof Node)) {
      return false;
    }
    const armedRow = options.getArmedRow(playerId);
    return Boolean(armedRow?.contains(document.activeElement));
  };

  const cancel = (cancelOptions?: { restoreFocus?: boolean }): void => {
    if (armedPlayerId === null) return;
    const previousPlayerId = armedPlayerId;
    const shouldRestoreFocus = Boolean(cancelOptions?.restoreFocus);
    reset();
    options.onStateChange({
      reason: "cancel",
      armedPlayerId: null,
      previousPlayerId,
      focusKickForId: shouldRestoreFocus ? previousPlayerId : undefined,
    });
  };

  const arm = (playerId: string): void => {
    const previousPlayerId = armedPlayerId;
    clearDisarmTimer();
    armedPlayerId = playerId;

    if (typeof window !== "undefined" && timeoutMs > 0) {
      disarmTimer = window.setTimeout(() => {
        disarmTimer = null;
        if (armedPlayerId !== playerId) return;
        const shouldRestoreFocus = isFocusInsideArmedRow(playerId);
        armedPlayerId = null;
        options.onStateChange({
          reason: "timeout",
          armedPlayerId: null,
          previousPlayerId: playerId,
          focusKickForId: shouldRestoreFocus ? playerId : undefined,
        });
      }, timeoutMs);
    }

    options.onStateChange({
      reason: "arm",
      armedPlayerId: playerId,
      previousPlayerId,
      focusConfirmForId: playerId,
    });
  };

  const confirm = (playerId: string, onKick: (id: string) => void): void => {
    reset();
    onKick(playerId);
  };

  const reconcile = (players: readonly Player[]): boolean => {
    if (armedPlayerId === null) return false;
    const target = players.find((p) => p.id === armedPlayerId);
    if (!target || !requiresKickConfirmation(target)) {
      reset();
      return true;
    }
    return false;
  };

  const applyFocus = (
    container: HTMLElement,
    focusConfirmForId?: string,
    focusKickForId?: string,
  ): void => {
    if (focusConfirmForId) {
      container
        .querySelector<HTMLButtonElement>(`[data-confirm-kick-player-id="${focusConfirmForId}"]`)
        ?.focus();
    } else if (focusKickForId) {
      container
        .querySelector<HTMLButtonElement>(`[data-kick-player-id="${focusKickForId}"]`)
        ?.focus();
    }
  };

  const handleDocumentPointerDown = (ev: Event): void => {
    if (armedPlayerId === null) return;
    const armedRow = options.getArmedRow(armedPlayerId);
    if (armedRow && ev.target instanceof Node && armedRow.contains(ev.target)) {
      return;
    }
    cancel({ restoreFocus: false });
  };

  const handleDocumentKeyDown = (ev: KeyboardEvent): void => {
    if (ev.key !== "Escape" || armedPlayerId === null) return;
    if (typeof document !== "undefined" && document.querySelector("dialog[open]")) {
      return;
    }
    const focusInsideRow = isFocusInsideArmedRow(armedPlayerId);
    const activeTag =
      typeof document !== "undefined" && document.activeElement instanceof HTMLElement
        ? document.activeElement.tagName
        : "";
    if (!focusInsideRow && (activeTag === "INPUT" || activeTag === "TEXTAREA")) {
      return;
    }
    ev.preventDefault();
    ev.stopPropagation();
    cancel({ restoreFocus: focusInsideRow });
  };

  if (options.enabled && typeof document !== "undefined") {
    document.addEventListener("pointerdown", handleDocumentPointerDown);
    document.addEventListener("keydown", handleDocumentKeyDown);
  }

  return {
    getArmedPlayerId: () => armedPlayerId,
    isArmed: (playerId: string) => armedPlayerId === playerId,
    arm,
    cancel,
    confirm,
    reset,
    reconcile,
    applyFocus,
    dispose: () => {
      reset();
      if (options.enabled && typeof document !== "undefined") {
        document.removeEventListener("pointerdown", handleDocumentPointerDown);
        document.removeEventListener("keydown", handleDocumentKeyDown);
      }
    },
  };
}

export interface KickPlayerControlsOptions {
  player: Player;
  controller: KickConfirmationController;
  onKick: (playerId: string) => void;
  buttonExtraClassName?: string;
  armedGroupExtraClassName?: string;
  title?: string;
  disconnectedAriaLabel?: string;
  disconnectedTitle?: string;
  disconnectedExtraClassName?: string;
}

/**
 * Renders either a single-tap X button (for bots / disconnected players),
 * a two-tap arming X button (for connected humans), or the armed inline
 * "אשר הסרה" + "ביטול" pill controls with 44px minimum touch targets.
 */
export function createKickPlayerControls(options: KickPlayerControlsOptions): HTMLElement {
  const { player, controller, onKick } = options;
  const needsConfirm = requiresKickConfirmation(player);

  if (!needsConfirm) {
    const isDisconnectedHuman = !player.connected && !player.isBot;
    if (isDisconnectedHuman && options.disconnectedAriaLabel) {
      const className = [
        "min-h-[44px] min-w-[44px] shrink-0 rounded-xl hover:bg-rose-500/25 text-rose-200 inline-flex items-center justify-center transition",
        options.disconnectedExtraClassName ?? options.buttonExtraClassName,
      ]
        .filter(Boolean)
        .join(" ");
      return el(
        "button",
        {
          className,
          attrs: {
            type: "button",
            "aria-label": options.disconnectedAriaLabel,
            title: options.disconnectedTitle ?? options.title,
          },
          dataset: { kickBtn: "true", kickPlayerId: player.id },
          on: {
            click: () => {
              controller.reset();
              onKick(player.id);
            },
          },
        },
        icon(X, "w-4 h-4"),
      );
    }

    return createKickPlayerButton({
      nickname: player.nickname,
      dataset: { kickBtn: "true", kickPlayerId: player.id },
      extraClassName: options.buttonExtraClassName,
      title: options.title,
      onClick: () => {
        controller.reset();
        onKick(player.id);
      },
    });
  }

  if (controller.isArmed(player.id)) {
    const groupClass = [
      "inline-flex items-center gap-1.5 shrink-0",
      options.armedGroupExtraClassName,
    ]
      .filter(Boolean)
      .join(" ");

    return el(
      "div",
      {
        className: groupClass,
        dataset: { kickConfirmGroup: player.id },
      },
      el(
        "button",
        {
          className:
            "min-h-[44px] px-3.5 rounded-full btn-action-danger border border-rose-400/60 text-white font-bold text-xs shadow-md shadow-rose-600/30 active:scale-95 inline-flex items-center justify-center whitespace-nowrap transition",
          attrs: {
            type: "button",
            "aria-label": t("kCA", { nickname: player.nickname }),
          },
          dataset: { kickBtn: "true", confirmKickPlayerId: player.id },
          on: {
            click: () => {
              controller.confirm(player.id, onKick);
            },
          },
        },
        t("kC"),
      ),
      el(
        "button",
        {
          className:
            "min-h-[44px] px-3 rounded-full bg-slate-800/90 hover:bg-slate-700 border border-white/15 text-slate-100 font-semibold text-xs active:scale-95 inline-flex items-center justify-center whitespace-nowrap transition",
          attrs: {
            type: "button",
            "aria-label": t("kXA", { nickname: player.nickname }),
          },
          dataset: { cancelKickPlayerId: player.id },
          on: {
            click: () => {
              controller.cancel({ restoreFocus: true });
            },
          },
        },
        t("kX"),
      ),
    );
  }

  return createKickPlayerButton({
    nickname: player.nickname,
    dataset: { kickBtn: "true", kickPlayerId: player.id },
    extraClassName: options.buttonExtraClassName,
    title: options.title,
    onClick: () => {
      controller.arm(player.id);
    },
  });
}

/**
 * Computes a deterministic signature of standings/leaderboard players and the currently
 * armed kick-confirmation player ID so unchanged post-round list renders can be skipped.
 */
export function getStandingsKickSignature(
  players: readonly Player[],
  armedPlayerId: string | null,
): string {
  return `${armedPlayerId ?? ""}\n${[...players]
    .sort((a, b) => a.id.localeCompare(b.id))
    .map(
      (p) =>
        `${p.id}|${p.nickname}|${p.score}|${p.bestRarityCount ?? ""}|${p.firstPlaceCount}|${p.isHost ? 1 : 0}|${p.isBot ? 1 : 0}|${p.connected ? 1 : 0}|${p.ready ? 1 : 0}|${p.avatarEmoji ?? ""}|${p.avatarColor ?? ""}|${p.botEmoji ?? ""}`,
    )
    .join("\n")}`;
}

export interface StandingsKickReconcileOptions {
  players: readonly Player[];
  controller: KickConfirmationController;
  lastSignature: string | null;
  focusConfirmForId?: string;
  focusKickForId?: string;
}

export interface StandingsKickReconcileResult {
  shouldRender: boolean;
  signature: string;
}

/**
 * Reconciles kick confirmation state against the latest players list and computes
 * whether a standings/leaderboard list needs to re-render.
 * Always renders when `focusConfirmForId` or `focusKickForId` is set, even if the
 * signature did not change.
 */
export function reconcileStandingsKickRender(
  options: StandingsKickReconcileOptions,
): StandingsKickReconcileResult {
  const { players, controller, lastSignature, focusConfirmForId, focusKickForId } = options;
  controller.reconcile(players);
  const signature = getStandingsKickSignature(players, controller.getArmedPlayerId());
  const shouldRender =
    signature !== lastSignature || Boolean(focusConfirmForId) || Boolean(focusKickForId);
  return { shouldRender, signature };
}

export interface StandingsKickControlsOptions {
  player: Player;
  canHostKick: boolean;
  controller: KickConfirmationController;
  onKick: (playerId: string) => void;
}

export interface StandingsKickControlsResult {
  isArmed: boolean;
  controls: HTMLElement | null;
}

/**
 * Builds host kick controls for a standings/leaderboard row using the shared compact
 * spacing and localized title, guarded by `canHostKick && !player.isHost`.
 */
export function createStandingsKickControls(
  options: StandingsKickControlsOptions,
): StandingsKickControlsResult {
  const { player, canHostKick, controller, onKick } = options;
  if (!canHostKick || player.isHost) {
    return { isArmed: false, controls: null };
  }
  return {
    isArmed: controller.isArmed(player.id),
    controls: createKickPlayerControls({
      player,
      controller,
      onKick,
      buttonExtraClassName: "-my-1.5 -me-1.5",
      armedGroupExtraClassName: "-my-1.5 -me-1",
      title: t("results.kickPlayerTitle"),
    }),
  };
}
