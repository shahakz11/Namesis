/**
 * Home screen resume banners (saved host session, saved player session) and
 * imported rule-preset banner.
 */

import { Crown, RotateCcw, X } from "lucide";
import { t } from "@/i18n";
import type { RulePresetDeepLink } from "@/network/rulePresets";
import type { RoundPhase } from "@/types";
import { sanitizeRoomCode } from "@/typesValidators";
import {
  decorativeSeparator,
  el,
  formatCount,
  icon,
  renderMaskedValue,
  setDisabledPreservingFocus,
  transferFocusIfContained,
} from "../../dom";
import { importedPresetBannerLoader } from "../../loaders/componentLoaders";

export interface ResumeSessionInfo {
  roomCode: string;
  nickname: string;
}

export interface ResumeHostSessionInfo {
  roomCode: string;
  phase: RoundPhase;
  round: number;
  roundsCount: number;
  playerCount: number;
}

interface ResumeBannerOptions {
  bannerId: string;
  heading: string;
  body: ReadonlyArray<Node | string>;
  cardAccentClass: string;
  iconBadgeAccentClass: string;
  headingAccentClass: string;
  iconEl: SVGElement;
  actionId: string;
  actionLabel: string;
  actionAccentClass: string;
  onAction: () => void;
  dismissId: string;
  dismissAriaLabel: string;
  onDismiss: () => void;
}

function createResumeBanner(options: ResumeBannerOptions): {
  banner: HTMLElement;
  actionBtn: HTMLButtonElement;
} {
  const actionBtn = el(
    "button",
    {
      id: options.actionId,
      className: `flex-1 min-h-[46px] rounded-2xl ${options.actionAccentClass} disabled:opacity-60 text-slate-950 font-black text-sm sm:text-base px-4 inline-flex items-center justify-center gap-2 shadow-lg transition`,
      attrs: { type: "button" },
      on: {
        click: options.onAction,
      },
    },
    icon(RotateCcw, "w-4 h-4 shrink-0"),
    el("span", { text: options.actionLabel }),
  );

  const dismissBtn = el(
    "button",
    {
      id: options.dismissId,
      className:
        "min-h-[46px] min-w-[46px] px-3 rounded-2xl bg-slate-900/75 hover:bg-slate-800 border border-slate-700/80 text-slate-300 hover:text-white text-xs font-bold inline-flex items-center justify-center gap-1 transition shrink-0",
      attrs: { type: "button", "aria-label": options.dismissAriaLabel },
      on: {
        click: options.onDismiss,
      },
    },
    icon(X, "w-4 h-4 shrink-0"),
    el("span", { text: t("home.dismiss") }),
  );

  const banner = el(
    "section",
    {
      id: options.bannerId,
      className: `glass-card-highlight rounded-3xl p-4 sm:p-5 border ${options.cardAccentClass} space-y-3`,
      attrs: { "aria-label": options.heading },
    },
    el(
      "div",
      { className: "flex items-start gap-2.5" },
      el(
        "span",
        {
          className: `w-9 h-9 rounded-xl ${options.iconBadgeAccentClass} border flex items-center justify-center shrink-0 mt-0.5`,
          attrs: { "aria-hidden": "true" },
        },
        options.iconEl,
      ),
      el(
        "div",
        { className: "min-w-0 flex-1 space-y-0.5" },
        el("h2", {
          className: `text-base font-black ${options.headingAccentClass}`,
          text: options.heading,
        }),
        el(
          "p",
          {
            className: "text-sm font-semibold text-slate-100 leading-relaxed break-words",
          },
          ...options.body,
        ),
      ),
    ),
    el("div", { className: "flex items-center gap-2" }, actionBtn, dismissBtn),
  );

  return { banner, actionBtn };
}

