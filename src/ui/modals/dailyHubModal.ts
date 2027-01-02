/**
 * Tabbed Daily Hub modal featuring Career Statistics and a full monthly
 * calendar Archive back to `DAILY_LAUNCH_DATE_KEY`.
 */

import { Calendar } from "lucide";
import { getCountryMeta } from "@/data/countryMeta";
import { getLocale, t } from "@/i18n";
import { computeDailyCareerStats } from "@/network/dailyStats";
import {
  type DailyChallengeStorage,
  loadDailyChallengeState,
} from "@/network/storage/dailyHistory";
import { type CountryCode, DEFAULT_COUNTRY_CODE } from "@/types";
import { announcePolite } from "../announcer";
import { createAccessibleTablist } from "../components/accessibleTablist";
import { el, icon, renderCountryLabel } from "../dom";
import type { ModalHandle } from "../exitConfirmDialog";
import { renderDailyHubArchivePanel } from "./dailyHub/archivePanel";
import {
  DAILY_RARITY_ROWS,
  resetArchiveDateFormatterCacheForTests,
  setFooterHint,
} from "./dailyHub/formatting";
import { renderDailyHubStatsPanel } from "./dailyHub/statsPanel";
import type { DailyHubTab } from "./dailySummaryModal";
import { createAccessibleDialog } from "./dialog";

export { DAILY_RARITY_ROWS, resetArchiveDateFormatterCacheForTests };

interface DailyHubModalOptions {
  country?: CountryCode;
  todayDateKey: string;
  storage: DailyChallengeStorage;
  initialTab?: DailyHubTab;
  onTabChange?: (tab: DailyHubTab) => void;
  onPlayDate: (dateKey: string) => void;
  onViewResult: (dateKey: string) => void;
  onOpenBackup?: () => void;
  onNotify?: (message: string) => void;
  onClose?: () => void;
}

/**
 * Opens the accessible tabbed Daily Hub modal featuring Career Statistics (`סטטיסטיקה`)
 * and a full monthly calendar Archive (`ארכיון`) back to `DAILY_LAUNCH_DATE_KEY`.
 */
