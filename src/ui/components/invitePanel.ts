/**
 * Shared Room Invite Panel component.
 *
 * Used by both the Lobby screen and the mid-game Room Invite modal so room code
 * display, bundled QR generation, localhost warning, copy-code, copy-link, and
 * native Web Share / clipboard fallback behave identically everywhere.
 */

import { Check, Copy, Eye, EyeOff, Lock, LockOpen, QrCode, Share2, TriangleAlert } from "lucide";
import { buildInviteUrl, isLocalhostUrl } from "@/network";
import { copyToClipboard, el, icon, isShareAbortError, type LucideIconNode } from "../dom";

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
  lockToggleBtn?: string;
  spectatorsToggleBtn?: string;
}

export interface InvitePanelOptions {
  roomCode: string;
  baseUrl: string;
  onNotify: (message: string) => void;
  canToggleLock?: boolean;
  isLocked?: boolean;
  onToggleLock?: () => void;
  canToggleSpectators?: boolean;
  allowSpectators?: boolean;
  onToggleSpectators?: () => void;
  ids?: InvitePanelIds;
}

export interface InvitePanelHandle {
  element: HTMLElement;
  update: (
    roomCode: string,
    baseUrl: string,
    isLocked?: boolean,
    allowSpectators?: boolean,
  ) => void;
  dispose: () => void;
}

