/**
 * UI & Presentation module contract (Wave 2 `ui` implementation target).
 *
 * Planned responsibilities (per docs/GAME_SPEC.md & verifier audit #6):
 * - XSS-safe DOM rendering (textContent / safe helpers / escapeHtml, zero raw innerHTML of untrusted inputs)
 * - Screens: Home, Lobby (QR + settings + host-plays + bots + roster), Countdown (3s),
 *   Input (zero focus loss on timer/sync, live constraint hints without spoiling rarity),
 *   Results (staggered reveal, rarity bar, duplicate banner, streaks), Podium (mobile 1st-on-top, highlights, share)
 * - Accessible modals ("איך משחקים?", exit confirmation, host-reconnecting overlay) & toasts
 */

import { NAMES_DB_COUNT } from "@/data/namesDb";

export const UI_MODULE_READY = true;

const HTML_ESCAPE_MAP: Readonly<Record<string, string>> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

/**
 * Escapes HTML special characters for safe interpolation when string markup is unavoidable.
 */
export function escapeHtml(value: string): string {
  return String(value ?? "").replace(/[&<>"']/g, (ch) => HTML_ESCAPE_MAP[ch] ?? ch);
}

/**
 * Mounts the Namesis application into `root` and returns a teardown/cleanup callback.
 * Scaffold placeholder until Wave 2 `ui` replaces with the full interactive app.
 */
export function mountNamesisApp(root: HTMLElement): () => void {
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

  return () => {
    root.replaceChildren();
  };
}