interface HomeResumeBannersOptions {
  deepLinked: boolean;
  hideRoomCode?: boolean;
  resumeSession?: ResumeSessionInfo | null;
  resumeHostSession?: ResumeHostSessionInfo | null;
  pendingRulePreset?: RulePresetDeepLink | null;
  pendingRulePresetSaved?: boolean;
  getFocusFallbacks: () => ReadonlyArray<HTMLElement | null>;
  getPresetFocusFallbacks: () => ReadonlyArray<HTMLElement | null>;
  onJoinRoom: (roomCode: string, nickname: string) => void;
  onResumeSession?: (roomCode: string, nickname: string) => void;
  onDismissResumeSession?: () => void;
  onResumeHostSession?: () => void;
  onDismissResumeHostSession?: () => void;
  onHostImportedPreset?: (preset: RulePresetDeepLink) => void;
  onImportedPresetSaveResult?: (saved: boolean, toastMessage: string | null) => void;
  onDismissImportedPreset?: () => void;
}

interface HomeResumeBannersView {
  importedPresetBanner: HTMLElement | null;
  resumeHostBanner: HTMLElement | null;
  resumeBanner: HTMLElement | null;
  setOnlineState: (isJoining: boolean, isOffline: boolean) => void;
  clearResumeSession: () => void;
}

