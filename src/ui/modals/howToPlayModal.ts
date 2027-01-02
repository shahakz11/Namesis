/**
 * "איך משחקים ב-Namesis?" (How to Play) rules modal.
 */

import { CircleHelp, Sparkles } from "lucide";
import { getCountryMeta } from "@/data/countryMeta";
import { getLoadedNameCount } from "@/data/namesMeta";
import { type CountryCalibrationInput, getCountryCalibration } from "@/engine/calibration";
import { t } from "@/i18n";
import { isolateLtrTokens } from "../bidi";
import { decorativeIcon, el, formatNumber, icon } from "../dom";
import type { ModalHandle } from "../exitConfirmDialog";
import { createAccessibleDialog, createFooterWithPrivacyButton } from "./dialog";
import { createModalRoundTimerSubbar, type ModalRoundTimerSource } from "./roundTimerSubbar";

interface HowToPlayModalOptions {
  roundTimer?: ModalRoundTimerSource;
  onOpenPrivacyNotice?: () => void;
}

/**
 * Opens the "איך משחקים ב-Namesis?" rules modal per docs/GAME_SPEC.md §7.2.
 */
export function openHowToPlayModal(
  container: HTMLElement,
  onClose?: () => void,
  calibration?: CountryCalibrationInput,
  options?: HowToPlayModalOptions,
): ModalHandle {
  const cal = getCountryCalibration(calibration);
  const countryMeta = getCountryMeta(cal.country);
  const steps: ReadonlyArray<{ num: string; title: string; titleGlyph?: string; desc: string }> = [
    {
      num: "1",
      title: t("modals.htp.step1Title"),
      desc: t("modals.htp.step1Desc"),
    },
    {
      num: "2",
      title: t("modals.htp.step2Title"),
      desc: countryMeta.howToPlay.step2Desc,
    },
    {
      num: "3",
      title: t("modals.htp.step3Title"),
      titleGlyph: "💥",
      desc: t("modals.htp.step3Desc"),
    },
    {
      num: "4",
      title: t("modals.htp.step4Title"),
      titleGlyph: "💎",
      desc: t("modals.htp.step4Desc", {
        threshold: cal.ultraRareThreshold,
        inCountryPhrase: countryMeta.inCountryPhrase,
        bonusPoints: cal.ultraRareBonusPoints,
      }),
    },
  ];

  const stepsList = el(
    "ol",
    { className: "space-y-2" },
    ...steps.map((step) =>
      el(
        "li",
        {
          className:
            "flex items-start gap-3 rounded-2xl bg-slate-900/60 border border-slate-700/50 px-3 py-2.5",
        },
        el("span", {
          className:
            "shrink-0 w-7 h-7 rounded-full bg-amber-400/20 border border-amber-400/40 text-amber-300 font-black text-sm flex items-center justify-center mt-0.5",
          text: step.num,
        }),
        el(
          "div",
          { className: "space-y-0.5 min-w-0" },
          el(
            "div",
            { className: "font-bold text-white text-base" },
            step.title,
            ...(step.titleGlyph ? [" ", decorativeIcon(step.titleGlyph)] : []),
          ),
          el(
            "p",
            { className: "text-sm text-slate-300 leading-snug" },
            ...isolateLtrTokens(step.desc),
          ),
        ),
      ),
    ),
  );

  const examples = countryMeta.howToPlay.examples.map((ex) => ({
    name: ex.name,
    detail: t("modals.htp.examplePeople", {
      count: formatNumber(getLoadedNameCount(countryMeta.code, ex.name) ?? ex.fallbackCount),
    }),
    badge: ex.badge,
    badgeGlyph: ex.badgeGlyph,
    tone: ex.tone,
    dir: ex.dir,
  }));

  const exampleStrip = el(
    "div",
    { className: "mt-2.5 rounded-2xl bg-slate-950/60 border border-slate-700/60 p-3 space-y-2" },
    el(
      "div",
      { className: "flex items-center gap-1.5 text-xs font-bold text-amber-300" },
      icon(Sparkles, "w-4 h-4"),
      el("span", { text: countryMeta.howToPlay.exampleHeading }),
    ),
    el(
      "div",
      { className: "grid grid-cols-1 sm:grid-cols-3 gap-2" },
      ...examples.map((ex) =>
        el(
          "div",
          { className: `rounded-xl border p-2 text-center space-y-0.5 ${ex.tone}` },
          el("div", {
            className: "font-black text-base text-white",
            text: ex.name,
            attrs: { dir: ex.dir, lang: countryMeta.inputLang },
          }),
          el("div", { className: "text-xs opacity-90", text: ex.detail }),
          el(
            "div",
            { className: "text-xs font-bold" },
            ...isolateLtrTokens(ex.badge),
            " ",
            decorativeIcon(ex.badgeGlyph),
          ),
        ),
      ),
    ),
  );

  const body = el("div", {}, stepsList, exampleStrip);

  let handle!: ModalHandle;
  const okBtn = el("button", {
    className:
      "w-full min-h-[48px] rounded-2xl btn-primary-glow text-white font-bold text-base px-5",
    text: t("modals.htp.cta"),
    attrs: { type: "button" },
    on: { click: () => handle.close() },
  });

  const footer = createFooterWithPrivacyButton(
    okBtn,
    "btn-htp-privacy",
    options?.onOpenPrivacyNotice,
  );

  const timerSubbar = createModalRoundTimerSubbar(options?.roundTimer);

  handle = createAccessibleDialog(container, {
    id: "modal-how-to-play",
    titleId: "modal-how-to-play-title",
    titleContent: [
      t("modals.htp.titlePrefix"),
      el("bdi", { attrs: { dir: "ltr" }, text: "Namesis" }),
      "?",
    ],
    titleIcon: el(
      "span",
      {
        className:
          "w-9 h-9 rounded-xl bg-amber-400/20 text-amber-300 flex items-center justify-center shrink-0",
      },
      icon(CircleHelp, "w-5 h-5"),
    ),
    headerSubbar: timerSubbar?.element,
    body,
    footer,
    closeLabel: t("modals.htp.closeAria"),
    maxWidthClass: "max-w-xl",
    onClose: () => {
      timerSubbar?.dispose();
      onClose?.();
    },
  });

  timerSubbar?.announceAutoPauseIfNeeded();

  return handle;
}
