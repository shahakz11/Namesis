/**
 * Shared Room Invite Panel component.
 *
 * Used by both the Lobby screen and the mid-game Room Invite modal so room code
 * display, bundled QR generation, localhost warning, copy-code, copy-link, and
 * native Web Share / clipboard fallback behave identically everywhere.
 */

import { AlertTriangle, Copy, QrCode, Share2 } from "lucide";
import { buildInviteUrl, isLocalhostUrl } from "@/network";
import { copyToClipboard, el, icon, isShareAbortError } from "../dom";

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
}

export interface InvitePanelOptions {
  roomCode: string;
  baseUrl: string;
  onNotify: (message: string) => void;
  ids?: InvitePanelIds;
}

export interface InvitePanelHandle {
  element: HTMLElement;
  update: (roomCode: string, baseUrl: string) => void;
  dispose: () => void;
}

export function createInvitePanel(options: InvitePanelOptions): InvitePanelHandle {
  const ids = options.ids ?? {};
  let currentRoomCode = options.roomCode;
  let currentBaseUrl = options.baseUrl;
  let lastQrInviteUrl = "";
  let qrRequestSeq = 0;
  let disposed = false;

  const codeText = el("div", {
    id: ids.roomCode,
    className:
      "text-4xl sm:text-5xl font-black tracking-[0.22em] text-amber-300 select-all leading-none",
    text: currentRoomCode,
    attrs: { dir: "ltr" },
  });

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
          options.onNotify(ok ? "קוד החדר הועתק!" : "לא ניתן להעתיק אוטומטית");
        },
      },
    },
    icon(Copy, "w-4 h-4"),
    el("span", { text: "העתק" }),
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
    icon(AlertTriangle, "w-4 h-4 text-amber-300 shrink-0 mt-0.5"),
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

  const copyLinkBtn = el(
    "button",
    {
      id: ids.copyLinkBtn,
      className:
        "flex-1 min-h-[44px] rounded-2xl bg-indigo-500/90 hover:bg-indigo-400 text-white font-bold text-sm px-4 inline-flex items-center justify-center gap-2 transition",
      attrs: { type: "button" },
      on: {
        click: async () => {
          const link = buildInviteUrl(currentBaseUrl, currentRoomCode);
          if (!link) {
            options.onNotify("אין קישור ציבורי זמין להעתקה כרגע");
            return;
          }
          const ok = await copyToClipboard(link);
          options.onNotify(ok ? "הקישור הועתק! שלחו לחברים בוואטסאפ" : "לא ניתן להעתיק אוטומטית");
        },
      },
    },
    icon(Copy, "w-4 h-4"),
    el("span", { text: "העתק קישור להזמנה" }),
  );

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
          options.onNotify(ok ? "הקישור הועתק! שלחו לחברים בוואטסאפ" : "לא ניתן לשתף כרגע");
        },
      },
    },
    icon(Share2, "w-4 h-4"),
    el("span", { text: "שתף" }),
  );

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
  );

  const update = (roomCode: string, baseUrl: string): void => {
    if (disposed) return;
    currentRoomCode = roomCode;
    currentBaseUrl = baseUrl;
    if (codeText.textContent !== roomCode) {
      codeText.textContent = roomCode;
    }
    refreshQr(roomCode, baseUrl);
  };

  const dispose = (): void => {
    disposed = true;
    qrRequestSeq += 1;
    lastQrInviteUrl = "";
  };

  refreshQr(currentRoomCode, currentBaseUrl);

  return {
    element,
    update,
    dispose,
  };
}
