/**
 * Input screen compact mobile/landscape viewport controller:
 * - Detects compact viewport / virtual keyboard state
 * - Swaps between static rule description and expandable compact toggle button
 *   while preserving focus
 * - Synchronizes `--namesis-sticky-header-offset` via the shared
 *   `createStickyOffsetObserver`
 */

import { ChevronDown } from "lucide";
import type { UiLocale } from "@/types";
import { applyUiLocaleAttributes } from "../../bidi";
import { el, icon, transferFocusIfContained } from "../../dom";
import { createStickyOffsetObserver } from "../../stickyOffsetObserver";

const COMPACT_MOBILE_MAX_WIDTH = 960;
const COMPACT_MOBILE_MAX_HEIGHT = 520;
const COMPACT_MOBILE_KEYBOARD_DELTA = 150;
const SCROLL_PADDING_TOP_VAR = "--namesis-sticky-header-offset";
const SCROLL_PADDING_TOP_BUFFER_PX = 16;
const SCROLL_PADDING_TOP_FALLBACK = "calc(6.5rem + env(safe-area-inset-top, 0px))";

function computeCompactMobile(): boolean {
  if (typeof window === "undefined") return false;
  const vv = window.visualViewport;
  const viewportWidth = vv ? vv.width : window.innerWidth;
  if (viewportWidth > COMPACT_MOBILE_MAX_WIDTH) return false;
  const viewportHeight = vv ? vv.height : window.innerHeight;
  const shrunkByKeyboard = vv
    ? window.innerHeight - vv.height > COMPACT_MOBILE_KEYBOARD_DELTA
    : false;
  return viewportHeight <= COMPACT_MOBILE_MAX_HEIGHT || shrunkByKeyboard;
}

interface CompactViewportOptions {
  ruleDescriptionText: string;
  uiLocale?: UiLocale;
  getFocusFallbacks: () => ReadonlyArray<HTMLElement | null | undefined>;
}

interface CompactViewportController {
  initialRuleDescriptionEl: HTMLElement;
  mount: (main: HTMLElement, stickyHeader: HTMLElement) => void;
  dispose: () => void;
}

export function createCompactViewportController(
  options: CompactViewportOptions,
): CompactViewportController {
  const { ruleDescriptionText, uiLocale, getFocusFallbacks } = options;

  let disposed = false;
  let mainEl: HTMLElement | null = null;
  let stickyHeaderObserver: ReturnType<typeof createStickyOffsetObserver> | null = null;

  const staticRuleDescriptionEl = applyUiLocaleAttributes(
    el(
      "p",
      {
        className: "input-rule-desc text-sm text-slate-200",
      },
      el("span", {
        className: "input-rule-desc-text",
        text: ruleDescriptionText,
      }),
    ),
    uiLocale,
  );

  const compactRuleDescriptionBtn = applyUiLocaleAttributes(
    el(
      "button",
      {
        className: "input-rule-desc text-sm text-slate-200",
        attrs: {
          type: "button",
          "aria-expanded": "false",
        },
        dataset: { ruleExpanded: "false" },
        on: {
          click: () => {
            const nextExpanded = compactRuleDescriptionBtn.dataset.ruleExpanded !== "true";
            compactRuleDescriptionBtn.dataset.ruleExpanded = nextExpanded ? "true" : "false";
            compactRuleDescriptionBtn.setAttribute(
              "aria-expanded",
              nextExpanded ? "true" : "false",
            );
            stickyHeaderObserver?.sync();
            stickyHeaderObserver?.scheduleSync();
          },
        },
      },
      el("span", {
        className: "input-rule-desc-text",
        text: ruleDescriptionText,
      }),
      icon(ChevronDown, "input-rule-desc-chevron"),
    ),
    uiLocale,
  );

  let activeRuleDescriptionEl: HTMLElement = staticRuleDescriptionEl;

  const syncCompactMobileState = (): void => {
    if (disposed || !mainEl || !stickyHeaderObserver) return;
    const compact = computeCompactMobile();
    mainEl.dataset.compactMobile = compact ? "true" : "false";
    if (!compact) {
      if (activeRuleDescriptionEl !== staticRuleDescriptionEl) {
        transferFocusIfContained(compactRuleDescriptionBtn, ...getFocusFallbacks());
        activeRuleDescriptionEl.replaceWith(staticRuleDescriptionEl);
        activeRuleDescriptionEl = staticRuleDescriptionEl;
      }
      compactRuleDescriptionBtn.dataset.ruleExpanded = "false";
      compactRuleDescriptionBtn.setAttribute("aria-expanded", "false");
      stickyHeaderObserver.detach();
      return;
    }
    if (activeRuleDescriptionEl !== compactRuleDescriptionBtn) {
      activeRuleDescriptionEl.replaceWith(compactRuleDescriptionBtn);
      activeRuleDescriptionEl = compactRuleDescriptionBtn;
    }
    stickyHeaderObserver.attach();
  };

  const visualViewport = typeof window !== "undefined" ? window.visualViewport : null;
  const handleViewportResize = (): void => {
    syncCompactMobileState();
  };

  return {
    initialRuleDescriptionEl: activeRuleDescriptionEl,
    mount: (main: HTMLElement, stickyHeader: HTMLElement) => {
      mainEl = main;
      stickyHeaderObserver = createStickyOffsetObserver({
        target: stickyHeader,
        cssVar: SCROLL_PADDING_TOP_VAR,
        bufferPx: SCROLL_PADDING_TOP_BUFFER_PX,
        fallbackValue: SCROLL_PADDING_TOP_FALLBACK,
        isActive: () => mainEl?.dataset.compactMobile === "true",
      });
      syncCompactMobileState();
      visualViewport?.addEventListener("resize", handleViewportResize);
      if (typeof window !== "undefined") {
        window.addEventListener("resize", handleViewportResize);
      }
    },
    dispose: () => {
      disposed = true;
      stickyHeaderObserver?.dispose();
      stickyHeaderObserver = null;
      visualViewport?.removeEventListener("resize", handleViewportResize);
      if (typeof window !== "undefined") {
        window.removeEventListener("resize", handleViewportResize);
      }
    },
  };
}