export function createHomeResumeBanners(options: HomeResumeBannersOptions): HomeResumeBannersView {
  const hideRoomCode = Boolean(options.hideRoomCode);
  let resumeHostBtn: HTMLButtonElement | null = null;
  let resumeHostBanner: HTMLElement | null = null;
  let resumeBtn: HTMLButtonElement | null = null;
  let resumeBanner: HTMLElement | null = null;

  const renderBannerRoomCode = (roomCode: string): Array<Node | string> => {
    if (!hideRoomCode) {
      return [el("bdi", { attrs: { dir: "ltr" }, text: roomCode })];
    }
    return [
      el(
        "bdi",
        {
          className: "tracking-[0.2em] select-none font-black",
          attrs: { dir: "ltr" },
          dataset: { masked: "true" },
        },
        renderMaskedValue("••••", t("home.roomCodeHiddenSr")),
      ),
      " ",
      el("span", {
        className:
          "inline-flex items-center px-2 py-0.5 rounded-full bg-slate-950/70 border border-amber-300/45 text-amber-200 text-[11px] font-bold leading-tight align-middle",
        text: t("home.roomCodeHiddenBadge"),
        dataset: { roomCodeHiddenBadge: "true" },
      }),
    ];
  };

  const activeHostResume =
    !options.deepLinked && options.resumeHostSession
      ? {
          ...options.resumeHostSession,
          roomCode: sanitizeRoomCode(options.resumeHostSession.roomCode),
        }
      : null;

  if (activeHostResume?.roomCode) {
    const phaseLabel =
      activeHostResume.phase === "lobby"
        ? t("home.phaseLobby")
        : activeHostResume.phase === "results"
          ? t("home.phaseResults", {
              round: activeHostResume.round,
              roundsCount: activeHostResume.roundsCount,
            })
          : activeHostResume.phase === "podium"
            ? t("home.phasePodium")
            : t("home.phaseRound", {
                round: activeHostResume.round,
                roundsCount: activeHostResume.roundsCount,
              });
    const hostResumeBody: Array<string | Node> = [
      t("home.resumeHostRoomPrefix"),
      ...renderBannerRoomCode(activeHostResume.roomCode),
      " (",
      phaseLabel,
    ];
    if (activeHostResume.playerCount > 0) {
      hostResumeBody.push(
        " ",
        decorativeSeparator(""),
        " ",
        formatCount(activeHostResume.playerCount, t("count.player.one"), t("count.player.other")),
      );
    }
    hostResumeBody.push(t("home.resumeHostBodySuffix"));

    const hostResume = createResumeBanner({
      bannerId: "resume-host-session-banner",
      heading: t("home.resumeHostHeading"),
      body: hostResumeBody,
      cardAccentClass: "border-emerald-400/50 bg-emerald-500/10",
      iconBadgeAccentClass: "bg-emerald-400/20 border-emerald-400/45 text-emerald-300",
      headingAccentClass: "text-emerald-200",
      iconEl: icon(Crown, "w-4 h-4"),
      actionId: "btn-resume-host-session",
      actionLabel: t("home.resumeHostAction"),
      actionAccentClass: "bg-emerald-400 hover:bg-emerald-300 shadow-emerald-950/40",
      onAction: () => {
        options.onResumeHostSession?.();
      },
      dismissId: "btn-dismiss-resume-host",
      dismissAriaLabel: t("home.resumeHostDismissAria"),
      onDismiss: () => {
        transferFocusIfContained(resumeHostBanner, resumeBtn, ...options.getFocusFallbacks());
        resumeHostBanner?.remove();
        resumeHostBanner = null;
        resumeHostBtn = null;
        options.onDismissResumeHostSession?.();
      },
    });
    resumeHostBanner = hostResume.banner;
    resumeHostBtn = hostResume.actionBtn;
  }

  const activeResume =
    !options.deepLinked && options.resumeSession
      ? {
          roomCode: sanitizeRoomCode(options.resumeSession.roomCode),
          nickname: options.resumeSession.nickname.trim(),
        }
      : null;

  if (activeResume?.roomCode && activeResume.nickname) {
    const playerResume = createResumeBanner({
      bannerId: "resume-session-banner",
      heading: t("home.resumePlayerHeading"),
      body: [
        t("home.resumePlayerPrefix"),
        ...renderBannerRoomCode(activeResume.roomCode),
        t("home.resumePlayerMid"),
        el("bdi", { text: activeResume.nickname }),
      ],
      cardAccentClass: "border-amber-400/50 bg-amber-500/10",
      iconBadgeAccentClass: "bg-amber-400/20 border-amber-400/45 text-amber-300",
      headingAccentClass: "text-amber-200",
      iconEl: icon(RotateCcw, "w-4 h-4"),
      actionId: "btn-resume-session",
      actionLabel: t("home.resumePlayerAction"),
      actionAccentClass: "bg-amber-400 hover:bg-amber-300 shadow-amber-950/40",
      onAction: () => {
        if (options.onResumeSession) {
          options.onResumeSession(activeResume.roomCode, activeResume.nickname);
        } else {
          options.onJoinRoom(activeResume.roomCode, activeResume.nickname);
        }
      },
      dismissId: "btn-dismiss-resume",
      dismissAriaLabel: t("home.resumePlayerDismissAria"),
      onDismiss: () => {
        transferFocusIfContained(resumeBanner, resumeHostBtn, ...options.getFocusFallbacks());
        resumeBanner?.remove();
        resumeBanner = null;
        resumeBtn = null;
        options.onDismissResumeSession?.();
      },
    });
    resumeBanner = playerResume.banner;
    resumeBtn = playerResume.actionBtn;
  }

  let importedPresetBanner: HTMLElement | null = null;
  const pendingPreset = !options.deepLinked ? (options.pendingRulePreset ?? null) : null;
  const cachedPresetBannerMod = pendingPreset ? importedPresetBannerLoader.get() : null;
  if (pendingPreset && cachedPresetBannerMod) {
    importedPresetBanner = cachedPresetBannerMod.createImportedPresetBanner({
      preset: pendingPreset,
      alreadySaved: Boolean(options.pendingRulePresetSaved),
      onHost: (preset: RulePresetDeepLink) => {
        options.onHostImportedPreset?.(preset);
      },
      onSaveResult: options.onImportedPresetSaveResult,
      onDismiss: (bannerEl: HTMLElement) => {
        transferFocusIfContained(bannerEl, ...options.getPresetFocusFallbacks());
        options.onDismissImportedPreset?.();
      },
    });
  }

  return {
    importedPresetBanner,
    resumeHostBanner,
    resumeBanner,
    setOnlineState: (isJoining: boolean, isOffline: boolean) => {
      for (const btn of [resumeBtn, resumeHostBtn]) {
        if (!btn) continue;
        setDisabledPreservingFocus(btn, isJoining || isOffline, ...options.getFocusFallbacks());
        if (isOffline) {
          btn.setAttribute("aria-disabled", "true");
        } else {
          btn.removeAttribute("aria-disabled");
        }
      }
    },
    clearResumeSession: () => {
      if (!resumeBanner) return;
      transferFocusIfContained(resumeBanner, resumeHostBtn, ...options.getFocusFallbacks());
      resumeBanner.remove();
      resumeBanner = null;
      resumeBtn = null;
    },
  };
}
