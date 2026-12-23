/**
 * UI & Presentation module boundary (Wave 2 implementation target).
 *
 * Planned responsibilities:
 * - XSS-safe DOM rendering (textContent / safe element builders, zero untrusted innerHTML)
 * - Screens: Home, Lobby (QR + settings + roster), Countdown, Input, Reveal, Results, Podium
 * - Modals: How to Play ("איך משחקים?"), Exit Confirmation, Toast notifications
 * - Accessibility: RTL layout, keyboard navigation, >=44px touch targets, ARIA live regions
 */

import { NAMES_DB_COUNT } from "@/data/namesDb";

export const UI_MODULE_READY = true;

/**
 * Minimal scaffold mount so the Vite bundle boots cleanly before Wave 2 UI lands.
 */
export function mountScaffoldApp(root: HTMLElement): void {
  root.replaceChildren();

  const main = document.createElement("main");
  main.className = "flex-1 flex items-center justify-center px-4 py-12";

  const card = document.createElement("section");
  card.className =
    "w-full max-w-lg rounded-3xl bg-slate-900/80 border border-slate-700/70 p-8 text-center shadow-2xl space-y-4";

  const title = document.createElement("h1");
  title.dir = "ltr";
  title.className =
    "text-5xl font-black tracking-tight bg-gradient-to-l from-amber-300 via-pink-400 to-violet-400 bg-clip-text text-transparent";
  title.textContent = "Namesis";

  const subtitle = document.createElement("p");
  subtitle.className = "text-slate-300 text-base";
  subtitle.textContent = "משחק מסיבות בזמן אמת • מאגר השמות של ישראל";

  const badge = document.createElement("div");
  badge.className =
    "inline-flex items-center gap-2 px-4 py-1.5 rounded-full bg-amber-400/15 border border-amber-400/30 text-amber-300 text-sm font-medium";
  badge.textContent = `נטענו ${NAMES_DB_COUNT.toLocaleString("he-IL")} שמות ישראליים`;

  card.append(title, subtitle, badge);
  main.append(card);
  root.append(main);
}
