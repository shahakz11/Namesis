/**
 * Header mute button and audio volume popover (music & SFX sliders, mute-all
 * toggle, outside-pointerdown dismissal, and focus restoration).
 */

import { Music, Volume2, VolumeX, X } from "lucide";
import type { SoundController } from "@/audio";
import { t } from "@/i18n";
import { el, icon, shortcutKeycap, syncActionButton, syncToggleButton } from "../dom";
import { trapFocusOnTab } from "../focusTrap";

interface AudioPopoverDeps {
  sound: SoundController;
  showToast: (message: string) => void;
  isDisposed: () => boolean;
}

interface AudioPopoverController {
  element: HTMLDivElement;
  sync: () => void;
  isOpen: () => boolean;
  close: (opts?: { restoreFocus?: boolean }) => void;
  toggleMuted: () => void;
  dispose: () => void;
}

const DEFAULT_SFX_VOLUME = 0.8;
const DEFAULT_MUSIC_VOLUME = 0.35;

function prefersReducedMotion(): boolean {
  try {
    return (
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      Boolean(window.matchMedia("(prefers-reduced-motion: reduce)").matches)
    );
  } catch {
    // benign-catch: matchMedia may be unavailable in restricted environments
    return false;
  }
}

export function createAudioPopover(deps: AudioPopoverDeps): AudioPopoverController {
  const { sound, showToast, isDisposed } = deps;
  let localDisposed = false;
  let audioPopoverOpen = false;
  let lastNonZeroMusic: number | null = null;
  let lastNonZeroSfx: number | null = null;

  const isClosedOut = (): boolean => localDisposed || isDisposed();

  const muteBtn = el("button", {
    id: "btn-mute",
    className:
      "min-h-[44px] min-w-[44px] rounded-xl glass-pill hover:bg-slate-800/90 text-slate-100 inline-flex items-center justify-center shrink-0 transition",
    attrs: {
      type: "button",
      "aria-expanded": "false",
      "aria-controls": "audio-popover",
      "aria-haspopup": "dialog",
      "aria-keyshortcuts": "Alt+M",
    },
  });

  const audioPopoverTitle = el("p", {
    id: "audio-popover-title",
    className: "text-sm font-black text-white tracking-tight",
  });

  const audioPopoverCloseBtn = el(
    "button",
    {
      id: "btn-audio-popover-close",
      className:
        "min-h-[44px] min-w-[44px] -my-2 -me-2 rounded-xl hover:bg-slate-800/90 text-slate-300 hover:text-white inline-flex items-center justify-center transition",
      attrs: { type: "button" },
    },
    icon(X, "w-4 h-4"),
  );

  const audioMuteAllBtn = el("button", {
    id: "btn-audio-mute-all",
    className:
      "min-h-[44px] w-full rounded-xl px-3.5 py-2 flex items-center justify-between gap-2 text-sm font-bold border transition",
    attrs: { type: "button", "aria-keyshortcuts": "Alt+M" },
  });

  const audioMusicLabel = el("label", {
    className: "text-xs font-bold text-slate-100 flex items-center gap-1.5",
    attrs: { for: "slider-audio-music" },
  });
  const audioMusicPct = el("span", {
    id: "audio-music-pct",
    className: "tabular-nums text-xs font-black text-amber-300",
    attrs: { dir: "ltr" },
  });
  const audioMusicHint = el("p", {
    id: "audio-music-hint",
    className: "text-[11px] text-slate-400 leading-snug",
  });
  const audioMusicSlider = el("input", {
    id: "slider-audio-music",
    className: "namesis-audio-slider",
    attrs: {
      type: "range",
      min: 0,
      max: 100,
      step: 1,
      "aria-describedby": "audio-music-hint",
    },
  });

  const audioSfxLabel = el("label", {
    className: "text-xs font-bold text-slate-100 flex items-center gap-1.5",
    attrs: { for: "slider-audio-sfx" },
  });
  const audioSfxPct = el("span", {
    id: "audio-sfx-pct",
    className: "tabular-nums text-xs font-black text-emerald-300",
    attrs: { dir: "ltr" },
  });
  const audioSfxSlider = el("input", {
    id: "slider-audio-sfx",
    className: "namesis-audio-slider",
    attrs: {
      type: "range",
      min: 0,
      max: 100,
      step: 1,
    },
  });

  const audioMusicRow = el(
    "div",
    { className: "space-y-0.5 pt-0.5 transition-opacity" },
    el(
      "div",
      { className: "flex items-center justify-between gap-2" },
      audioMusicLabel,
      audioMusicPct,
    ),
    audioMusicHint,
    audioMusicSlider,
  );

  const audioSfxRow = el(
    "div",
    { className: "space-y-0.5 transition-opacity" },
    el("div", { className: "flex items-center justify-between gap-2" }, audioSfxLabel, audioSfxPct),
    audioSfxSlider,
  );

  const audioPopover = el(
    "div",
    {
      id: "audio-popover",
      className: "namesis-audio-popover rounded-2xl p-4 text-start space-y-3",
      attrs: {
        role: "dialog",
        "aria-labelledby": "audio-popover-title",
        hidden: true,
      },
    },
    el(
      "div",
      { className: "flex items-center justify-between gap-2 pb-1 border-b border-slate-700/60" },
      audioPopoverTitle,
      audioPopoverCloseBtn,
    ),
    audioMuteAllBtn,
    audioMusicRow,
    audioSfxRow,
  );

  const audioAnchor = el("div", { className: "relative shrink-0" }, muteBtn, audioPopover);

  const sync = (): void => {
    const muted = sound.isMuted();
    const musicVol = sound.getMusicVolume();
    const sfxVol = sound.getSfxVolume();
    const musicPct = Math.round(musicVol * 100);
    const sfxPct = Math.round(sfxVol * 100);
    if (musicPct > 0) {
      lastNonZeroMusic = musicVol;
    }
    if (sfxPct > 0) {
      lastNonZeroSfx = sfxVol;
    }
    const effectivelySilent = muted || (musicPct === 0 && sfxPct === 0);

    muteBtn.dataset.muted = String(effectivelySilent);
    muteBtn.setAttribute("aria-expanded", String(audioPopoverOpen));
    syncActionButton(muteBtn, {
      ariaLabel: t("nav.audioControls"),
      title: t("nav.audioControlsTitle"),
    });
    muteBtn.replaceChildren(
      icon(
        effectivelySilent ? VolumeX : Volume2,
        effectivelySilent ? "w-5 h-5 text-rose-300" : "w-5 h-5 text-emerald-300",
      ),
    );

    audioPopover.dataset.muted = String(effectivelySilent);
    audioPopoverTitle.textContent = t("nav.audioPopoverTitle");
    audioPopoverCloseBtn.setAttribute("aria-label", t("nav.audioCloseAria"));

    const muteAllLabel = t("nav.audioMuteAll");
    syncToggleButton(audioMuteAllBtn, {
      pressed: effectivelySilent,
      ariaLabel: muteAllLabel,
      title: effectivelySilent ? t("nav.unmuteTitle") : t("nav.muteTitle"),
    });
    audioMuteAllBtn.className = effectivelySilent
      ? "min-h-[44px] w-full rounded-xl px-3.5 py-2 flex items-center justify-between gap-2 text-sm font-bold border bg-rose-500/20 border-rose-400/50 text-rose-100 hover:bg-rose-500/30 transition"
      : "min-h-[44px] w-full rounded-xl px-3.5 py-2 flex items-center justify-between gap-2 text-sm font-bold border bg-slate-800/80 border-slate-600/60 text-slate-100 hover:bg-slate-700/80 transition";
    audioMuteAllBtn.replaceChildren(
      el(
        "span",
        { className: "inline-flex items-center gap-2" },
        icon(
          effectivelySilent ? VolumeX : Volume2,
          effectivelySilent ? "w-4 h-4 text-rose-300" : "w-4 h-4 text-emerald-300",
        ),
        el("span", { text: muteAllLabel }),
      ),
      shortcutKeycap("Alt+M", "subtle", { singleKey: false }),
    );

    audioMusicRow.className = effectivelySilent
      ? "space-y-0.5 pt-0.5 opacity-75 transition-opacity"
      : "space-y-0.5 pt-0.5 transition-opacity";
    audioMusicLabel.className = effectivelySilent
      ? "text-xs font-bold text-slate-400 flex items-center gap-1.5"
      : "text-xs font-bold text-slate-100 flex items-center gap-1.5";
    audioMusicLabel.replaceChildren(
      icon(
        Music,
        effectivelySilent ? "w-4 h-4 text-slate-400 shrink-0" : "w-4 h-4 text-amber-300 shrink-0",
      ),
      el("span", { text: t("nav.audioMusicLabel") }),
    );
    audioMusicHint.textContent = t("nav.audioMusicHint");
    audioMusicPct.className = effectivelySilent
      ? "tabular-nums text-xs font-black text-slate-400"
      : "tabular-nums text-xs font-black text-amber-300";
    audioMusicPct.textContent = `${musicPct}%`;
    audioMusicSlider.value = String(musicPct);
    audioMusicSlider.setAttribute("aria-valuetext", `${musicPct}%`);

    audioSfxRow.className = effectivelySilent
      ? "space-y-0.5 opacity-75 transition-opacity"
      : "space-y-0.5 transition-opacity";
    audioSfxLabel.className = effectivelySilent
      ? "text-xs font-bold text-slate-400 flex items-center gap-1.5"
      : "text-xs font-bold text-slate-100 flex items-center gap-1.5";
    audioSfxLabel.replaceChildren(
      icon(
        Volume2,
        effectivelySilent ? "w-4 h-4 text-slate-400 shrink-0" : "w-4 h-4 text-emerald-300 shrink-0",
      ),
      el("span", { text: t("nav.audioSfxLabel") }),
    );
    audioSfxPct.className = effectivelySilent
      ? "tabular-nums text-xs font-black text-slate-400"
      : "tabular-nums text-xs font-black text-emerald-300";
    audioSfxPct.textContent = `${sfxPct}%`;
    audioSfxSlider.value = String(sfxPct);
    audioSfxSlider.setAttribute("aria-valuetext", `${sfxPct}%`);
  };

  const syncPopoverPosition = (): void => {
    const rect = muteBtn.getBoundingClientRect();
    if (rect.height > 0) {
      const topPx = Math.max(12, Math.round(rect.bottom + 8));
      audioPopover.style.setProperty("--audio-popover-top", `${topPx}px`);
    }
  };

  const close = (opts: { restoreFocus?: boolean } = {}): void => {
    if (!audioPopoverOpen) return;
    audioPopoverOpen = false;
    audioPopover.hidden = true;
    muteBtn.setAttribute("aria-expanded", "false");
    if (opts.restoreFocus && !isClosedOut()) {
      muteBtn.focus({ preventScroll: true });
    }
  };

  const open = (): void => {
    if (isClosedOut()) return;
    audioPopoverOpen = true;
    sync();
    syncPopoverPosition();
    audioPopover.hidden = false;
    muteBtn.setAttribute("aria-expanded", "true");
    audioMuteAllBtn.focus({ preventScroll: true });
  };

  const toggleMuted = (): void => {
    const musicPct = Math.round(sound.getMusicVolume() * 100);
    const sfxPct = Math.round(sound.getSfxVolume() * 100);
    const effectivelySilent = sound.isMuted() || (musicPct === 0 && sfxPct === 0);

    if (effectivelySilent) {
      sound.setMuted(false);
      if (musicPct === 0 && sfxPct === 0) {
        const hasLastNonZero = lastNonZeroMusic !== null || lastNonZeroSfx !== null;
        if (hasLastNonZero) {
          if (lastNonZeroMusic !== null) {
            sound.setMusicVolume(lastNonZeroMusic);
          }
          if (lastNonZeroSfx !== null) {
            sound.setSfxVolume(lastNonZeroSfx);
          }
        } else {
          sound.setSfxVolume(DEFAULT_SFX_VOLUME);
          if (!prefersReducedMotion()) {
            sound.setMusicVolume(DEFAULT_MUSIC_VOLUME);
          }
        }
      }
      sync();
      showToast(t("nav.unmutedToast"));
      return;
    }

    sound.setMuted(true);
    sync();
    showToast(t("nav.mutedToast"));
  };

  muteBtn.addEventListener("click", () => {
    sound.unlock();
    if (audioPopoverOpen) {
      close({ restoreFocus: true });
    } else {
      open();
    }
  });

  audioPopoverCloseBtn.addEventListener("click", () => {
    close({ restoreFocus: true });
  });

  audioMuteAllBtn.addEventListener("click", () => {
    sound.unlock();
    toggleMuted();
  });

  audioMusicSlider.addEventListener("input", () => {
    sound.unlock();
    const nextPct = Number(audioMusicSlider.value);
    sound.setMusicVolume(nextPct / 100);
    if (nextPct > 0 && sound.isMuted()) {
      sound.setMuted(false);
    }
    sync();
  });

  audioSfxSlider.addEventListener("input", () => {
    sound.unlock();
    const nextPct = Number(audioSfxSlider.value);
    sound.setSfxVolume(nextPct / 100);
    if (nextPct > 0 && sound.isMuted()) {
      sound.setMuted(false);
    }
    sync();
  });

  const onAudioPopoverOutsidePointerDown = (ev: Event): void => {
    if (!audioPopoverOpen || isClosedOut()) return;
    const target = ev.target;
    if (target instanceof Node && audioAnchor.contains(target)) {
      return;
    }
    close();
  };

  const onDocumentKeyDown = (ev: KeyboardEvent): void => {
    if (!audioPopoverOpen || isClosedOut() || ev.defaultPrevented) return;
    if (ev.key !== "Tab") return;
    if (document.querySelector("dialog[open]")) return;
    trapFocusOnTab(ev, audioPopover);
  };

  const onAnchorFocusOut = (ev: FocusEvent): void => {
    if (!audioPopoverOpen || isClosedOut()) return;
    const nextTarget = ev.relatedTarget;
    if (nextTarget instanceof Node && !audioAnchor.contains(nextTarget)) {
      close();
    }
  };

  const onWindowResize = (): void => {
    if (!audioPopoverOpen || isClosedOut()) return;
    syncPopoverPosition();
  };

  document.addEventListener("pointerdown", onAudioPopoverOutsidePointerDown);
  document.addEventListener("keydown", onDocumentKeyDown);
  audioAnchor.addEventListener("focusout", onAnchorFocusOut);
  window.addEventListener("resize", onWindowResize);

  sync();

  const dispose = (): void => {
    if (localDisposed) return;
    localDisposed = true;
    close();
    document.removeEventListener("pointerdown", onAudioPopoverOutsidePointerDown);
    document.removeEventListener("keydown", onDocumentKeyDown);
    audioAnchor.removeEventListener("focusout", onAnchorFocusOut);
    window.removeEventListener("resize", onWindowResize);
  };

  return {
    element: audioAnchor,
    sync,
    isOpen: () => audioPopoverOpen,
    close,
    toggleMuted,
    dispose,
  };
}
