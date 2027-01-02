/**
 * Stats Backup & Transfer modal for transfer codes (`NMS1-...`) and JSON export/import.
 */

import { ArrowLeftRight, Check, ChevronLeft, Copy, Download, TriangleAlert, Upload } from "lucide";
import { getLocaleDir, type TranslationKey, t } from "@/i18n";
import {
  type ApplyBackupStatus,
  applyStatsBackup,
  BACKUP_TRANSFER_CODE_PREFIX,
  type BackupErrorCode,
  type BackupRestoreMode,
  collectLocalStatsBackup,
  decodeTransferCode,
  encodeTransferCode,
  MAX_BACKUP_PAYLOAD_BYTES,
  parseBackupJson,
  type StatsBackupEnvelopeV1,
  type StatsBackupSummary,
  serializeBackupJson,
} from "@/network/statsBackup";
import { announcePolite } from "../announcer";
import { createRecoveryBanner } from "../components/recoveryBanner";
import { el, formatNumber, icon, setFieldError, transferFocusIfContained } from "../dom";
import type { ModalHandle } from "../exitConfirmDialog";
import { createAccessibleDialog, createFooterWithPrivacyButton } from "./dialog";
import { createLocalDataErasureSection } from "./localDataErasureControl";
import { createModalRoundTimerSubbar, type ModalRoundTimerSource } from "./roundTimerSubbar";

interface StatsBackupModalOptions {
  roundTimer?: ModalRoundTimerSource;
  onBack?: () => void;
  onRestored?: (summary: StatsBackupSummary, status?: ApplyBackupStatus) => void;
  onOpenPrivacyNotice?: () => void;
  onNotify?: (message: string) => void;
  onReload?: () => void;
  onClose?: () => void;
}

const BACKUP_ERROR_KEYS: Readonly<Record<BackupErrorCode, TranslationKey>> = {
  empty_input: "modals.backup.errEmpty",
  invalid_prefix: "modals.backup.errInvalidPrefix",
  invalid_code: "modals.backup.errInvalidCode",
  payload_too_large: "modals.backup.errTooLarge",
  invalid_json: "modals.backup.errInvalidJson",
  unsupported_version: "modals.backup.errUnsupportedVersion",
  invalid_format: "modals.backup.errInvalidFormat",
};

const getBackupErrorMessage = (code: BackupErrorCode): string => t(BACKUP_ERROR_KEYS[code]);

