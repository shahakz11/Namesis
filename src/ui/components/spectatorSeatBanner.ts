import { LoaderCircle, UserPlus, Users } from "lucide";
import { t } from "@/i18n";
import { MAX_PLAYERS_PER_ROOM, type RoomState } from "@/types";
import { el, icon, setDisabledPreservingFocus, transferFocusIfContained } from "../dom";

type SpectatorSeatBannerCopyVariant = "nextRound" | "nextRematch";

interface SpectatorSeatBannerOptions {
  layout?: "stacked" | "compact";
  copyVariant?: SpectatorSeatBannerCopyVariant;
  onClaimSeat: () => boolean | undefined;
  getFocusFallback?: () => HTMLElement | null;
}

interface SpectatorSeatBannerHandle {
  element: HTMLElement;
  sync: (room: RoomState) => void;
  resetPending: () => void;
}

export function createSpectatorSeatBanner(
  initialRoom: RoomState,
  options: SpectatorSeatBannerOptions,
): SpectatorSeatBannerHandle {
  const layout = options.layout ?? "stacked";
  const copyVariant = options.copyVariant ?? "nextRound";
  const titleText =
    copyVariant === "nextRematch"
      ? t("match.spectator.rematchOpenSeatTitle")
      : t("match.spectator.openSeatTitle");
  const joinLabel =
    copyVariant === "nextRematch"
      ? t("match.spectator.joinNextRematch")
      : t("match.spectator.joinNextRound");
  const bannerAriaLabel =
    copyVariant === "nextRematch"
      ? t("match.spectator.rematchBannerAria")
      : t("match.spectator.bannerAria");
  let isPending = false;
  let pendingFocusTarget: HTMLElement | null = null;
  let lastPlayerCount = -1;
  let lastCanClaim: boolean | null = null;
  let latestRoom = initialRoom;

  const titleEl = el("h2", {
    id: "spectator-open-seat-title",
    className: "text-sm sm:text-base font-black text-white leading-snug",
    text: titleText,
    attrs: { tabindex: "-1" },
  });

  const subtitleEl = el("p", {
    id: "spectator-open-seat-subtitle",
    className: "text-xs sm:text-sm text-slate-300 leading-snug tabular-nums",
  });

  const btnIconSlot = el(
    "span",
    { className: "inline-flex items-center justify-center shrink-0" },
    icon(UserPlus, "w-5 h-5"),
  );
  const btnLabelEl = el("span", { text: joinLabel });

  const buttonClass =
    layout === "compact"
      ? "w-full sm:w-auto min-h-[48px] rounded-full bg-cyan-400 hover:bg-cyan-300 text-slate-950 font-black text-sm sm:text-base px-5 inline-flex items-center justify-center gap-2 shadow-[0_0_24px_rgba(34,211,238,0.28)] active:scale-[0.98] transition disabled:opacity-50 disabled:pointer-events-none shrink-0"
      : "w-full min-h-[48px] rounded-full bg-cyan-400 hover:bg-cyan-300 text-slate-950 font-black text-sm sm:text-base px-5 inline-flex items-center justify-center gap-2 shadow-[0_0_24px_rgba(34,211,238,0.28)] active:scale-[0.98] transition disabled:opacity-50 disabled:pointer-events-none";

  const claimBtn = el(
    "button",
    {
      id: "btn-spectator-claim-seat",
      className: buttonClass,
      attrs: { type: "button" },
      on: {
        click: () => {
          if (isPending || claimBtn.disabled) return;
          const result = options.onClaimSeat();
          if (result !== false) {
            isPending = true;
            syncButtonState();
          }
        },
      },
    },
    btnIconSlot,
    btnLabelEl,
  );

  const syncButtonState = (): void => {
    if (isPending) {
      const movedTo = setDisabledPreservingFocus(
        claimBtn,
        true,
        titleEl,
        options.getFocusFallback?.() ?? null,
      );
      if (movedTo) {
        pendingFocusTarget = movedTo;
      }
      claimBtn.setAttribute("aria-busy", "true");
      btnIconSlot.replaceChildren(icon(LoaderCircle, "w-5 h-5 animate-spin"));
      btnLabelEl.textContent = t("match.spectator.joining");
    } else {
      setDisabledPreservingFocus(claimBtn, false);
      claimBtn.removeAttribute("aria-busy");
      btnIconSlot.replaceChildren(icon(UserPlus, "w-5 h-5"));
      btnLabelEl.textContent = joinLabel;
    }
  };

  const containerClass =
    layout === "compact"
      ? "w-full rounded-3xl p-4 sm:p-5 border border-cyan-400/35 bg-gradient-to-br from-cyan-500/15 via-slate-900/75 to-slate-950/85 backdrop-blur-md shadow-[0_0_28px_-8px_rgba(34,211,238,0.22)] flex flex-col sm:flex-row sm:items-center justify-between gap-3.5"
      : "w-full rounded-3xl p-4 sm:p-5 border border-cyan-400/35 bg-gradient-to-br from-cyan-500/15 via-slate-900/75 to-slate-950/85 backdrop-blur-md shadow-[0_0_28px_-8px_rgba(34,211,238,0.22)] flex flex-col gap-3.5";

  const banner = el(
    "section",
    {
      id: "spectator-open-seat-banner",
      className: containerClass,
      attrs: { "aria-label": bannerAriaLabel },
    },
    el(
      "div",
      { className: "flex items-center gap-3 min-w-0" },
      el(
        "div",
        {
          className:
            "w-10 h-10 rounded-xl bg-cyan-400/15 border border-cyan-400/30 text-cyan-300 flex items-center justify-center shrink-0",
          attrs: { "aria-hidden": "true" },
        },
        icon(Users, "w-5 h-5"),
      ),
      el("div", { className: "min-w-0 space-y-0.5" }, titleEl, subtitleEl),
    ),
    claimBtn,
  );

  const sync = (room: RoomState): void => {
    latestRoom = room;
    const playerCount = Object.keys(room.players).length;
    const canClaim =
      !room.isLocked &&
      playerCount < MAX_PLAYERS_PER_ROOM &&
      room.phase !== "finalizing" &&
      !room.isFinalizingRound &&
      room.phase !== "countdown";

    if (playerCount !== lastPlayerCount) {
      lastPlayerCount = playerCount;
      subtitleEl.textContent = t("match.spectator.openSeatSubtitle", {
        count: playerCount,
        max: MAX_PLAYERS_PER_ROOM,
      });
    }

    if (!canClaim) {
      if (isPending) {
        isPending = false;
        pendingFocusTarget = null;
        syncButtonState();
      }
      if (lastCanClaim !== false) {
        transferFocusIfContained(banner, options.getFocusFallback?.() ?? null);
        banner.hidden = true;
      }
      lastCanClaim = false;
      return;
    }

    if (lastCanClaim !== true) {
      banner.hidden = false;
      lastCanClaim = true;
    }
    syncButtonState();
  };

  sync(initialRoom);

  return {
    element: banner,
    sync,
    resetPending: () => {
      if (!isPending) return;
      const restoreTarget = pendingFocusTarget;
      pendingFocusTarget = null;
      const shouldRestoreFocus = Boolean(
        restoreTarget &&
          typeof document !== "undefined" &&
          document.activeElement === restoreTarget,
      );
      isPending = false;
      sync(latestRoom);
      if (shouldRestoreFocus && !banner.hidden && !claimBtn.disabled) {
        claimBtn.focus();
      }
    },
  };
}
