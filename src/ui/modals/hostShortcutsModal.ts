/**
 * Keyboard / Host Shortcuts dialog with persistent single-key shortcuts toggle.
 */

import { Keyboard } from "lucide";
import { type TranslationKey, t } from "@/i18n";
import { el, icon } from "../dom";
import type { ModalHandle } from "../exitConfirmDialog";
import { createAccessibleDialog } from "./dialog";
import { createModalRoundTimerSubbar, type ModalRoundTimerSource } from "./roundTimerSubbar";

interface HostShortcutsModalOptions {
  showFullscreenShortcut?: boolean;
  isHost?: boolean;
  isSoloSession?: boolean;
  isDailyChallenge?: boolean;
  singleKeyShortcutsEnabled?: boolean;
  onToggleSingleKeyShortcuts?: (enabled: boolean) => void;
  roundTimer?: ModalRoundTimerSource;
  onClose?: () => void;
}

interface ShortcutRowSpec {
  id: string;
  keys: string;
  disabledKeys?: string;
  descKey: TranslationKey;
  singleKeyOnly: boolean;
}

/**
 * Opens the Keyboard / Host Shortcuts dialog with a persistent single-key shortcuts
 * toggle (WCAG 2.2 SC 2.1.4) and layout-independent LTR keycap badges.
 */
