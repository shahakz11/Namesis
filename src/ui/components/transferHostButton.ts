/**
 * Shared 44px host-transfer ("Make Host") button and two-tap inline confirmation
 * helper used across Lobby, Input, Results, and Podium screens.
 */

import { Crown } from "lucide";
import { t } from "@/i18n";
import type { Player } from "@/types";
import { el, icon } from "../dom";

export const TRANSFER_ARMED_ROW_CLASS =
  "bg-amber-950/20 border-amber-400/50 shadow-[0_0_16px_rgba(245,158,11,0.12)]";

interface TransferEligibilityContext {
  isHost: boolean;
  soloMode?: boolean;
  dailyChallenge?: boolean;
  relayFailoverActive?: boolean;
  hasOnTransferHost?: boolean;
}

/**
 * Only connected human non-host players are eligible to receive host ownership.
 * When room context is supplied, also enforces host role, non-solo/non-daily,
 * active relay failover, and a wired transfer callback.
 */
export function isTransferEligiblePlayer(
  player: Player,
  context?: TransferEligibilityContext,
): boolean {
  if (context) {
    if (
      !context.isHost ||
      context.soloMode ||
      context.dailyChallenge ||
      !context.relayFailoverActive ||
      !context.hasOnTransferHost
    ) {
      return false;
    }
  }
  return !player.isHost && !player.isBot && player.connected;
}

interface TransferConfirmStateChange {
  reason: "arm" | "cancel";
  armedPlayerId: string | null;
  previousPlayerId: string | null;
  focusConfirmForId?: string;
  focusTriggerForId?: string;
}

interface TransferHostConfirmationControllerOptions {
  enabled: boolean;
  container: HTMLElement;
  getArmedRow: (playerId: string) => Element | null;
  onStateChange: (change: TransferConfirmStateChange) => void;
}

interface TransferHostConfirmationController {
  getArmedPlayerId: () => string | null;
  isArmed: (playerId: string) => boolean;
  arm: (playerId: string) => void;
  cancel: (options?: { restoreFocus?: boolean }) => void;
  confirm: (playerId: string, onTransferHost: (id: string) => void) => void;
  reset: () => void;
  reconcile: (players: readonly Player[], isEligible?: (player: Player) => boolean) => boolean;
  applyFocus: (
    container: HTMLElement,
    focusConfirmForId?: string,
    focusTriggerForId?: string,
  ) => void;
  dispose: () => void;
}

/**
 * Shared state controller for two-tap inline host-transfer confirmation.
 * Handles arming, Escape cancellation, outside pointerdown dismissal,
 * focus restoration, and target-disconnect reconciliation.
 */
