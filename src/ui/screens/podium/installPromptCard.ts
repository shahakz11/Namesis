/**
 * Podium screen post-game PWA install prompt card (including iOS storage hint
 * and backup shortcut).
 */

import { Download, X } from "lucide";
import { t } from "@/i18n";
import { announcePolite } from "../../announcer";
import { el, icon, transferFocusIfContained } from "../../dom";
import { isIosInstallMode, type PwaInstallMode } from "../../pwaInstall";

interface InstallPromptCardOptions {
  initialInstallMode?: PwaInstallMode;
  initialShowInstallPrompt?: boolean;
  getDismissFocusFallback: () => HTMLElement;
  onInstallClick?: () => void;
  onDismissInstallPrompt?: () => void;
  onOpenBackup?: () => void;
}

interface InstallPromptCardView {
  element: HTMLElement;
  setInstallPromptState: (mode: PwaInstallMode, show: boolean) => void;
}

export function createInstallPromptCard(options: InstallPromptCardOptions): InstallPromptCardView {
  const initialInstallMode: PwaInstallMode = options.initialInstallMode ?? "none";
  const initialShowInstall =
    Boolean(options.initialShowInstallPrompt) && initialInstallMode !== "none";

  const podiumInstallBtnLabel = el("span", {
    text: isIosInstallMode(initialInstallMode) ? t("pwa.podiumIosBtn") : t("pwa.podiumInstallBtn"),
  });

  const podiumInstallBtn = el(
    "button",
    {
      id: "btn-podium-install",
      className:
        "min-h-[44px] min-w-[44px] px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 border border-indigo-300/40 text-white font-bold text-sm inline-flex items-center justify-center gap-2 transition shrink-0",
      attrs: { type: "button" },
      dataset: { installMode: initialInstallMode },
      on: {
        click: () => {
          options.onInstallClick?.();
        },
      },
    },
    icon(Download, "w-4 h-4 shrink-0"),
    podiumInstallBtnLabel,
  );

  const podiumInstallDismissBtn = el(
    "button",
    {
      id: "btn-podium-install-dismiss",
      className:
        "min-h-[44px] min-w-[44px] px-3.5 py-2 rounded-xl bg-slate-900/70 hover:bg-slate-800 border border-slate-700/70 text-slate-300 hover:text-white font-semibold text-sm inline-flex items-center justify-center gap-1.5 transition shrink-0",
      attrs: {
        type: "button",
        "aria-label": t("pwa.podiumDismissAria"),
      },
      on: {
        click: () => {
          transferFocusIfContained(podiumInstallCard, options.getDismissFocusFallback());
          podiumInstallCard.hidden = true;
          options.onDismissInstallPrompt?.();
          announcePolite(t("pwa.podiumDismissedAnnounce"));
        },
      },
    },
    icon(X, "w-4 h-4 shrink-0"),
    el("span", { text: t("pwa.podiumDismissBtn") }),
  );

  const podiumIosBackupBtn = el(
    "button",
    {
      id: "btn-podium-ios-backup",
      className:
        "min-h-[44px] min-w-[44px] px-3.5 py-2 rounded-xl bg-amber-400/15 hover:bg-amber-400/25 border border-amber-400/40 text-amber-200 hover:text-amber-100 font-bold text-xs sm:text-sm inline-flex items-center justify-center gap-1.5 transition shrink-0",
      attrs: {
        type: "button",
        hidden: !isIosInstallMode(initialInstallMode) || !options.onOpenBackup,
      },
      on: {
        click: () => {
          options.onOpenBackup?.();
        },
      },
    },
    el("span", { text: t("pwa.podiumIosBackupBtn") }),
  );

  const podiumIosStorageHint = el("p", {
    id: "podium-ios-storage-hint",
    className:
      "text-xs text-amber-200/90 leading-snug bg-amber-500/10 border border-amber-400/25 rounded-xl px-3 py-2 mt-2",
    attrs: {
      hidden: !isIosInstallMode(initialInstallMode),
    },
    text: t("pwa.podiumIosStorageHint"),
  });

  const podiumInstallCard = el(
    "section",
    {
      id: "podium-install-card",
      className:
        "glass-card rounded-3xl p-4 sm:p-5 border border-indigo-400/35 bg-indigo-950/25 flex flex-col sm:flex-row sm:items-center justify-between gap-4",
      attrs: {
        "aria-label": t("pwa.podiumCardAria"),
        hidden: !initialShowInstall,
      },
      dataset: { installMode: initialInstallMode },
    },
    el(
      "div",
      { className: "flex items-start gap-3 min-w-0" },
      el(
        "span",
        {
          className:
            "w-10 h-10 rounded-xl bg-indigo-500/20 border border-indigo-400/40 text-indigo-300 flex items-center justify-center shrink-0 mt-0.5",
          attrs: { "aria-hidden": "true" },
        },
        icon(Download, "w-5 h-5"),
      ),
      el(
        "div",
        { className: "space-y-1 min-w-0" },
        el(
          "h3",
          { className: "text-sm sm:text-base font-black text-white leading-snug" },
          t("pwa.podiumTitlePrefix"),
          el("bdi", { attrs: { dir: "ltr" }, text: "Namesis" }),
          t("pwa.podiumTitleSuffix"),
        ),
        el("p", {
          className: "text-xs sm:text-sm text-slate-300 leading-snug",
          text: t("pwa.podiumDesc"),
        }),
        podiumIosStorageHint,
      ),
    ),
    el(
      "div",
      { className: "flex flex-wrap items-center gap-2 shrink-0" },
      podiumInstallBtn,
      podiumIosBackupBtn,
      podiumInstallDismissBtn,
    ),
  );

  return {
    element: podiumInstallCard,
    setInstallPromptState: (mode: PwaInstallMode, show: boolean) => {
      const visible = show && mode !== "none";
      if (!visible) {
        transferFocusIfContained(podiumInstallCard, options.getDismissFocusFallback());
      }
      podiumInstallCard.hidden = !visible;
      podiumInstallCard.dataset.installMode = mode;
      podiumInstallBtn.dataset.installMode = mode;
      const isIos = isIosInstallMode(mode);
      podiumInstallBtnLabel.textContent = isIos ? t("pwa.podiumIosBtn") : t("pwa.podiumInstallBtn");
      podiumIosStorageHint.hidden = !isIos;
      podiumIosBackupBtn.hidden = !isIos || !options.onOpenBackup;
    },
  };
}
