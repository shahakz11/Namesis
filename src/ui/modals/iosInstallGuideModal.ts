/**
 * iOS / iPadOS Add-to-Home-Screen install guide modal.
 */

import { Check, Share, Smartphone, SquarePlus } from "lucide";
import { type TranslationKey, t } from "@/i18n";
import { type DomChild, el, icon } from "../dom";
import type { ModalHandle } from "../exitConfirmDialog";
import type { IosInstallBrowser } from "../pwaInstall";
import { createAccessibleDialog } from "./dialog";

const IOS_INSTALL_BROWSER_NAMES: Readonly<Record<IosInstallBrowser, string>> = {
  safari: "Safari",
  chrome: "Chrome",
  edge: "Edge",
  firefox: "Firefox",
};

/**
 * Opens an accessible native `<dialog>` guide explaining how to add Namesis
 * to the Home Screen from iOS / iPadOS Safari or supported third-party iOS browsers.
 */
export function openIosInstallGuideModal(
  container: HTMLElement,
  onClose?: () => void,
  browser: IosInstallBrowser = "safari",
): ModalHandle {
  let dialogHandle: ModalHandle | null = null;
  const browserName = IOS_INSTALL_BROWSER_NAMES[browser];

  const desc = el(
    "p",
    {
      id: "ios-install-guide-desc",
      className: "text-sm text-slate-300 leading-relaxed mb-3",
    },
    t("pwa.iosModalDescPrefix"),
    el("bdi", {
      className: "font-bold text-white",
      attrs: { dir: "ltr", lang: "en" },
      text: browserName,
    }),
    t("pwa.iosModalDescSuffix"),
  );

  const iosStep1DescPrefixKey: TranslationKey =
    browser === "safari"
      ? "pwa.iosStep1DescPrefix"
      : browser === "chrome"
        ? "pwa.iosStep1ChromeDescPrefix"
        : "pwa.iosStep1BrowserDescPrefix";
  const iosStep1DescSuffixKey: TranslationKey =
    browser === "safari"
      ? "pwa.iosStep1DescSuffix"
      : browser === "chrome"
        ? "pwa.iosStep1ChromeDescSuffix"
        : "pwa.iosStep1BrowserDescSuffix";

  const iosStep2Label = t("pwa.iosStep2Label");
  const englishIosStep2Hint = "Add to Home Screen";
  const showEnglishIosStep2Hint =
    iosStep2Label.trim().toLowerCase() !== englishIosStep2Hint.toLowerCase();

  const steps: ReadonlyArray<{
    num: string;
    iconNode: HTMLElement;
    title: string;
    descNodes: readonly DomChild[];
  }> = [
    {
      num: "1",
      iconNode: el(
        "span",
        {
          className:
            "shrink-0 w-9 h-9 rounded-xl bg-sky-500/15 border border-sky-400/35 text-sky-300 flex items-center justify-center",
          attrs: { "aria-hidden": "true" },
        },
        icon(Share, "w-4 h-4"),
      ),
      title: t("pwa.iosStep1Title"),
      descNodes: [
        t(iosStep1DescPrefixKey),
        el("bdi", {
          className: "font-semibold text-slate-100",
          attrs: { dir: "ltr", lang: "en" },
          text: browserName,
        }),
        t(iosStep1DescSuffixKey),
      ],
    },
    {
      num: "2",
      iconNode: el(
        "span",
        {
          className:
            "shrink-0 w-9 h-9 rounded-xl bg-indigo-500/15 border border-indigo-400/35 text-indigo-300 flex items-center justify-center",
          attrs: { "aria-hidden": "true" },
        },
        icon(SquarePlus, "w-4 h-4"),
      ),
      title: t("pwa.iosStep2Title"),
      descNodes: [
        t("pwa.iosStep2DescPrefix"),
        el("span", {
          className: "font-semibold text-slate-100",
          text: iosStep2Label,
        }),
        ...(showEnglishIosStep2Hint
          ? [
              " (",
              el("bdi", {
                className: "font-semibold text-slate-200",
                attrs: { dir: "ltr", lang: "en" },
                text: englishIosStep2Hint,
              }),
              ")",
            ]
          : []),
        t("pwa.iosStep2DescSuffix"),
      ],
    },
    {
      num: "3",
      iconNode: el(
        "span",
        {
          className:
            "shrink-0 w-9 h-9 rounded-xl bg-emerald-500/15 border border-emerald-400/35 text-emerald-300 flex items-center justify-center",
          attrs: { "aria-hidden": "true" },
        },
        icon(Check, "w-4 h-4"),
      ),
      title: t("pwa.iosStep3Title"),
      descNodes: [
        t("pwa.iosStep3DescPrefix"),
        el("bdi", {
          className: "font-bold text-white",
          attrs: { dir: "ltr", lang: "en" },
          text: "Namesis",
        }),
        t("pwa.iosStep3DescSuffix"),
      ],
    },
  ];

  const stepsList = el(
    "ol",
    { className: "space-y-2.5" },
    ...steps.map((step) =>
      el(
        "li",
        {
          className:
            "flex items-start gap-3 rounded-2xl bg-slate-900/60 border border-slate-700/50 px-3 py-3",
        },
        el("span", {
          className:
            "shrink-0 w-6 h-6 rounded-full bg-amber-400/20 border border-amber-400/40 text-amber-300 font-black text-xs flex items-center justify-center mt-1.5",
          text: step.num,
        }),
        step.iconNode,
        el(
          "div",
          { className: "space-y-0.5 min-w-0 flex-1" },
          el("div", { className: "font-bold text-white text-sm sm:text-base", text: step.title }),
          el(
            "p",
            { className: "text-xs sm:text-sm text-slate-300 leading-snug" },
            ...step.descNodes,
          ),
        ),
      ),
    ),
  );

  const body = el("div", { className: "space-y-1" }, desc, stepsList);

  const doneBtn = el("button", {
    id: "btn-ios-install-guide-done",
    className:
      "w-full min-h-[44px] rounded-2xl btn-primary-glow text-white font-black text-sm sm:text-base px-5 inline-flex items-center justify-center gap-2 transition",
    attrs: { type: "button" },
    text: t("pwa.iosModalDone"),
    on: {
      click: () => {
        dialogHandle?.close();
      },
    },
  });

  dialogHandle = createAccessibleDialog(container, {
    id: "ios-install-guide-dialog",
    titleId: "ios-install-guide-title",
    titleContent: [
      t("pwa.iosModalTitlePrefix"),
      el("bdi", { attrs: { dir: "ltr", lang: "en" }, text: "Namesis" }),
      t("pwa.iosModalTitleSuffix"),
    ],
    titleIcon: el(
      "span",
      {
        className:
          "w-10 h-10 rounded-xl bg-indigo-500/15 border border-indigo-400/35 text-indigo-300 flex items-center justify-center shrink-0",
      },
      icon(Smartphone, "w-5 h-5"),
    ),
    descriptionId: "ios-install-guide-desc",
    body,
    footer: doneBtn,
    closeLabel: t("pwa.iosModalCloseAria"),
    maxWidthClass: "max-w-md",
    initialFocus: doneBtn,
    onClose,
  });

  return dialogHandle;
}