export function openDailyHubModal(
  container: HTMLElement,
  options: DailyHubModalOptions,
): ModalHandle {
  const {
    country = DEFAULT_COUNTRY_CODE,
    todayDateKey,
    storage,
    initialTab = "stats",
    onTabChange,
    onPlayDate,
    onViewResult,
    onClose,
  } = options;

  const stats = computeDailyCareerStats(storage, todayDateKey);
  const countryMeta = getCountryMeta(country);
  const locale = getLocale();

  let activeTab: DailyHubTab = initialTab;
  let dialogHandle: ModalHandle | null = null;
  let dialogClosed = false;
  let loadingBackupModal = false;

  const notify = (message: string): void => {
    announcePolite(message);
    options.onNotify?.(message);
  };

  const openBackupFromHub = (): void => {
    if (options.onOpenBackup) {
      options.onOpenBackup();
      return;
    }
    if (loadingBackupModal || dialogClosed) return;
    loadingBackupModal = true;
    void import("./statsBackupModal")
      .then((mod) => {
        loadingBackupModal = false;
        if (dialogClosed) return;
        if (!mod?.openStatsBackupModal) {
          notify(t("modals.backup.loadErr"));
          return;
        }
        dialogHandle?.close();
        mod.openStatsBackupModal(container, {
          onBack: () => {
            openDailyHubModal(container, {
              ...options,
              storage: loadDailyChallengeState(undefined, country),
              initialTab: "stats",
            });
          },
          onRestored: (_summary, status) => {
            if (status === "partial") return;
            openDailyHubModal(container, {
              ...options,
              storage: loadDailyChallengeState(undefined, country),
              initialTab: "stats",
            });
          },
        });
      })
      .catch(() => {
        // benign-catch: user is notified via toast/announcer and Daily Hub stays open for retry
        loadingBackupModal = false;
        if (!dialogClosed) {
          notify(t("modals.backup.loadErr"));
        }
      });
  };

  const { statsPanel, shareRow } = renderDailyHubStatsPanel({
    stats,
    streakFreezes: storage.streakFreezes,
    streakFreezeProgress: storage.streakFreezeProgress,
    country,
    onOpenArchive: () => setActiveTab("archive", true),
    onOpenBackup: openBackupFromHub,
    onNotify: notify,
  });

  const { archivePanel, archiveNavBar, archiveFilterBar, selectedDayBar } =
    renderDailyHubArchivePanel({
      container,
      country,
      todayDateKey,
      storage,
      locale,
      onPlayDate,
      onViewResult,
      closeDialog: () => dialogHandle?.close(),
    });

  // --- Segmented Tab Bar ---
  const ACTIVE_TAB_CLASS =
    "min-h-[44px] py-2 px-3 rounded-xl bg-gradient-to-r from-amber-500 to-amber-400 text-slate-950 font-extrabold text-xs shadow-md transition";
  const INACTIVE_TAB_CLASS =
    "min-h-[44px] py-2 px-3 rounded-xl bg-transparent hover:bg-white/5 text-slate-300 font-semibold text-xs transition";

  const tabList = createAccessibleTablist<DailyHubTab>({
    id: "daily-hub-tablist",
    className: "grid grid-cols-2 gap-1.5 p-1 rounded-2xl bg-slate-900/85 border border-white/10",
    ariaLabel: t("modals.daily.tabListAria"),
    value: initialTab,
    activeTabClass: ACTIVE_TAB_CLASS,
    inactiveTabClass: INACTIVE_TAB_CLASS,
    tabs: [
      {
        value: "stats",
        id: "daily-hub-tab-stats",
        panel: statsPanel,
        content: [el("span", { text: t("modals.daily.tabStats") })],
      },
      {
        value: "archive",
        id: "daily-hub-tab-archive",
        panel: archivePanel,
        content: [el("span", { text: t("modals.daily.tabArchive") })],
      },
    ],
    onChange: (nextTab) => syncTabState(nextTab),
  });

  // --- Footer Strip ---
  const footerHintEl = el("p", {
    className: "text-[11px] leading-snug text-slate-300",
  });
  setFooterHint(footerHintEl, t("modals.daily.footerStatsHint"));

  const footerSwitchBtn = el(
    "button",
    {
      id: "btn-daily-hub-footer-switch",
      className:
        "shrink-0 min-h-[44px] px-3.5 py-2 rounded-xl bg-white/10 hover:bg-white/15 border border-white/15 text-white font-semibold text-xs transition whitespace-nowrap",
      attrs: { type: "button" },
      on: {
        click: () => setActiveTab(activeTab === "stats" ? "archive" : "stats", true),
      },
    },
    el("span", { text: t("modals.daily.goToArchive") }),
  );

  const statsFooterStrip = el(
    "div",
    {
      id: "daily-hub-stats-footer",
      className:
        "rounded-2xl bg-slate-900/75 border border-white/10 p-3 flex items-center justify-between gap-2.5",
    },
    el(
      "div",
      { className: "flex items-center gap-2 min-w-0" },
      icon(Calendar, "w-4 h-4 text-amber-400/85 shrink-0"),
      footerHintEl,
    ),
    footerSwitchBtn,
  );

  const footer = el("div", { className: "w-full" }, statsFooterStrip, selectedDayBar);

  const syncTabState = (nextTab: DailyHubTab): void => {
    activeTab = nextTab;
    onTabChange?.(nextTab);
    const isStats = nextTab === "stats";

    if (archiveNavBar) {
      archiveNavBar.hidden = isStats;
    }
    if (archiveFilterBar) {
      archiveFilterBar.hidden = isStats;
    }

    if (isStats) {
      statsFooterStrip.hidden = false;
      if (selectedDayBar) {
        selectedDayBar.hidden = true;
      }
      setFooterHint(footerHintEl, t("modals.daily.footerStatsHint"));
      footerSwitchBtn.textContent = t("modals.daily.goToArchive");
      footerSwitchBtn.hidden = stats.played === 0;
    } else {
      statsFooterStrip.hidden = true;
      if (selectedDayBar) {
        selectedDayBar.hidden = false;
      }
    }

    if (dialogHandle) {
      dialogHandle.element.dataset["activeTab"] = nextTab;
      const footerWrapper =
        dialogHandle.element.querySelector<HTMLElement>(".namesis-dialog-footer");
      if (footerWrapper) {
        footerWrapper.hidden = !isStats && !selectedDayBar;
      }
      const scrollBodyEl = dialogHandle.element.querySelector<HTMLElement>(
        ".namesis-dialog-scroll-body",
      );
      scrollBodyEl?.dispatchEvent(new Event("scroll"));
    }
  };

  const setActiveTab = (nextTab: DailyHubTab, moveFocus: boolean): void => {
    tabList.setValue(nextTab, { focus: moveFocus });
    syncTabState(nextTab);
  };

  setActiveTab(initialTab, false);

  const body = el("div", { className: "flex flex-col" }, statsPanel, archivePanel);
  const pinnedControls = [archiveNavBar, archiveFilterBar].filter(
    (node): node is HTMLElement => node !== null,
  );

  dialogHandle = createAccessibleDialog(container, {
    id: "daily-hub-modal",
    titleId: "daily-hub-modal-title",
    titleContent: [
      t("modals.daily.hubTitlePrefix"),
      el(
        "span",
        {
          className:
            "inline-flex items-center gap-1 px-2 py-0.5 rounded-lg bg-white/5 border border-white/10 text-[11px] sm:text-xs font-bold text-slate-200 align-middle",
        },
        renderCountryLabel(countryMeta),
      ),
    ],
    titleIcon: el(
      "span",
      {
        className:
          "w-9 h-9 sm:w-10 sm:h-10 rounded-xl bg-amber-500/15 border border-amber-500/35 text-amber-400 flex items-center justify-center shrink-0",
      },
      icon(Calendar, "w-4 h-4 sm:w-5 sm:h-5"),
    ),
    headerSubbar: tabList.element,
    pinnedControls,
    body,
    footer,
    closeLabel: t("modals.daily.closeHubAria"),
    maxWidthClass: "max-w-lg",
    initialFocus: tabList.buttons.get(initialTab),
    onClose: () => {
      dialogClosed = true;
      shareRow?.dispose();
      onClose?.();
    },
  });

  dialogHandle.element.dataset["activeTab"] = activeTab;
  dialogHandle.element.dataset["hasArchive"] = selectedDayBar ? "true" : "false";
  const initialFooterWrapper =
    dialogHandle.element.querySelector<HTMLElement>(".namesis-dialog-footer");
  if (initialFooterWrapper) {
    initialFooterWrapper.hidden = activeTab === "archive" && !selectedDayBar;
  }

  const handle = dialogHandle;
  return {
    element: handle.element,
    close: () => {
      dialogClosed = true;
      shareRow?.dispose();
      handle.close();
    },
  };
}
