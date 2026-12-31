/**
 * Shared Room Invite Panel component.
 *
 * Used by both the Lobby screen and the mid-game Room Invite modal so room code
 * display, bundled QR generation, localhost warning, copy-code, copy-link, and
 * native Web Share / clipboard fallback behave identically everywhere.
 */

import { Check, Copy, Eye, EyeOff, Lock, LockOpen, QrCode, Share2, TriangleAlert } from "lucide";
import { getLocale, t } from "@/i18n";
import { buildInviteUrl, isLocalhostUrl } from "@/network/url";
import type { GameCountry, UiLocale } from "@/types";
import { copyToClipboard, el, icon, type LucideIconNode, shareOrCopy } from "../dom";
import { createShareActionRow, supportsNativeWebShare } from "../shareIntents";

const COPY_FEEDBACK_MS = 2000;

type QrCodeApi = typeof import("qrcode");

let cachedQrCode: QrCodeApi | null = null;
let qrCodeLoaderPromise: Promise<QrCodeApi> | null = null;

function loadQrCode(): Promise<QrCodeApi> {
  if (cachedQrCode) {
    return Promise.resolve(cachedQrCode);
  }
  if (!qrCodeLoaderPromise) {
    qrCodeLoaderPromise = import("qrcode")
      .then((mod) => {
        const api = ((mod as { default?: QrCodeApi }).default ?? mod) as QrCodeApi;
        cachedQrCode = api;
        return api;
      })
      .catch((err) => {
        qrCodeLoaderPromise = null;
        throw err;
      });
  }
  return qrCodeLoaderPromise;
}

export interface InvitePanelIds {
  roomCode?: string;
  copyCodeBtn?: string;
  qrImg?: string;
  qrPlaceholder?: string;
  localWarning?: string;
  copyLinkBtn?: string;
  shareLinkBtn?: string;
  whatsappBtn?: string;
  telegramBtn?: string;
  xBtn?: string;
  lockToggleBtn?: string;
  spectatorsToggleBtn?: string;
  hideCodeToggleBtn?: string;
  qrRevealBtn?: string;
}

export interface InvitePanelOptions {
  roomCode: string;
  baseUrl: string;
  country?: GameCountry;
  locale?: UiLocale;
  onNotify: (message: string) => void;
  canToggleLock?: boolean;
  isLocked?: boolean;
  onToggleLock?: () => void;
  canToggleSpectators?: boolean;
  allowSpectators?: boolean;
  onToggleSpectators?: () => void;
  hideRoomCode?: boolean;
  onToggleHideRoomCode?: () => void;
  ids?: InvitePanelIds;
}

export interface InvitePanelHandle {
  element: HTMLElement;
  update: (
    roomCode: string,
    baseUrl: string,
    isLocked?: boolean,
    allowSpectators?: boolean,
    country?: GameCountry,
    hideRoomCode?: boolean,
  ) => void;
  dispose: () => void;
}