export function openHostShortcutsModal(
  container: HTMLElement,
  options: HostShortcutsModalOptions = {},
): ModalHandle {
  const isHost = options.isHost ?? true;
  const isDailyChallenge = Boolean(options.isDailyChallenge);
  const allowHostTimerShortcuts = isHost && !isDailyChallenge;
  const isMultiplayerHost = isHost && !options.isSoloSession;
  let singleKeyEnabled = options.singleKeyShortcutsEnabled ?? true;

  const rows: ShortcutRowSpec[] = [];
  if (isHost) {
    rows.push({
      id: "advance",
      keys: "Space / Enter",
      disabledKeys: "Enter",
      descKey: "modals.shortcuts.advance",
      singleKeyOnly: false,
    });
    if (allowHostTimerShortcuts) {
      rows.push(
        {
          id: "pause",
          keys: "P",
          descKey: "modals.shortcuts.pause",
          singleKeyOnly: true,
        },
        {
          id: "extend",
          keys: "+ / =",
          descKey: "modals.shortcuts.extend",
          singleKeyOnly: true,
        },
      );
    }
  }

  rows.push({
    id: "mute",
    keys: "Alt + M",
    descKey: "modals.shortcuts.mute",
    singleKeyOnly: false,
  });

  if (options.showFullscreenShortcut) {
    rows.push({
      id: "fullscreen",
      keys: "F",
      descKey: "modals.shortcuts.fullscreen",
      singleKeyOnly: true,
    });
  }

  rows.push({
    id: "toggle",
    keys: "?",
    descKey: "modals.shortcuts.toggle",
    singleKeyOnly: true,
  });

  const switchLabelId = "single-key-shortcuts-label";
  const switchDescId = "single-key-shortcuts-desc";

  const getSwitchDesc = (enabled: boolean): string =>
    isHost
      ? t(
          enabled
            ? isDailyChallenge
              ? "modals.shortcuts.singleKeyDailyDescOn"
              : "modals.shortcuts.singleKeyDescOn"
            : "modals.shortcuts.singleKeyDescOff",
        )
      : t(
          enabled
            ? "modals.shortcuts.singleKeyNonHostDescOn"
            : "modals.shortcuts.singleKeyNonHostDescOff",
        );

  const switchDescEl = el("p", {
    id: switchDescId,
    className: "text-xs text-slate-300 leading-relaxed mt-0.5",
    text: getSwitchDesc(singleKeyEnabled),
  });

  const switchThumb = el("span", {
    className: `inline-block w-5 h-5 rounded-full bg-white shadow transition-transform duration-200 ${singleKeyEnabled ? "rtl:-translate-x-5 ltr:translate-x-5" : "translate-x-0"}`,
    attrs: { "aria-hidden": "true" },
  });

  const switchTrack = el(
    "span",
    {
      className:
        "namesis-switch-track w-11 h-6 rounded-full inline-flex items-center justify-start transition-colors shrink-0",
      attrs: { "aria-hidden": "true" },
      dataset: { switchTrack: "true", checked: String(singleKeyEnabled) },
    },
    switchThumb,
  );

  const switchBtn = el(
    "button",
    {
      id: "btn-toggle-single-key-shortcuts",
      className:
        "min-h-[44px] min-w-[44px] -me-1 px-1 inline-flex items-center justify-center rounded-xl focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-300 shrink-0",
      attrs: {
        type: "button",
        role: "switch",
        "aria-checked": String(singleKeyEnabled),
        "aria-labelledby": switchLabelId,
        "aria-describedby": switchDescId,
      },
    },
    switchTrack,
  );

  const rowRefs: Array<{
    spec: ShortcutRowSpec;
    li: HTMLLIElement;
    kbd: HTMLElement;
    desc: HTMLSpanElement;
    offBadge: HTMLSpanElement;
  }> = [];

  const ROW_BASE_CLASS =
    "flex items-center justify-between gap-4 rounded-xl border px-3.5 py-2.5 transition-colors";
  const ROW_ACTIVE_CLASS = "bg-slate-900/65 border-slate-700/60";
  const KBD_BASE_CLASS =
    "px-2 py-1 rounded-md border font-mono text-xs font-semibold whitespace-nowrap shrink-0";
  const KBD_ACTIVE_CLASS = "bg-white/10 border-white/15 text-slate-100";
  const DESC_BASE_CLASS = "text-sm font-medium text-end";

  const list = el(
    "ul",
    { className: "space-y-2.5", id: "host-shortcuts-list" },
    ...rows.map((row) => {
      const kbd = el("kbd", {
        className: `${KBD_BASE_CLASS} ${KBD_ACTIVE_CLASS}`,
        text: !singleKeyEnabled && row.disabledKeys ? row.disabledKeys : row.keys,
        attrs: { dir: "ltr", lang: "en" },
      });
      const offBadge = el("span", {
        className:
          "px-1.5 py-0.5 rounded-md border text-[11px] font-semibold whitespace-nowrap shrink-0 namesis-muted-badge",
        text: t("modals.shortcuts.offBadge"),
        attrs: { hidden: !row.singleKeyOnly || singleKeyEnabled },
        dataset: { shortcutOffBadge: "true" },
      });
      const desc = el("span", {
        className: `${DESC_BASE_CLASS} text-slate-200`,
        text: t(row.descKey),
      });
      const li = el(
        "li",
        {
          className: `${ROW_BASE_CLASS} ${ROW_ACTIVE_CLASS}`,
          dataset: { shortcutRow: row.id },
        },
        el("div", { className: "flex items-center gap-2 shrink-0" }, kbd, offBadge),
        desc,
      );
      rowRefs.push({ spec: row, li, kbd, desc, offBadge });
      return li;
    }),
  );

  const syncModalState = (): void => {
    switchBtn.setAttribute("aria-checked", String(singleKeyEnabled));
    switchDescEl.textContent = getSwitchDesc(singleKeyEnabled);
    switchTrack.dataset.checked = String(singleKeyEnabled);
    switchThumb.className = `inline-block w-5 h-5 rounded-full bg-white shadow transition-transform duration-200 ${singleKeyEnabled ? "rtl:-translate-x-5 ltr:translate-x-5" : "translate-x-0"}`;

    for (const { spec, li, kbd, desc, offBadge } of rowRefs) {
      const isRowDisabled = spec.singleKeyOnly && !singleKeyEnabled;
      li.className = `${ROW_BASE_CLASS} ${isRowDisabled ? "namesis-muted-row" : ROW_ACTIVE_CLASS}`;
      kbd.className = `${KBD_BASE_CLASS} ${isRowDisabled ? "namesis-muted-kbd" : KBD_ACTIVE_CLASS}`;
      desc.className = `${DESC_BASE_CLASS} ${isRowDisabled ? "namesis-muted-row-desc" : "text-slate-200"}`;
      if (isRowDisabled) {
        li.dataset.shortcutDisabled = "true";
      } else {
        delete li.dataset.shortcutDisabled;
      }
      offBadge.hidden = !isRowDisabled;
      if (spec.disabledKeys) {
        kbd.textContent = singleKeyEnabled ? spec.keys : spec.disabledKeys;
      }
    }
  };

  switchBtn.addEventListener("click", () => {
    singleKeyEnabled = !singleKeyEnabled;
    syncModalState();
    options.onToggleSingleKeyShortcuts?.(singleKeyEnabled);
  });

  syncModalState();

  const switchCard = el(
    "div",
    {
      className:
        "flex items-center justify-between gap-3 rounded-xl bg-slate-900/80 border border-indigo-400/25 px-3.5 py-3 mb-3.5",
    },
    el(
      "div",
      { className: "min-w-0" },
      el("div", {
        id: switchLabelId,
        className: "text-sm font-bold text-slate-100",
        text: t("modals.shortcuts.singleKeyLabel"),
      }),
      switchDescEl,
    ),
    switchBtn,
  );

  const body = el("div", {}, switchCard, list);
  const timerSubbar = createModalRoundTimerSubbar(options.roundTimer);

  const handle = createAccessibleDialog(container, {
    id: "host-shortcuts-dialog",
    titleId: "host-shortcuts-title",
    titleText: isMultiplayerHost
      ? t("modals.shortcuts.title")
      : t("modals.shortcuts.keyboardTitle"),
    titleIcon: el(
      "span",
      {
        className:
          "w-10 h-10 rounded-xl bg-indigo-500/15 border border-indigo-400/35 text-indigo-300 flex items-center justify-center shrink-0",
      },
      icon(Keyboard, "w-5 h-5"),
    ),
    headerSubbar: timerSubbar?.element,
    body,
    closeLabel: isMultiplayerHost
      ? t("modals.shortcuts.closeAria")
      : t("modals.shortcuts.keyboardCloseAria"),
    maxWidthClass: "max-w-md",
    onClose: () => {
      timerSubbar?.dispose();
      options.onClose?.();
    },
  });

  timerSubbar?.announceAutoPauseIfNeeded();

  return handle;
}