export function createTransferHostConfirmationController(
  options: TransferHostConfirmationControllerOptions,
): TransferHostConfirmationController {
  let armedPlayerId: string | null = null;

  const reset = (): void => {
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
      focusTriggerForId: shouldRestoreFocus ? previousPlayerId : undefined,
    });
  };

  const arm = (playerId: string): void => {
    const previousPlayerId = armedPlayerId;
    armedPlayerId = playerId;
    options.onStateChange({
      reason: "arm",
      armedPlayerId: playerId,
      previousPlayerId,
      focusConfirmForId: playerId,
    });
  };

  const confirm = (playerId: string, onTransferHost: (id: string) => void): void => {
    reset();
    onTransferHost(playerId);
  };

  const reconcile = (
    players: readonly Player[],
    isEligible: (player: Player) => boolean = (p) => isTransferEligiblePlayer(p),
  ): boolean => {
    if (armedPlayerId === null) return false;
    const target = players.find((p) => p.id === armedPlayerId);
    if (!target || !isEligible(target)) {
      reset();
      return true;
    }
    return false;
  };

  const applyFocus = (
    container: HTMLElement,
    focusConfirmForId?: string,
    focusTriggerForId?: string,
  ): void => {
    if (focusConfirmForId) {
      container
        .querySelector<HTMLButtonElement>(`[data-confirm-transfer-host-id="${focusConfirmForId}"]`)
        ?.focus();
    } else if (focusTriggerForId) {
      container
        .querySelector<HTMLButtonElement>(`[data-transfer-host-player-id="${focusTriggerForId}"]`)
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

/**
 * Renders the localized inline transfer confirmation prompt ("Transfer host to Maya?")
 * with `<bdi>` isolation around the player's nickname.
 */
export function createTransferConfirmPrompt(nickname: string): HTMLElement {
  const parts = t("lobby.transferConfirmPrompt", { nickname: "\u0000" }).split("\u0000");
  return el(
    "div",
    {
      className: "text-xs font-medium text-amber-300/90",
      dataset: { transferConfirmPrompt: "true" },
    },
    parts[0] ?? "",
    el("bdi", { className: "font-bold", text: nickname }),
    parts[1] ?? "",
  );
}

interface TransferHostControlsOptions {
  player: Player;
  controller: TransferHostConfirmationController;
  onTransferHost: (playerId: string) => void;
  variant?: "labeled" | "compact";
  buttonExtraClassName?: string;
  armedGroupExtraClassName?: string;
}

/**
 * Renders either the Make Host trigger button (labeled pill or compact 44px crown icon)
 * or the armed inline Confirm + Cancel buttons with 44px minimum touch targets.
 */
export function createTransferHostControls(options: TransferHostControlsOptions): HTMLElement {
  const { player, controller, onTransferHost, variant = "labeled" } = options;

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
        dataset: { transferConfirmGroup: "true" },
      },
      el(
        "button",
        {
          className:
            "min-h-[44px] px-3 rounded-xl bg-amber-500 hover:bg-amber-400 text-slate-950 text-xs font-extrabold inline-flex items-center justify-center transition-colors active:scale-95 whitespace-nowrap",
          attrs: {
            type: "button",
            "aria-label": t("lobby.transferConfirmAria", { nickname: player.nickname }),
          },
          dataset: { confirmTransferHostId: player.id },
          on: {
            click: () => {
              controller.confirm(player.id, onTransferHost);
            },
          },
        },
        t("lobby.transferConfirmBtn"),
      ),
      el(
        "button",
        {
          className:
            "min-h-[44px] px-3 rounded-xl bg-slate-700/80 hover:bg-slate-600 text-slate-100 text-xs font-bold inline-flex items-center justify-center transition-colors active:scale-95 whitespace-nowrap",
          attrs: {
            type: "button",
            "aria-label": t("lobby.transferCancelAria", { nickname: player.nickname }),
          },
          dataset: { cancelTransferHostId: player.id },
          on: {
            click: () => {
              controller.cancel({ restoreFocus: true });
            },
          },
        },
        t("lobby.transferCancelBtn"),
      ),
    );
  }

  if (variant === "compact") {
    const compactClass = [
      "min-h-[44px] min-w-[44px] shrink-0 rounded-xl text-amber-300/90 hover:text-amber-200 hover:bg-amber-500/20 inline-flex items-center justify-center transition",
      options.buttonExtraClassName,
    ]
      .filter(Boolean)
      .join(" ");

    return el(
      "button",
      {
        className: compactClass,
        attrs: {
          type: "button",
          "aria-label": t("lobby.makeHostAria", { nickname: player.nickname }),
          title: t("lobby.makeHost"),
        },
        dataset: {
          transferHostBtn: "true",
          transferHostPlayerId: player.id,
        },
        on: {
          click: () => {
            controller.arm(player.id);
          },
        },
      },
      icon(Crown, "w-4 h-4"),
    );
  }

  const labeledClass = [
    "min-h-[44px] inline-flex items-center gap-1.5 px-3 rounded-xl bg-amber-500/15 hover:bg-amber-500/25 border border-amber-400/35 text-amber-200 text-xs font-bold transition-colors shrink-0 whitespace-nowrap active:scale-95",
    options.buttonExtraClassName,
  ]
    .filter(Boolean)
    .join(" ");

  return el(
    "button",
    {
      className: labeledClass,
      attrs: {
        type: "button",
        "aria-label": t("lobby.makeHostAria", { nickname: player.nickname }),
      },
      dataset: {
        transferHostBtn: "true",
        transferHostPlayerId: player.id,
      },
      on: {
        click: () => {
          controller.arm(player.id);
        },
      },
    },
    icon(Crown, "w-3.5 h-3.5 text-amber-300 shrink-0"),
    el("span", { text: t("lobby.makeHost") }),
  );
}

interface StandingsTransferControlsOptions {
  player: Player;
  canHostTransfer: boolean;
  controller: TransferHostConfirmationController;
  onTransferHost: (playerId: string) => void;
}

interface StandingsTransferControlsResult {
  isArmed: boolean;
  controls: HTMLElement | null;
}

/**
 * Builds host-transfer controls for a standings/leaderboard row using shared compact
 * vertical spacing, guarded by `canHostTransfer && isTransferEligiblePlayer(player)`.
 */
export function createStandingsTransferControls(
  options: StandingsTransferControlsOptions,
): StandingsTransferControlsResult {
  const { player, canHostTransfer, controller, onTransferHost } = options;
  if (!canHostTransfer || !isTransferEligiblePlayer(player)) {
    return { isArmed: false, controls: null };
  }
  return {
    isArmed: controller.isArmed(player.id),
    controls: createTransferHostControls({
      player,
      controller,
      onTransferHost,
      variant: "labeled",
      buttonExtraClassName: "-my-1.5",
      armedGroupExtraClassName: "-my-1.5 -me-1",
    }),
  };
}