export function createInvitePanel(options: InvitePanelOptions): InvitePanelHandle {
  const ids = options.ids ?? {};
  let currentRoomCode = options.roomCode;
  let currentBaseUrl = options.baseUrl;
  let currentCountry = options.country;
  const getActiveLocale = (): UiLocale => options.locale ?? getLocale();
  let currentLocked = Boolean(options.isLocked);
  let currentAllowSpectators = options.allowSpectators !== false;
  let currentHideRoomCode = Boolean(options.hideRoomCode);
  let qrTemporarilyRevealed = false;
  let hasValidInviteUrl = false;
  let lastQrInviteUrl = "";
  let qrRequestSeq = 0;
  let disposed = false;
  const copyResetTimers = new Map<HTMLButtonElement, number>();

  const flashCopiedState = (
    button: HTMLButtonElement,
    labelEl: HTMLSpanElement,
    originalIcon: LucideIconNode,
    originalLabel: string,
    checkIconClass: string,
    originalAriaLabel?: string,
  ): void => {
    if (disposed) return;

    const existingTimer = copyResetTimers.get(button);
    if (existingTimer !== undefined) {
      window.clearTimeout(existingTimer);
    }

    const copiedText = t("vCpd");
    labelEl.textContent = copiedText;
    button.replaceChildren(icon(Check, checkIconClass), labelEl);
    button.dataset.copied = "true";
    if (originalAriaLabel !== undefined) {
      button.setAttribute("aria-label", copiedText);
    }

    const timer = window.setTimeout(() => {
      copyResetTimers.delete(button);
      if (disposed) return;
      labelEl.textContent = originalLabel;
      button.replaceChildren(icon(originalIcon, "w-4 h-4"), labelEl);
      delete button.dataset.copied;
      if (originalAriaLabel !== undefined) {
        button.setAttribute("aria-label", originalAriaLabel);
      }
    }, COPY_FEEDBACK_MS);

    copyResetTimers.set(button, timer);
  };

  const codeText = el("div", {
    id: ids.roomCode,
    className:
      "text-4xl sm:text-5xl font-black tracking-[0.22em] text-amber-300 select-all leading-none",
    text: currentRoomCode,
    attrs: { dir: "ltr" },
  });

  const syncCodeMaskUi = (): void => {
    if (currentHideRoomCode) {
      codeText.textContent = "••••";
      codeText.className =
        "text-4xl sm:text-5xl font-black tracking-[0.3em] text-amber-300 select-none leading-none";
      codeText.dataset.masked = "true";
      codeText.setAttribute("aria-label", t("vHcMaskA"));
    } else {
      codeText.textContent = currentRoomCode;
      codeText.className =
        "text-4xl sm:text-5xl font-black tracking-[0.22em] text-amber-300 select-all leading-none";
      delete codeText.dataset.masked;
      codeText.removeAttribute("aria-label");
    }
  };
  syncCodeMaskUi();

  const copyCodeLabel = el("span", { text: t("vCp") });
  const copyCodeBtn = el(
    "button",
    {
      id: ids.copyCodeBtn,
      className:
        "min-h-[44px] min-w-[44px] px-3 rounded-xl bg-slate-800/80 hover:bg-slate-700 border border-slate-600/70 text-slate-200 inline-flex items-center justify-center gap-1.5 text-xs font-bold transition",
      attrs: { type: "button", "aria-label": t("vCpA") },
      on: {
        click: async () => {
          const ok = await copyToClipboard(currentRoomCode);
          if (ok) {
            flashCopiedState(
              copyCodeBtn,
              copyCodeLabel,
              Copy,
              t("vCp"),
              "w-4 h-4 text-emerald-300",
              t("vCpA"),
            );
          }
          options.onNotify(ok ? t("vCpOk") : t("vCpEr"));
        },
      },
    },
    icon(Copy, "w-4 h-4"),
    copyCodeLabel,
  );

  const qrImg = el("img", {
    id: ids.qrImg,
    className: "w-[168px] h-[168px] rounded-2xl bg-white p-2 shadow-lg",
    attrs: {
      alt: t("vQrA", { code: currentRoomCode }),
      width: "168",
      height: "168",
      hidden: true,
    },
  });

  const qrPlaceholder = el(
    "div",
    {
      id: ids.qrPlaceholder,
      className:
        "w-[168px] h-[168px] rounded-2xl bg-slate-900/75 border border-dashed border-slate-600/80 flex flex-col items-center justify-center gap-2 text-slate-300 p-3 text-center text-xs",
    },
    icon(QrCode, "w-8 h-8 text-slate-400"),
    el("span", { text: t("vQrP") }),
  );

  const qrRevealBtn = el(
    "button",
    {
      id: ids.qrRevealBtn,
      className:
        "absolute inset-0 z-10 rounded-2xl bg-slate-900/80 hover:bg-slate-900/70 backdrop-blur-md border border-slate-600/70 flex flex-col items-center justify-center gap-2 px-3 text-center transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-300 cursor-pointer",
      attrs: { type: "button", hidden: true },
      dataset: { qrVeil: "true" },
      on: {
        click: () => {
          qrTemporarilyRevealed = true;
          syncQrMaskUi();
          copyLinkBtn.focus({ preventScroll: true });
        },
      },
    },
    icon(EyeOff, "w-6 h-6 text-amber-300 shrink-0"),
    el("span", {
      className: "text-xs font-bold text-slate-100 leading-snug",
      text: t("vQrV"),
    }),
  );

  const syncQrMaskUi = (): void => {
    const shouldVeil = currentHideRoomCode && !qrTemporarilyRevealed && hasValidInviteUrl;
    qrRevealBtn.hidden = !shouldVeil;
    qrImg.alt = currentHideRoomCode ? t("vQrAH") : t("vQrA", { code: currentRoomCode });
    if (shouldVeil) {
      qrImg.className =
        "w-[168px] h-[168px] rounded-2xl bg-white p-2 shadow-lg blur-md opacity-25 pointer-events-none select-none";
      qrImg.setAttribute("aria-hidden", "true");
    } else {
      qrImg.className = "w-[168px] h-[168px] rounded-2xl bg-white p-2 shadow-lg";
      qrImg.removeAttribute("aria-hidden");
    }
  };

  const localOriginWarning = el(
    "div",
    {
      id: ids.localWarning,
      className:
        "rounded-2xl border border-amber-400/40 bg-amber-500/12 px-3.5 py-2.5 text-xs text-amber-100 flex items-start gap-2 text-start leading-relaxed",
      attrs: { role: "note", hidden: true },
    },
    icon(TriangleAlert, "w-4 h-4 text-amber-300 shrink-0 mt-0.5"),
    el("span", {
      text: t("vLh"),
    }),
  );

  const refreshQr = (roomCode: string, baseUrl: string, country?: GameCountry): void => {
    if (disposed) return;

    const inviteUrl = buildInviteUrl(baseUrl, roomCode, country, getActiveLocale());
    const localWarn = isLocalhostUrl(baseUrl);
    localOriginWarning.hidden = !localWarn;

    if (!inviteUrl) {
      hasValidInviteUrl = false;
      qrRequestSeq += 1;
      qrImg.hidden = true;
      qrPlaceholder.hidden = false;
      lastQrInviteUrl = "";
      syncQrMaskUi();
      return;
    }

    hasValidInviteUrl = true;
    syncQrMaskUi();
    if (inviteUrl === lastQrInviteUrl) return;
    lastQrInviteUrl = inviteUrl;
    const reqSeq = ++qrRequestSeq;

    const renderQrWithApi = (api: QrCodeApi): Promise<string> =>
      api.toDataURL(inviteUrl, {
        width: 168,
        margin: 1,
        color: { dark: "#0f172a", light: "#ffffff" },
      });

    const dataUrlPromise = cachedQrCode
      ? renderQrWithApi(cachedQrCode)
      : loadQrCode().then((api) => {
          if (disposed || reqSeq !== qrRequestSeq || lastQrInviteUrl !== inviteUrl) {
            return "";
          }
          return renderQrWithApi(api);
        });

    void dataUrlPromise
      .then((dataUrl) => {
        if (!dataUrl || disposed || reqSeq !== qrRequestSeq || lastQrInviteUrl !== inviteUrl) {
          return;
        }
        qrImg.src = dataUrl;
        qrImg.hidden = false;
        qrPlaceholder.hidden = true;
        syncQrMaskUi();
      })
      .catch(() => {
        // benign-catch: QR code render failure falls back to placeholder
        if (disposed || reqSeq !== qrRequestSeq || lastQrInviteUrl !== inviteUrl) return;
        hasValidInviteUrl = false;
        qrImg.hidden = true;
        qrPlaceholder.hidden = false;
        syncQrMaskUi();
      });
  };

  const copyLinkLabel = el("span", { text: t("vCpL") });
  const copyLinkBtn = el(
    "button",
    {
      id: ids.copyLinkBtn,
      className:
        "flex-1 min-h-[44px] rounded-2xl btn-action-indigo text-white font-bold text-sm px-4 inline-flex items-center justify-center gap-2 transition",
      attrs: { type: "button" },
      on: {
        click: async () => {
          const link = buildInviteUrl(
            currentBaseUrl,
            currentRoomCode,
            currentCountry,
            getActiveLocale(),
          );
          if (!link) {
            options.onNotify(t("vNoL"));
            return;
          }
          const ok = await copyToClipboard(link);
          if (ok) {
            flashCopiedState(
              copyLinkBtn,
              copyLinkLabel,
              Copy,
              t("vCpL"),
              "w-4 h-4 text-emerald-200",
            );
          }
          options.onNotify(ok ? t("vLOk") : t("vCpEr"));
        },
      },
    },
    icon(Copy, "w-4 h-4"),
    copyLinkLabel,
  );

  const buildInviteMessage = (roomCode: string, link: string): string =>
    `${t("vShX", { code: roomCode })}\n${link}`;

  const hasNativeShare = supportsNativeWebShare();
  const shareButtonIcon: LucideIconNode = hasNativeShare ? Share2 : Copy;
  const shareButtonText = hasNativeShare ? t("vSh") : t("vCpM");
  const shareLinkLabel = el("span", { text: shareButtonText });
  const shareLinkBtn = el(
    "button",
    {
      id: ids.shareLinkBtn,
      className:
        "min-h-[44px] rounded-2xl bg-slate-800/85 hover:bg-slate-700 border border-slate-600/70 text-slate-100 font-bold text-sm px-4 inline-flex items-center justify-center gap-2 transition whitespace-nowrap",
      attrs: { type: "button", hidden: !hasNativeShare },
      dataset: { shareMode: hasNativeShare ? "native" : "copy" },
      on: {
        click: async () => {
          const link = buildInviteUrl(
            currentBaseUrl,
            currentRoomCode,
            currentCountry,
            getActiveLocale(),
          );
          if (!link) {
            options.onNotify(t("vNoL"));
            return;
          }
          const inviteText = t("vShX", { code: currentRoomCode });
          const fullInviteMessage = buildInviteMessage(currentRoomCode, link);
          const outcome = await shareOrCopy(
            {
              title: t("vShT", { code: currentRoomCode }),
              text: inviteText,
              url: link,
            },
            fullInviteMessage,
          );
          if (outcome === "shared" || outcome === "aborted") {
            return;
          }
          if (outcome === "copied") {
            flashCopiedState(
              shareLinkBtn,
              shareLinkLabel,
              shareButtonIcon,
              shareButtonText,
              "w-4 h-4 text-emerald-300",
            );
            options.onNotify(t("vMOk"));
          } else {
            options.onNotify(t("vShE"));
          }
        },
      },
    },
    icon(shareButtonIcon, "w-4 h-4"),
    shareLinkLabel,
  );

  const directShareRow = createShareActionRow({
    getPayload: () => {
      const link = buildInviteUrl(
        currentBaseUrl,
        currentRoomCode,
        currentCountry,
        getActiveLocale(),
      );
      if (!link) return null;
      return {
        title: t("vShT", { code: currentRoomCode }),
        text: t("vShX", { code: currentRoomCode }),
        url: link,
        fallbackText: buildInviteMessage(currentRoomCode, link),
      };
    },
    onUnavailable: () => options.onNotify(t("vNoL")),
    onPopupBlockedCopied: (message) => options.onNotify(message),
    onFailed: () => options.onNotify(t("vShE")),
    includePrimaryAction: false,
    compact: true,
    ids: {
      whatsapp: ids.whatsappBtn,
      telegram: ids.telegramBtn,
      x: ids.xBtn,
    },
  });

  const showLockToggle = Boolean(options.canToggleLock && options.onToggleLock);
  let lockToggleBtn: HTMLButtonElement | null = null;
  let lockStatusHint: HTMLElement | null = null;

  const syncLockToggleUi = (): void => {
    if (lockToggleBtn) {
      const lockLabel = t("nav.lockRoom");
      lockToggleBtn.setAttribute("aria-checked", String(currentLocked));
      lockToggleBtn.setAttribute("aria-label", lockLabel);
      lockToggleBtn.dataset.roomLocked = String(currentLocked);
      lockToggleBtn.className = currentLocked
        ? "w-full min-h-[44px] px-3.5 py-2 rounded-2xl border border-amber-400/55 bg-amber-400/15 hover:bg-amber-400/20 text-amber-100 flex items-center justify-between gap-3 transition"
        : "w-full min-h-[44px] px-3.5 py-2 rounded-2xl border border-slate-400/80 bg-slate-900/65 hover:bg-slate-800/80 text-slate-200 flex items-center justify-between gap-3 transition";

      const labelWrap = el(
        "span",
        { className: "flex items-center gap-2 text-sm font-bold" },
        icon(
          currentLocked ? Lock : LockOpen,
          currentLocked ? "w-4 h-4 text-amber-300 shrink-0" : "w-4 h-4 text-slate-300 shrink-0",
        ),
        el("span", { text: lockLabel }),
      );
      const track = el(
        "span",
        {
          className:
            "namesis-switch-track w-11 h-6 rounded-full inline-flex items-center justify-start transition-colors shrink-0",
          dataset: { switchTrack: "true", checked: String(currentLocked) },
        },
        el("span", {
          className: `inline-block w-5 h-5 rounded-full bg-white shadow transition-transform duration-200 ${currentLocked ? "rtl:-translate-x-5 ltr:translate-x-5" : "translate-x-0"}`,
        }),
      );
      lockToggleBtn.replaceChildren(labelWrap, track);
    }

    if (lockStatusHint) {
      lockStatusHint.hidden = !currentLocked;
    }
  };

  if (showLockToggle) {
    lockToggleBtn = el("button", {
      id: ids.lockToggleBtn,
      attrs: {
        type: "button",
        role: "switch",
        "aria-checked": String(currentLocked),
      },
      on: {
        click: () => {
          options.onToggleLock?.();
        },
      },
    });

    lockStatusHint = el("p", {
      className: "text-[11px] font-semibold text-amber-200/90 leading-relaxed",
      text: t("vLkH"),
      attrs: { hidden: !currentLocked },
    });

    syncLockToggleUi();
  }

  const showSpectatorsToggle = Boolean(options.canToggleSpectators && options.onToggleSpectators);
  let spectatorsToggleBtn: HTMLButtonElement | null = null;

  const syncSpectatorsToggleUi = (): void => {
    if (!spectatorsToggleBtn) return;
    const on = currentAllowSpectators;
    spectatorsToggleBtn.setAttribute("aria-checked", String(on));
    spectatorsToggleBtn.setAttribute("aria-label", on ? t("vSp1") : t("vSp0"));
    spectatorsToggleBtn.dataset.allowSpectators = String(on);
    spectatorsToggleBtn.className = `w-full min-h-[44px] px-3.5 py-2 rounded-2xl border flex items-center justify-between gap-3 transition ${
      on
        ? "border-cyan-400/50 bg-cyan-500/15 hover:bg-cyan-500/20 text-cyan-100"
        : "border-slate-400/80 bg-slate-900/65 hover:bg-slate-800/80 text-slate-200"
    }`;

    const labelWrap = el(
      "span",
      { className: "flex items-center gap-2 text-sm font-bold" },
      icon(on ? Eye : EyeOff, `w-4 h-4 shrink-0 ${on ? "text-cyan-300" : "text-slate-400"}`),
      el("span", { text: t("vSp") }),
    );
    const track = el(
      "span",
      {
        className:
          "namesis-switch-track w-11 h-6 rounded-full inline-flex items-center justify-start transition-colors shrink-0",
        dataset: { switchTrack: "true", checked: String(on) },
      },
      el("span", {
        className: `inline-block w-5 h-5 rounded-full bg-white shadow transition-transform duration-200 ${on ? "rtl:-translate-x-5 ltr:translate-x-5" : "translate-x-0"}`,
      }),
    );
    spectatorsToggleBtn.replaceChildren(labelWrap, track);
  };

  if (showSpectatorsToggle) {
    spectatorsToggleBtn = el("button", {
      id: ids.spectatorsToggleBtn,
      attrs: {
        type: "button",
        role: "switch",
        "aria-checked": String(currentAllowSpectators),
      },
      on: {
        click: () => {
          options.onToggleSpectators?.();
        },
      },
    });
    syncSpectatorsToggleUi();
  }

  const showHideCodeToggle = Boolean(options.onToggleHideRoomCode);
  let hideCodeToggleBtn: HTMLButtonElement | null = null;
  let hideCodeStatusHint: HTMLElement | null = null;

  const syncHideCodeToggleUi = (): void => {
    if (hideCodeToggleBtn) {
      const hideLabel = t("vHc");
      hideCodeToggleBtn.setAttribute("aria-checked", String(currentHideRoomCode));
      hideCodeToggleBtn.setAttribute("aria-label", hideLabel);
      hideCodeToggleBtn.dataset.hideRoomCode = String(currentHideRoomCode);
      hideCodeToggleBtn.className = currentHideRoomCode
        ? "w-full min-h-[44px] px-3.5 py-2 rounded-2xl border border-amber-400/55 bg-amber-400/15 hover:bg-amber-400/20 text-amber-100 flex items-center justify-between gap-3 transition"
        : "w-full min-h-[44px] px-3.5 py-2 rounded-2xl border border-slate-400/80 bg-slate-900/65 hover:bg-slate-800/80 text-slate-200 flex items-center justify-between gap-3 transition";

      const labelWrap = el(
        "span",
        { className: "flex items-center gap-2 text-sm font-bold" },
        icon(
          currentHideRoomCode ? EyeOff : Eye,
          currentHideRoomCode
            ? "w-4 h-4 text-amber-300 shrink-0"
            : "w-4 h-4 text-slate-300 shrink-0",
        ),
        el("span", { text: hideLabel }),
      );
      const track = el(
        "span",
        {
          className:
            "namesis-switch-track w-11 h-6 rounded-full inline-flex items-center justify-start transition-colors shrink-0",
          dataset: { switchTrack: "true", checked: String(currentHideRoomCode) },
        },
        el("span", {
          className: `inline-block w-5 h-5 rounded-full bg-white shadow transition-transform duration-200 ${currentHideRoomCode ? "rtl:-translate-x-5 ltr:translate-x-5" : "translate-x-0"}`,
        }),
      );
      hideCodeToggleBtn.replaceChildren(labelWrap, track);
    }

    if (hideCodeStatusHint) {
      hideCodeStatusHint.hidden = !currentHideRoomCode;
    }
  };

  if (showHideCodeToggle) {
    hideCodeToggleBtn = el("button", {
      id: ids.hideCodeToggleBtn,
      attrs: {
        type: "button",
        role: "switch",
        "aria-checked": String(currentHideRoomCode),
      },
      on: {
        click: () => {
          options.onToggleHideRoomCode?.();
        },
      },
    });

    hideCodeStatusHint = el("p", {
      className: "text-[11px] font-semibold text-amber-200/90 leading-relaxed",
      text: t("vHcH"),
      attrs: { hidden: !currentHideRoomCode },
    });

    syncHideCodeToggleUi();
  }

  const element = el(
    "div",
    { className: "w-full flex flex-col items-center text-center gap-4" },
    el(
      "div",
      { className: "space-y-1.5" },
      el("div", {
        className: "text-xs font-bold uppercase tracking-wider text-slate-300",
        text: t("vH"),
      }),
      el("div", { className: "flex items-center justify-center gap-2.5" }, codeText, copyCodeBtn),
    ),
    el(
      "div",
      {
        className:
          "relative w-[168px] h-[168px] flex items-center justify-center rounded-2xl overflow-hidden",
      },
      qrImg,
      qrPlaceholder,
      qrRevealBtn,
    ),
    localOriginWarning,
    el("div", { className: "w-full flex items-center gap-2.5" }, copyLinkBtn, shareLinkBtn),
    directShareRow.element,
    lockToggleBtn
      ? el("div", { className: "w-full space-y-1.5" }, lockToggleBtn, lockStatusHint)
      : null,
    spectatorsToggleBtn,
    hideCodeToggleBtn
      ? el("div", { className: "w-full space-y-1.5" }, hideCodeToggleBtn, hideCodeStatusHint)
      : null,
  );

  const update = (
    roomCode: string,
    baseUrl: string,
    isLocked?: boolean,
    allowSpectators?: boolean,
    country?: GameCountry,
    hideRoomCode?: boolean,
  ): void => {
    if (disposed) return;
    currentRoomCode = roomCode;
    currentBaseUrl = baseUrl;
    if (country !== undefined) {
      currentCountry = country;
    }
    if (isLocked !== undefined && currentLocked !== isLocked) {
      currentLocked = isLocked;
      syncLockToggleUi();
    }
    if (allowSpectators !== undefined && currentAllowSpectators !== allowSpectators) {
      currentAllowSpectators = allowSpectators;
      syncSpectatorsToggleUi();
    }
    if (hideRoomCode !== undefined && currentHideRoomCode !== hideRoomCode) {
      currentHideRoomCode = hideRoomCode;
      if (currentHideRoomCode) {
        qrTemporarilyRevealed = false;
      }
      syncHideCodeToggleUi();
    }
    syncCodeMaskUi();
    refreshQr(roomCode, baseUrl, currentCountry);
  };

  const dispose = (): void => {
    disposed = true;
    qrRequestSeq += 1;
    lastQrInviteUrl = "";
    for (const timer of copyResetTimers.values()) {
      window.clearTimeout(timer);
    }
    copyResetTimers.clear();
    directShareRow.dispose();
  };

  refreshQr(currentRoomCode, currentBaseUrl, currentCountry);

  return {
    element,
    update,
    dispose,
  };
}