export function createInvitePanel(options: InvitePanelOptions): InvitePanelHandle {
  const ids = options.ids ?? {};
  let currentRoomCode = options.roomCode;
  let currentBaseUrl = options.baseUrl;
  let currentLocked = Boolean(options.isLocked);
  let currentAllowSpectators = options.allowSpectators !== false;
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

    labelEl.textContent = "הועתק!";
    button.replaceChildren(icon(Check, checkIconClass), labelEl);
    button.dataset.copied = "true";
    if (originalAriaLabel !== undefined) {
      button.setAttribute("aria-label", "הועתק!");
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

  const copyCodeLabel = el("span", { text: "העתק" });
  const copyCodeBtn = el(
    "button",
    {
      id: ids.copyCodeBtn,
      className:
        "min-h-[44px] min-w-[44px] px-3 rounded-xl bg-slate-800/80 hover:bg-slate-700 border border-slate-600/70 text-slate-200 inline-flex items-center justify-center gap-1.5 text-xs font-bold transition",
      attrs: { type: "button", "aria-label": "העתק קוד חדר" },
      on: {
        click: async () => {
          const ok = await copyToClipboard(currentRoomCode);
          if (ok) {
            flashCopiedState(
              copyCodeBtn,
              copyCodeLabel,
              Copy,
              "העתק",
              "w-4 h-4 text-emerald-300",
              "העתק קוד חדר",
            );
          }
          options.onNotify(ok ? "קוד החדר הועתק!" : "לא ניתן להעתיק אוטומטית");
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
      alt: `קוד QR להצטרפות לחדר ${currentRoomCode}`,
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
    el("span", { text: "קוד QR זמין כאשר האתר מתארח בכתובת אינטרנט" }),
  );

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
      text: "רצים על localhost — טלפונים ברשת לא יוכלו לפתוח קישור זה. פרסמו את האתר כדי לסרוק מטלפונים, או שחקו בטאבים נוספים / מול בוטים!",
    }),
  );

  const refreshQr = (roomCode: string, baseUrl: string): void => {
    if (disposed) return;

    const inviteUrl = buildInviteUrl(baseUrl, roomCode);
    const localWarn = isLocalhostUrl(baseUrl);
    localOriginWarning.hidden = !localWarn;

    if (!inviteUrl) {
      qrRequestSeq += 1;
      qrImg.hidden = true;
      qrPlaceholder.hidden = false;
      lastQrInviteUrl = "";
      return;
    }

    if (inviteUrl === lastQrInviteUrl) return;
    lastQrInviteUrl = inviteUrl;
    const reqSeq = ++qrRequestSeq;

    qrImg.alt = `קוד QR להצטרפות לחדר ${roomCode}`;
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
      })
      .catch(() => {
        if (disposed || reqSeq !== qrRequestSeq || lastQrInviteUrl !== inviteUrl) return;
        qrImg.hidden = true;
        qrPlaceholder.hidden = false;
      });
  };

  const copyLinkLabel = el("span", { text: "העתק קישור להזמנה" });
  const copyLinkBtn = el(
    "button",
    {
      id: ids.copyLinkBtn,
      className:
        "flex-1 min-h-[44px] rounded-2xl btn-action-indigo text-white font-bold text-sm px-4 inline-flex items-center justify-center gap-2 transition",
      attrs: { type: "button" },
      on: {
        click: async () => {
          const link = buildInviteUrl(currentBaseUrl, currentRoomCode);
          if (!link) {
            options.onNotify("אין קישור ציבורי זמין להעתקה כרגע");
            return;
          }
          const ok = await copyToClipboard(link);
          if (ok) {
            flashCopiedState(
              copyLinkBtn,
              copyLinkLabel,
              Copy,
              "העתק קישור להזמנה",
              "w-4 h-4 text-emerald-200",
            );
          }
          options.onNotify(ok ? "הקישור הועתק! שלחו לחברים בוואטסאפ" : "לא ניתן להעתיק אוטומטית");
        },
      },
    },
    icon(Copy, "w-4 h-4"),
    copyLinkLabel,
  );

  const shareLinkLabel = el("span", { text: "שתף" });
  const shareLinkBtn = el(
    "button",
    {
      id: ids.shareLinkBtn,
      className:
        "min-h-[44px] rounded-2xl bg-slate-800/85 hover:bg-slate-700 border border-slate-600/70 text-slate-100 font-bold text-sm px-4 inline-flex items-center justify-center gap-2 transition",
      attrs: { type: "button" },
      on: {
        click: async () => {
          const link = buildInviteUrl(currentBaseUrl, currentRoomCode);
          if (!link) {
            options.onNotify("אין קישור ציבורי לשיתוף כרגע");
            return;
          }
          if (typeof navigator !== "undefined" && typeof navigator.share === "function") {
            try {
              await navigator.share({
                title: `Namesis — הצטרפו לחדר ${currentRoomCode}`,
                text: `בואו לשחק Namesis! קוד חדר: ${currentRoomCode}`,
                url: link,
              });
              return;
            } catch (err) {
              if (isShareAbortError(err)) {
                return;
              }
              // Share failed — fall back to copy
            }
          }
          const ok = await copyToClipboard(link);
          if (ok) {
            flashCopiedState(
              shareLinkBtn,
              shareLinkLabel,
              Share2,
              "שתף",
              "w-4 h-4 text-emerald-300",
            );
          }
          options.onNotify(ok ? "הקישור הועתק! שלחו לחברים בוואטסאפ" : "לא ניתן לשתף כרגע");
        },
      },
    },
    icon(Share2, "w-4 h-4"),
    shareLinkLabel,
  );

  const showLockToggle = Boolean(options.canToggleLock && options.onToggleLock);
  let lockToggleBtn: HTMLButtonElement | null = null;
  let lockStatusHint: HTMLElement | null = null;

  const syncLockToggleUi = (): void => {
    if (lockToggleBtn) {
      lockToggleBtn.setAttribute("aria-checked", String(currentLocked));
      lockToggleBtn.setAttribute(
        "aria-label",
        currentLocked ? "החדר נעול — לחצו לפתיחת החדר" : "החדר פתוח — לחצו לנעילת החדר",
      );
      lockToggleBtn.dataset.roomLocked = String(currentLocked);
      lockToggleBtn.className = currentLocked
        ? "w-full min-h-[44px] px-3.5 py-2 rounded-2xl border border-amber-400/55 bg-amber-400/15 hover:bg-amber-400/20 text-amber-100 flex items-center justify-between gap-3 transition"
        : "w-full min-h-[44px] px-3.5 py-2 rounded-2xl border border-slate-700/80 bg-slate-900/65 hover:bg-slate-800/80 text-slate-200 flex items-center justify-between gap-3 transition";

      const labelWrap = el(
        "span",
        { className: "flex items-center gap-2 text-sm font-bold" },
        icon(
          currentLocked ? Lock : LockOpen,
          currentLocked ? "w-4 h-4 text-amber-300 shrink-0" : "w-4 h-4 text-slate-300 shrink-0",
        ),
        el("span", { text: currentLocked ? "החדר נעול" : "החדר פתוח" }),
      );
      const track = el(
        "span",
        {
          className: `w-11 h-6 rounded-full p-0.5 inline-flex items-center justify-start transition-colors shrink-0 ${currentLocked ? "bg-amber-400" : "bg-slate-700"}`,
          dataset: { switchTrack: "true" },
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
      text: "מצטרפים חדשים חסומים — שחקנים קיימים עדיין יכולים להתחבר מחדש.",
      attrs: { hidden: !currentLocked },
    });

    syncLockToggleUi();
  }

  const showSpectatorsToggle = Boolean(options.canToggleSpectators && options.onToggleSpectators);
  let spectatorsToggleBtn: HTMLButtonElement | null = null;

  const syncSpectatorsToggleUi = (): void => {
    if (!spectatorsToggleBtn) return;
    spectatorsToggleBtn.setAttribute("aria-checked", String(currentAllowSpectators));
    spectatorsToggleBtn.setAttribute(
      "aria-label",
      currentAllowSpectators
        ? "אפשר צופים פעיל — לחצו לכיבוי צפייה בחדר"
        : "אפשר צופים כבוי — לחצו להפעלת צפייה בחדר",
    );
    spectatorsToggleBtn.dataset.allowSpectators = String(currentAllowSpectators);
    spectatorsToggleBtn.className = currentAllowSpectators
      ? "w-full min-h-[44px] px-3.5 py-2 rounded-2xl border border-cyan-400/50 bg-cyan-500/15 hover:bg-cyan-500/20 text-cyan-100 flex items-center justify-between gap-3 transition"
      : "w-full min-h-[44px] px-3.5 py-2 rounded-2xl border border-slate-700/80 bg-slate-900/65 hover:bg-slate-800/80 text-slate-200 flex items-center justify-between gap-3 transition";

    const labelWrap = el(
      "span",
      { className: "flex items-center gap-2 text-sm font-bold" },
      icon(
        currentAllowSpectators ? Eye : EyeOff,
        currentAllowSpectators
          ? "w-4 h-4 text-cyan-300 shrink-0"
          : "w-4 h-4 text-slate-400 shrink-0",
      ),
      el("span", { text: "אפשר צופים" }),
    );
    const track = el(
      "span",
      {
        className: `w-11 h-6 rounded-full p-0.5 inline-flex items-center justify-start transition-colors shrink-0 ${currentAllowSpectators ? "bg-cyan-400" : "bg-slate-700"}`,
        dataset: { switchTrack: "true" },
      },
      el("span", {
        className: `inline-block w-5 h-5 rounded-full bg-white shadow transition-transform duration-200 ${currentAllowSpectators ? "rtl:-translate-x-5 ltr:translate-x-5" : "translate-x-0"}`,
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

  const element = el(
    "div",
    { className: "w-full flex flex-col items-center text-center gap-4" },
    el(
      "div",
      { className: "space-y-1.5" },
      el("div", {
        className: "text-xs font-bold uppercase tracking-wider text-slate-300",
        text: "קוד החדר להצטרפות",
      }),
      el("div", { className: "flex items-center justify-center gap-2.5" }, codeText, copyCodeBtn),
    ),
    el("div", { className: "flex items-center justify-center" }, qrImg, qrPlaceholder),
    localOriginWarning,
    el("div", { className: "w-full flex items-center gap-2.5" }, copyLinkBtn, shareLinkBtn),
    lockToggleBtn
      ? el("div", { className: "w-full space-y-1.5" }, lockToggleBtn, lockStatusHint)
      : null,
    spectatorsToggleBtn,
  );

  const update = (
    roomCode: string,
    baseUrl: string,
    isLocked?: boolean,
    allowSpectators?: boolean,
  ): void => {
    if (disposed) return;
    currentRoomCode = roomCode;
    currentBaseUrl = baseUrl;
    if (isLocked !== undefined && currentLocked !== isLocked) {
      currentLocked = isLocked;
      syncLockToggleUi();
    }
    if (allowSpectators !== undefined && currentAllowSpectators !== allowSpectators) {
      currentAllowSpectators = allowSpectators;
      syncSpectatorsToggleUi();
    }
    if (codeText.textContent !== roomCode) {
      codeText.textContent = roomCode;
    }
    refreshQr(roomCode, baseUrl);
  };

  const dispose = (): void => {
    disposed = true;
    qrRequestSeq += 1;
    lastQrInviteUrl = "";
    for (const timer of copyResetTimers.values()) {
      window.clearTimeout(timer);
    }
    copyResetTimers.clear();
  };

  refreshQr(currentRoomCode, currentBaseUrl);

  return {
    element,
    update,
    dispose,
  };
}
