/**
 * Shared accessible Daily Challenge rarity grid component.
 *
 * Exposes `role="img"`, `dir="ltr"`, and a plain-text emoji-free localized `aria-label`
 * while keeping the visual colored-square emoji strip inside `<span aria-hidden="true">`
 * so `element.textContent` and `select-all` copy behavior remain unchanged.
 */

import {
  type DailyRoundOutcome,
  formatDailyRarityGrid,
  formatDailyRarityGridLabel,
} from "@/engine/dailyRarity";
import { getLocale } from "@/i18n";
import type { UiLocale } from "@/types";
import { el } from "../dom";

export type DailyRarityGridTag = "span" | "div";

export interface DailyRarityGridOptions {
  rounds: readonly DailyRoundOutcome[];
  tag?: DailyRarityGridTag;
  id?: string;
  className?: string;
  labelPrefix?: string;
  locale?: UiLocale;
}

export function createDailyRarityGrid(options: DailyRarityGridOptions): HTMLElement {
  const tag: DailyRarityGridTag = options.tag ?? "div";
  const gridText = formatDailyRarityGrid(options.rounds);
  const ariaLabel = formatDailyRarityGridLabel(options.rounds, {
    ...(options.labelPrefix !== undefined ? { prefix: options.labelPrefix } : {}),
    locale: options.locale ?? getLocale(),
  });

  return el(
    tag,
    {
      ...(options.id ? { id: options.id } : {}),
      ...(options.className ? { className: options.className } : {}),
      attrs: {
        role: "img",
        dir: "ltr",
        "aria-label": ariaLabel,
      },
    },
    el("span", {
      attrs: { "aria-hidden": "true" },
      text: gridText,
    }),
  );
}
