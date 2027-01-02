/**
 * Compact, dismissible inline onboarding rarity strip for first-time visitors on Home.
 *
 * Lazy-loaded only on a visitor's first visit so returning players never download
 * its code or copy, and uses lightweight `countryBootMeta` example descriptors
 * (never pulling heavy country name databases into the Home bundle).
 */

import { Sparkles, X } from "lucide";
import { getCountryRarityExamples } from "@/data/countryRarityExamples";
import { getLocale } from "@/i18n";
import { RARITY_STRIP_COPY } from "@/i18n/rarityStripCopy";
import type { GameCountry } from "@/types";
import { isolateLtrTokens } from "../../bidi";
import { el, formatNumber, icon, transferFocusIfContained } from "../../dom";

interface HomeRarityStripOptions {
  country: GameCountry;
  getFocusFallbacks: () => ReadonlyArray<HTMLElement | null>;
  onDismiss: () => void;
  onOpenHowToPlay: () => void;
}

export interface HomeRarityStripView {
  element: HTMLElement;
  setCountry: (country: GameCountry) => void;
}

interface RarityTierStyle {
  readonly cardClass: string;
  readonly nameClass: string;
  readonly countClass: string;
  readonly badgeClass: string;
}

const RARITY_TIER_STYLES: readonly [RarityTierStyle, RarityTierStyle, RarityTierStyle] = [
  {
    cardClass: "bg-rose-500/10 border-rose-400/25",
    nameClass: "text-rose-200",
    countClass: "text-rose-300/85",
    badgeClass: "text-rose-300 bg-rose-500/15 border-rose-400/25",
  },
  {
    cardClass: "bg-amber-500/10 border-amber-400/25",
    nameClass: "text-amber-200",
    countClass: "text-amber-300/85",
    badgeClass: "text-amber-300 bg-amber-500/15 border-amber-400/25",
  },
  {
    cardClass: "bg-violet-500/10 border-violet-400/25",
    nameClass: "text-violet-200",
    countClass: "text-violet-300/85",
    badgeClass: "text-violet-300 bg-violet-500/15 border-violet-400/25",
  },
];

export function createHomeRarityStrip(options: HomeRarityStripOptions): HomeRarityStripView {
  const locale = getLocale();
  const copy = RARITY_STRIP_COPY[locale];
  const subtitleEl = el("span", {
    id: "home-rarity-strip-subtitle",
    className: "text-xs text-slate-300/90",
  });
  const cardsGrid = el("div", {
    className: "grid grid-cols-1 md:grid-cols-3 gap-2",
  });

  const renderExamples = (country: GameCountry): void => {
    const rarityMeta = getCountryRarityExamples(country);
    const metricUnit = rarityMeta.metricUnit[locale];
    subtitleEl.textContent = copy.subtitle(metricUnit);
    const cards = rarityMeta.rarityExamples.map((example, idx) => {
      const style = RARITY_TIER_STYLES[idx] ?? RARITY_TIER_STYLES[0];
      const badgeText = copy.badges[idx] ?? copy.badges[0];
      return el(
        "div",
        {
          className: `rounded-xl border px-3 py-1.5 flex items-center justify-between gap-2 min-w-0 ${style.cardClass}`,
          dataset: { rarityCard: String(idx) },
        },
        el(
          "div",
          { className: "min-w-0 text-start" },
          el("bdi", {
            className: `inline-block max-w-full text-sm font-bold leading-tight truncate ${style.nameClass}`,
            text: example.name,
            attrs: { dir: rarityMeta.inputDir, lang: rarityMeta.inputLang },
            dataset: { rarityExampleName: "true" },
          }),
          el("div", {
            className: `text-[11px] leading-tight whitespace-nowrap ${style.countClass}`,
            text: copy.formatCount(formatNumber(example.fallbackCount), metricUnit),
            dataset: { rarityExampleCount: "true" },
          }),
        ),
        el(
          "span",
          {
            className: `text-[11px] font-semibold border px-1.5 py-0.5 rounded-md whitespace-nowrap shrink-0 ${style.badgeClass}`,
            dataset: { rarityExampleBadge: "true" },
          },
          ...isolateLtrTokens(badgeText),
        ),
      );
    });
    cardsGrid.replaceChildren(...cards);
  };

  let section!: HTMLElement;

  const fullRulesBtn = el("button", {
    id: "btn-rarity-strip-rules",
    className:
      "min-h-[44px] px-2 rounded-lg text-xs font-semibold text-slate-300 hover:text-amber-300 transition flex items-center whitespace-nowrap",
    text: copy.fullRules,
    attrs: { type: "button" },
    on: {
      click: () => {
        options.onOpenHowToPlay();
      },
    },
  });

  const dismissBtn = el(
    "button",
    {
      id: "btn-rarity-strip-dismiss",
      className:
        "min-w-[44px] min-h-[44px] -me-2 rounded-xl text-slate-300 hover:text-white flex items-center justify-center transition shrink-0",
      attrs: {
        type: "button",
        "aria-label": copy.dismissAria,
      },
      on: {
        click: () => {
          transferFocusIfContained(section, ...options.getFocusFallbacks());
          section.remove();
          options.onDismiss();
        },
      },
    },
    el(
      "span",
      {
        className:
          "w-6 h-6 rounded-full bg-slate-800/90 hover:bg-slate-700 border border-slate-600/60 flex items-center justify-center",
      },
      icon(X, "w-3.5 h-3.5"),
    ),
  );

  section = el(
    "section",
    {
      id: "home-rarity-strip",
      className: "home-rarity-strip w-full rounded-2xl px-4 py-2.5",
      attrs: { "aria-label": copy.title },
      dataset: { country: options.country },
    },
    el(
      "div",
      { className: "flex items-center justify-between gap-2 mb-1.5" },
      el(
        "div",
        { className: "flex items-center gap-1.5 min-w-0 flex-wrap" },
        icon(Sparkles, "w-3.5 h-3.5 text-amber-400 shrink-0"),
        el("span", {
          className: "text-xs font-bold text-amber-400 shrink-0",
          text: copy.title,
        }),
        subtitleEl,
      ),
      el("div", { className: "flex items-center gap-1 shrink-0" }, fullRulesBtn, dismissBtn),
    ),
    cardsGrid,
  );

  renderExamples(options.country);

  return {
    element: section,
    setCountry: (country: GameCountry): void => {
      section.dataset.country = country;
      renderExamples(country);
    },
  };
}