/** Opens the accessible Backup & Transfer modal for transfer codes (`NMS1-...`) and JSON export/import. */
export function openStatsBackupModal(
  container: HTMLElement,
  options: StatsBackupModalOptions = {},
): ModalHandle {
  let activeMode: BackupRestoreMode = "merge";
  let currentTransferCode = "";
  let pendingEnvelope: StatsBackupEnvelopeV1 | null = null;
  let copyFeedbackTimer: ReturnType<typeof setTimeout> | null = null;
  let previewRequestId = 0;
  let transferCodeRequestId = 0;
  let disposed = false;
  let dialogHandle: ModalHandle | null = null;

  const clearCopyTimer = (): void => {
    if (copyFeedbackTimer !== null) {
      clearTimeout(copyFeedbackTimer);
      copyFeedbackTimer = null;
    }
  };

  // Subtitle
  const subtitleEl = el("p", {
    id: "backup-modal-subtitle",
    className: "text-[13px] leading-relaxed text-slate-300/85",
    text: t("modals.backup.subtitle"),
  });

  // --- Card 1: Transfer Code ---
  const codeValueEl = el("code", {
    id: "backup-transfer-code-value",
    className: "block font-mono text-xs text-slate-200 truncate select-all",
    attrs: {
      dir: getLocaleDir(),
    },
    text: t("modals.backup.generatingCode"),
  });

  const copyCodeLabelEl = el("span", { text: t("modals.backup.copyCodeBtn") });
  const copyCodeBtn = el(
    "button",
    {
      id: "btn-backup-copy-code",
      className:
        "shrink-0 min-h-[44px] min-w-[44px] px-3.5 py-2.5 rounded-xl bg-amber-400 hover:bg-amber-300 active:scale-[0.98] text-slate-950 font-bold text-xs sm:text-[13px] inline-flex items-center justify-center gap-1.5 transition shadow-sm disabled:opacity-50 disabled:cursor-not-allowed",
      attrs: { type: "button", disabled: true },
    },
    icon(Copy, "w-4 h-4 shrink-0"),
    copyCodeLabelEl,
  );

  const refreshTransferCode = async (): Promise<void> => {
    const requestId = ++transferCodeRequestId;
    try {
      const envelope = collectLocalStatsBackup();
      const code = await encodeTransferCode(envelope);
      if (disposed || requestId !== transferCodeRequestId) return;
      currentTransferCode = code;
      codeValueEl.dir = "ltr";
      codeValueEl.textContent = code;
      copyCodeBtn.disabled = false;
    } catch {
      // benign-catch: fall back cleanly if encoding fails in constrained browser environments
      if (disposed || requestId !== transferCodeRequestId) return;
      currentTransferCode = "";
      codeValueEl.dir = getLocaleDir();
      codeValueEl.textContent = t("modals.backup.errTooLarge");
      copyCodeBtn.disabled = true;
    }
  };

  void refreshTransferCode();

  // Inline feedback banners
  const errorTextEl = el("span", { id: "backup-error-text" });
  const errorBanner = createRecoveryBanner({
    id: "backup-error-banner",
    tag: "div",
    className:
      "rounded-xl bg-rose-500/15 border border-rose-400/40 px-3 py-2.5 text-xs text-rose-200 flex items-start gap-2",
    hidden: true,
    politeness: "assertive",
    children: [icon(TriangleAlert, "w-4 h-4 text-rose-300 shrink-0 mt-0.5"), errorTextEl],
  });

  const successTextEl = el("span", { id: "backup-success-text" });
  const successBanner = createRecoveryBanner({
    id: "backup-success-banner",
    tag: "div",
    className:
      "rounded-xl bg-emerald-500/15 border border-emerald-400/40 px-3 py-2.5 text-xs text-emerald-200 flex items-start gap-2",
    hidden: true,
    politeness: "polite",
    children: [icon(Check, "w-4 h-4 text-emerald-300 shrink-0 mt-0.5"), successTextEl],
  });

  const showError = (message: string, isRestoreInputError = false): void => {
    successBanner.setVisible(false);
    setFieldError(restoreInput, "backup-error-banner", isRestoreInputError);
    if (message.includes(BACKUP_TRANSFER_CODE_PREFIX)) {
      const parts = message.split(BACKUP_TRANSFER_CODE_PREFIX);
      const nodes: (string | HTMLElement)[] = [];
      for (let i = 0; i < parts.length; i += 1) {
        const part = parts[i];
        if (part) {
          nodes.push(part);
        }
        if (i < parts.length - 1) {
          nodes.push(
            el("bdi", {
              attrs: { dir: "ltr" },
              text: BACKUP_TRANSFER_CODE_PREFIX,
            }),
          );
        }
      }
      errorTextEl.replaceChildren(...nodes);
    } else {
      errorTextEl.replaceChildren(message);
    }
    errorBanner.setVisible(true);
    errorBanner.resetAnnouncement();
    errorBanner.announce(message);
  };

  const showSuccess = (message: string): void => {
    errorBanner.setVisible(false);
    errorTextEl.replaceChildren();
    setFieldError(restoreInput, "backup-error-banner", false);
    successTextEl.textContent = message;
    successBanner.setVisible(true);
    successBanner.resetAnnouncement();
    successBanner.announce(message);
  };

  const clearBanners = (): void => {
    errorBanner.setVisible(false);
    errorTextEl.replaceChildren();
    successBanner.setVisible(false);
    setFieldError(restoreInput, "backup-error-banner", false);
  };

  copyCodeBtn.addEventListener("click", async () => {
    if (!currentTransferCode) return;
    clearBanners();
    let copied = false;
    try {
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(currentTransferCode);
        copied = true;
      }
    } catch {
      // benign-catch: clipboard API may be blocked in non-HTTPS or restricted contexts
    }

    if (!copied && typeof document.execCommand === "function") {
      try {
        const tempInput = document.createElement("textarea");
        tempInput.value = currentTransferCode;
        tempInput.setAttribute("readonly", "true");
        tempInput.style.position = "fixed";
        tempInput.style.opacity = "0";
        document.body.appendChild(tempInput);
        tempInput.select();
        copied = document.execCommand("copy");
        tempInput.remove();
      } catch {
        // benign-catch: legacy copy fallback unavailable
      }
    }

    if (copied) {
      clearCopyTimer();
      copyCodeLabelEl.textContent = t("modals.backup.copiedBtn");
      announcePolite(t("modals.backup.copiedAnnounce"));
      options.onNotify?.(t("modals.backup.copiedAnnounce"));
      copyFeedbackTimer = setTimeout(() => {
        copyFeedbackTimer = null;
        if (!disposed) {
          copyCodeLabelEl.textContent = t("modals.backup.copyCodeBtn");
        }
      }, 1600);
    } else {
      showError(t("modals.backup.copyError"));
    }
  });

  // Restore from Code input
  const restoreInput = el("input", {
    id: "backup-restore-code-input",
    className:
      "w-full min-h-[44px] bg-[#090B1A] border border-white/15 focus:border-amber-400 focus:ring-1 focus:ring-amber-400 rounded-xl px-3 py-2.5 text-[13px] font-mono placeholder:font-sans text-white placeholder-slate-400 transition-colors",
    attrs: {
      type: "text",
      dir: getLocaleDir(),
      autocomplete: "off",
      spellcheck: "false",
      placeholder: t("modals.backup.restoreCodePlaceholder"),
    },
  });

  const syncRestoreInputDir = (): void => {
    restoreInput.dir = restoreInput.value.length > 0 ? "ltr" : getLocaleDir();
  };

  const handleRestoreInput = (): void => {
    syncRestoreInputDir();
    errorBanner.setVisible(false);
    errorTextEl.replaceChildren();
    setFieldError(restoreInput, "backup-error-banner", false);
  };

  restoreInput.addEventListener("input", handleRestoreInput);

  const MERGE_ACTIVE_MODE_CLASS =
    "min-h-[44px] bg-amber-400 text-slate-950 font-bold text-xs py-2 px-2.5 rounded-lg transition-all text-center shadow-sm";
  const REPLACE_ACTIVE_MODE_CLASS =
    "min-h-[44px] bg-rose-600 text-white font-bold text-xs py-2 px-2.5 rounded-lg transition-all text-center shadow-sm";
  const INACTIVE_MODE_CLASS =
    "min-h-[44px] bg-transparent text-slate-300 hover:text-white font-medium text-xs py-2 px-2.5 rounded-lg transition-all text-center";

  const MERGE_PREVIEW_CARD_CLASS =
    "rounded-2xl bg-indigo-950/60 border border-amber-400/35 p-3.5 flex flex-col gap-3 transition-colors";
  const REPLACE_PREVIEW_CARD_CLASS =
    "rounded-2xl bg-rose-950/25 border border-rose-500/45 p-3.5 flex flex-col gap-3 transition-colors";

  const MERGE_BADGE_CLASS =
    "text-[11px] font-bold px-2.5 py-1 rounded-full bg-amber-400/15 border border-amber-400/35 text-amber-200 transition-colors";
  const REPLACE_BADGE_CLASS =
    "text-[11px] font-bold px-2.5 py-1 rounded-full bg-rose-500/20 border border-rose-400/40 text-rose-200 transition-colors";

  const MERGE_CONFIRM_BTN_CLASS =
    "flex-1 min-h-[44px] px-4 py-2.5 rounded-xl bg-amber-400 hover:bg-amber-300 active:scale-[0.99] text-slate-950 font-bold text-xs sm:text-[13px] transition shadow-sm";
  const REPLACE_CONFIRM_BTN_CLASS =
    "flex-1 min-h-[44px] px-4 py-2.5 rounded-xl bg-rose-600 hover:bg-rose-700 active:scale-[0.99] text-white font-bold text-xs sm:text-[13px] transition shadow-sm";

  const previewModeBadgeEl = el("span", {
    id: "backup-preview-mode-badge",
    className: MERGE_BADGE_CLASS,
    text: t("modals.backup.previewModeMerge"),
  });

  const mergeModeBtn = el("button", {
    id: "btn-backup-mode-merge",
    className: MERGE_ACTIVE_MODE_CLASS,
    attrs: {
      type: "button",
      role: "radio",
      "aria-checked": "true",
      tabindex: "0",
    },
    dataset: { mode: "merge" },
    text: t("modals.backup.modeMerge"),
  });

  const replaceModeBtn = el("button", {
    id: "btn-backup-mode-replace",
    className: INACTIVE_MODE_CLASS,
    attrs: {
      type: "button",
      role: "radio",
      "aria-checked": "false",
      tabindex: "-1",
    },
    dataset: { mode: "replace" },
    text: t("modals.backup.modeReplace"),
  });

  const replaceWarningEl = el(
    "div",
    {
      id: "backup-replace-warning",
      className:
        "rounded-xl bg-rose-500/10 border border-rose-500/30 px-3 py-2.5 text-xs leading-snug text-rose-200 flex items-start gap-2",
      attrs: { hidden: true },
    },
    icon(TriangleAlert, "w-4 h-4 text-rose-400 shrink-0 mt-0.5"),
    el("p", { text: t("modals.backup.replaceWarning") }),
  );

  const makePreviewVal = (id: string, color = "text-white"): HTMLElement =>
    el("span", { id, className: `text-base font-extrabold ${color} tabular-nums`, text: "0" });
  const previewDailyVal = makePreviewVal("backup-preview-daily-count");
  const previewStreakVal = makePreviewVal("backup-preview-best-streak", "text-amber-300");
  const previewSoloVal = makePreviewVal("backup-preview-solo-games");
  const previewPresetsVal = makePreviewVal("backup-preview-presets-count");

  const makePreviewStatTile = (valueEl: HTMLElement, label: string): HTMLElement =>
    el(
      "div",
      {
        className:
          "rounded-xl bg-[#090B1A] border border-white/10 px-3 py-2 flex flex-col items-center text-center gap-0.5",
      },
      valueEl,
      el("span", { className: "text-[11px] text-slate-300 font-medium", text: label }),
    );

  const confirmRestoreBtn = el("button", {
    id: "btn-backup-confirm-restore",
    className: MERGE_CONFIRM_BTN_CLASS,
    attrs: { type: "button" },
    text: t("modals.backup.confirmMergeBtn"),
  });

  const cancelPreviewBtn = el("button", {
    id: "btn-backup-cancel-preview",
    className:
      "min-h-[44px] px-3.5 py-2.5 rounded-xl bg-white/[0.06] hover:bg-white/[0.12] border border-white/15 text-slate-200 font-semibold text-xs sm:text-[13px] transition",
    attrs: { type: "button" },
    text: t("modals.backup.cancelPreviewBtn"),
  });

  const setRestoreMode = (mode: BackupRestoreMode, moveFocus = false): void => {
    activeMode = mode;
    const isMerge = mode === "merge";
    mergeModeBtn.className = isMerge ? MERGE_ACTIVE_MODE_CLASS : INACTIVE_MODE_CLASS;
    mergeModeBtn.setAttribute("aria-checked", String(isMerge));
    mergeModeBtn.tabIndex = isMerge ? 0 : -1;

    replaceModeBtn.className = !isMerge ? REPLACE_ACTIVE_MODE_CLASS : INACTIVE_MODE_CLASS;
    replaceModeBtn.setAttribute("aria-checked", String(!isMerge));
    replaceModeBtn.tabIndex = !isMerge ? 0 : -1;

    previewCard.className = isMerge ? MERGE_PREVIEW_CARD_CLASS : REPLACE_PREVIEW_CARD_CLASS;
    previewModeBadgeEl.className = isMerge ? MERGE_BADGE_CLASS : REPLACE_BADGE_CLASS;
    previewModeBadgeEl.textContent = isMerge
      ? t("modals.backup.previewModeMerge")
      : t("modals.backup.previewModeReplace");

    replaceWarningEl.hidden = isMerge;

    confirmRestoreBtn.className = isMerge ? MERGE_CONFIRM_BTN_CLASS : REPLACE_CONFIRM_BTN_CLASS;
    confirmRestoreBtn.textContent = isMerge
      ? t("modals.backup.confirmMergeBtn")
      : t("modals.backup.confirmReplaceBtn");
    if (isMerge) {
      confirmRestoreBtn.removeAttribute("aria-describedby");
    } else {
      confirmRestoreBtn.setAttribute("aria-describedby", "backup-replace-warning");
    }

    if (moveFocus) {
      (isMerge ? mergeModeBtn : replaceModeBtn).focus();
    }
  };

  mergeModeBtn.addEventListener("click", () => setRestoreMode("merge"));
  replaceModeBtn.addEventListener("click", () => setRestoreMode("replace"));

  const modeGroup = el(
    "div",
    {
      id: "backup-mode-group",
      className: "grid grid-cols-2 gap-1.5 bg-[#090B1A] p-1 rounded-xl border border-white/10",
      attrs: {
        role: "radiogroup",
        "aria-label": t("modals.backup.modeGroupAria"),
      },
      on: {
        keydown: (ev) => {
          if (
            ev.key === "ArrowLeft" ||
            ev.key === "ArrowRight" ||
            ev.key === "Home" ||
            ev.key === "End"
          ) {
            ev.preventDefault();
            if (ev.key === "Home") {
              setRestoreMode("merge", true);
            } else if (ev.key === "End") {
              setRestoreMode("replace", true);
            } else {
              setRestoreMode(activeMode === "merge" ? "replace" : "merge", true);
            }
          }
        },
      },
    },
    mergeModeBtn,
    replaceModeBtn,
  );

  const previewCard = el(
    "section",
    {
      id: "backup-preview-card",
      className: MERGE_PREVIEW_CARD_CLASS,
      attrs: {
        hidden: true,
        "aria-labelledby": "backup-preview-heading",
      },
    },
    el(
      "div",
      { className: "flex items-center justify-between gap-2 flex-wrap" },
      el("h3", {
        id: "backup-preview-heading",
        className: "text-xs sm:text-sm font-bold text-white",
        text: t("modals.backup.previewHeading"),
      }),
      previewModeBadgeEl,
    ),
    el(
      "div",
      { className: "grid grid-cols-2 gap-2" },
      makePreviewStatTile(previewDailyVal, t("modals.backup.previewDailyPuzzles")),
      makePreviewStatTile(previewStreakVal, t("modals.backup.previewBestStreak")),
      makePreviewStatTile(previewSoloVal, t("modals.backup.previewSoloGames")),
      makePreviewStatTile(previewPresetsVal, t("modals.backup.previewPresets")),
    ),
    modeGroup,
    replaceWarningEl,
    el("div", { className: "flex items-center gap-2" }, confirmRestoreBtn, cancelPreviewBtn),
  );

  const hidePreview = (): void => {
    pendingEnvelope = null;
    transferFocusIfContained(previewCard, restoreInput, copyCodeBtn);
    previewCard.hidden = true;
  };

  const showPreview = (envelope: StatsBackupEnvelopeV1, summary: StatsBackupSummary): void => {
    clearBanners();
    pendingEnvelope = envelope;
    previewDailyVal.textContent = formatNumber(summary.dailyCompletedCount);
    previewStreakVal.textContent = formatNumber(summary.bestDailyStreak);
    previewSoloVal.textContent = formatNumber(summary.soloGamesPlayed);
    previewPresetsVal.textContent = formatNumber(summary.presetsCount);
    setRestoreMode("merge");
    previewCard.hidden = false;
    confirmRestoreBtn.focus();
  };

  cancelPreviewBtn.addEventListener("click", () => {
    previewRequestId += 1;
    hidePreview();
    restoreInput.focus();
  });

  confirmRestoreBtn.addEventListener("click", () => {
    if (!pendingEnvelope) return;
    previewRequestId += 1;
    const result = applyStatsBackup(pendingEnvelope, activeMode);
    hidePreview();

    if (result.status === "failed") {
      const errMsg =
        result.failureReason === "storage_unavailable"
          ? t("modals.backup.errStorageUnavailable")
          : t("modals.backup.errStorageWriteFailed");
      showError(errMsg);
      restoreInput.focus();
      return;
    }

    if (result.status === "partial") {
      showError(t("modals.backup.restoreQuotaWarning"));
      restoreInput.focus();
      void refreshTransferCode();
      options.onRestored?.(result.summary, result.status);
      return;
    }

    restoreInput.value = "";
    syncRestoreInputDir();
    const msg = t("modals.backup.restoreSuccess");
    showSuccess(msg);
    options.onNotify?.(msg);
    void refreshTransferCode();
    options.onRestored?.(result.summary, result.status);
  });

  const previewRestoreBtn = el("button", {
    id: "btn-backup-preview-restore",
    className:
      "w-full min-h-[44px] bg-[#242752] hover:bg-[#2C3064] active:scale-[0.99] border border-white/15 text-white font-semibold text-[13.5px] py-2.5 px-4 rounded-xl transition-all",
    attrs: { type: "button" },
    text: t("modals.backup.previewRestoreBtn"),
  });

  previewRestoreBtn.addEventListener("click", async () => {
    const requestId = ++previewRequestId;
    hidePreview();
    const raw = restoreInput.value;
    const parsed = await decodeTransferCode(raw);
    if (disposed || requestId !== previewRequestId) return;
    if (!parsed.ok) {
      showError(getBackupErrorMessage(parsed.errorCode), true);
      restoreInput.focus();
      return;
    }
    showPreview(parsed.envelope, parsed.summary);
  });

  const transferCodeCard = el(
    "section",
    {
      className: "rounded-2xl bg-[#0F1126]/85 border border-white/10 p-4 flex flex-col gap-3.5",
      dataset: { purpose: "transfer-code-card" },
    },
    el("h3", {
      className: "text-sm font-semibold text-white tracking-tight",
      text: t("modals.backup.transferCodeHeading"),
    }),
    el(
      "div",
      { className: "flex items-center gap-2" },
      el(
        "div",
        {
          className:
            "relative flex-1 min-w-0 min-h-[44px] flex items-center bg-[#090B1A] border border-white/10 rounded-xl px-3 py-2 overflow-hidden",
        },
        el("span", {
          className: "sr-only",
          text: t("modals.backup.transferCodeValueAria"),
        }),
        codeValueEl,
      ),
      copyCodeBtn,
    ),
    el("div", { className: "h-px bg-white/10 my-0.5", attrs: { "aria-hidden": "true" } }),
    el(
      "div",
      { className: "flex flex-col gap-1.5" },
      el("label", {
        className: "text-xs font-medium text-slate-300",
        attrs: { for: "backup-restore-code-input" },
        text: t("modals.backup.restoreFromCodeLabel"),
      }),
      restoreInput,
    ),
    previewRestoreBtn,
  );

  // --- Card 2: JSON File Backup ---
  const fileInput = el("input", {
    id: "backup-import-file-input",
    className: "sr-only",
    attrs: {
      type: "file",
      accept: ".json,application/json",
      tabindex: "-1",
      "aria-hidden": "true",
    },
  });

  fileInput.addEventListener("change", async () => {
    const requestId = ++previewRequestId;
    hidePreview();
    const file = fileInput.files?.[0];
    fileInput.value = "";
    if (!file) return;
    if (typeof file.size === "number" && file.size > MAX_BACKUP_PAYLOAD_BYTES) {
      showError(t("modals.backup.errTooLarge"));
      return;
    }
    try {
      const text = await file.text();
      if (disposed || requestId !== previewRequestId) return;
      const parsed = parseBackupJson(text);
      if (!parsed.ok) {
        showError(getBackupErrorMessage(parsed.errorCode));
        return;
      }
      showPreview(parsed.envelope, parsed.summary);
    } catch {
      // benign-catch: file read may fail if permission was revoked
      if (!disposed && requestId === previewRequestId) {
        showError(t("modals.backup.errFileRead"));
      }
    }
  });

  const downloadJsonBtn = el(
    "button",
    {
      id: "btn-backup-download-json",
      className:
        "min-h-[44px] bg-[#242752] hover:bg-[#2C3064] active:scale-[0.98] border border-white/15 rounded-xl flex items-center justify-center gap-2 px-3 text-[13px] font-semibold text-white transition-all",
      attrs: { type: "button" },
      on: {
        click: () => {
          clearBanners();
          const envelope = collectLocalStatsBackup();
          const jsonText = serializeBackupJson(envelope);
          const dateStamp = new Date(envelope.exportedAt).toISOString().slice(0, 10);
          const filename = `namesis-backup-${dateStamp}.json`;
          try {
            const blob = new Blob([jsonText], { type: "application/json;charset=utf-8" });
            const url = URL.createObjectURL(blob);
            const anchor = document.createElement("a");
            anchor.href = url;
            anchor.download = filename;
            document.body.appendChild(anchor);
            anchor.click();
            anchor.remove();
            URL.revokeObjectURL(url);
            announcePolite(t("modals.backup.downloadedAnnounce"));
            options.onNotify?.(t("modals.backup.downloadedAnnounce"));
          } catch {
            // benign-catch: object URL / download may be unavailable in restricted webviews
            showError(t("modals.backup.errFileRead"));
          }
        },
      },
    },
    icon(Download, "w-4 h-4 text-amber-400 shrink-0"),
    el("span", { text: t("modals.backup.downloadJsonBtn") }),
  );

  const importJsonBtn = el(
    "button",
    {
      id: "btn-backup-import-json",
      className:
        "min-h-[44px] bg-[#242752] hover:bg-[#2C3064] active:scale-[0.98] border border-white/15 rounded-xl flex items-center justify-center gap-2 px-3 text-[13px] font-semibold text-white transition-all",
      attrs: { type: "button" },
      on: {
        click: () => {
          clearBanners();
          fileInput.click();
        },
      },
    },
    icon(Upload, "w-4 h-4 text-amber-400 shrink-0"),
    el("span", { text: t("modals.backup.importJsonBtn") }),
  );

  const jsonBackupCard = el(
    "section",
    {
      className: "rounded-2xl bg-[#0F1126]/85 border border-white/10 p-4 flex flex-col gap-3",
      dataset: { purpose: "json-backup-card" },
    },
    el(
      "div",
      { className: "flex flex-col gap-1" },
      el("h3", {
        className: "text-sm font-semibold text-white tracking-tight",
        text: t("modals.backup.jsonHeading"),
      }),
      el("p", {
        className: "text-xs leading-snug text-slate-300/80",
        text: t("modals.backup.jsonDesc"),
      }),
    ),
    el("div", { className: "grid grid-cols-2 gap-2.5" }, downloadJsonBtn, importJsonBtn),
    fileInput,
  );

  const erasureSection = createLocalDataErasureSection({
    idPrefix: "backup",
    onExportBackup: () => downloadJsonBtn.click(),
    onReload: options.onReload,
  });

  const footerNoteEl = el("p", {
    id: "backup-modal-footer-note",
    className: "text-xs leading-relaxed text-slate-300/80 text-center px-1",
    text: t("modals.backup.footerNote"),
  });

  const body = el(
    "div",
    { className: "flex flex-col gap-4" },
    subtitleEl,
    errorBanner.element,
    successBanner.element,
    previewCard,
    transferCodeCard,
    jsonBackupCard,
    erasureSection.element,
  );

  const titleIcon = options.onBack
    ? el(
        "button",
        {
          id: "btn-backup-back",
          className:
            "min-w-[44px] min-h-[44px] -ms-1.5 rounded-xl flex items-center justify-center text-slate-300 hover:text-white hover:bg-white/10 transition-colors shrink-0",
          attrs: { type: "button", "aria-label": t("modals.backup.backAria") },
          on: {
            click: () => {
              const onBack = options.onBack;
              dialogHandle?.close();
              onBack?.();
            },
          },
        },
        icon(ChevronLeft, "w-5 h-5 rtl:rotate-180"),
      )
    : el(
        "span",
        {
          className:
            "w-10 h-10 rounded-xl bg-amber-500/15 border border-amber-500/35 text-amber-400 flex items-center justify-center shrink-0",
        },
        icon(ArrowLeftRight, "w-5 h-5"),
      );

  const timerSubbar = createModalRoundTimerSubbar(options.roundTimer);
  const cleanup = (): void => {
    disposed = true;
    clearCopyTimer();
    timerSubbar?.dispose();
    restoreInput.removeEventListener("input", handleRestoreInput);
  };

  dialogHandle = createAccessibleDialog(container, {
    id: "stats-backup-modal",
    titleId: "stats-backup-modal-title",
    titleText: t("modals.backup.title"),
    titleIcon,
    descriptionId: "backup-modal-subtitle",
    headerSubbar: timerSubbar?.element,
    body,
    footer: createFooterWithPrivacyButton(
      footerNoteEl,
      "btn-backup-privacy",
      options.onOpenPrivacyNotice,
      "compact",
    ),
    closeLabel: t("modals.backup.closeAria"),
    maxWidthClass: "max-w-md",
    initialFocus: () => (copyCodeBtn.disabled ? null : copyCodeBtn),
    onClose: () => {
      cleanup();
      options.onClose?.();
    },
  });

  timerSubbar?.announceAutoPauseIfNeeded();

  return {
    element: dialogHandle.element,
    close: () => {
      cleanup();
      dialogHandle?.close();
    },
  };
}
