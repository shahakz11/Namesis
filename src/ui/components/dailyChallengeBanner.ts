/**
 * Daily Challenge Invitation Banner component for the Home screen.
 *
 * Lazily loaded only when the user arrives via a validated `?daily=...` deep link,
 * keeping the standard Home landing bundle lean.
 */

import { Play, Share2, Trophy, X } from "lucide";
import { getDailyPuzzleNumber } from "@/engine/dailyDate";
import { registerHeCatalog, t } from "@/i18n";
import { deferredHeCatalog } from "@/i18n/deferredHe";
import type { DailyChallengeDeepLink } from "@/network/url";
import { el, formatNumber, icon } from "../dom";

registerHeCatalog(deferredHeCatalog);

export interface DailyChallengeBannerOptions {
  challenge: DailyChallengeDeepLink;
  isCompleted: boolean;
  onAccept: (challenge: DailyChallengeDeepLink) => void;
  onDismiss: (bannerEl: HTMLElement) => void;
}

export function createDailyChallengeBanner(options: DailyChallengeBannerOptions): HTMLElement {
  const { challenge, isCompleted, onAccept, onDismiss } = options;
  const challengePuzzleNumber = getDailyPuzzleNumber(challenge.dateKey);
  const challengeHeadingChildren: Array<Node | string> = challenge.challengerName
    ? [
        t("home.dailyHeadingPrefix"),
        el("bdi", { attrs: { dir: "ltr" }, text: `#${challengePuzzleNumber}` }),
        t("dailyBanner.fromConnector"),
        el("bdi", { text: challenge.challengerName }),
      ]
    : [
        t("dailyBanner.invitedPrefix"),
        el("bdi", { attrs: { dir: "ltr" }, text: `#${challengePuzzleNumber}` }),
      ];

  const acceptChallengeBtn = el(
    "button",
    {
      id: "btn-accept-daily-challenge",
      className:
        "w-full min-h-[48px] rounded-2xl btn-daily-glow text-slate-950 font-black text-sm sm:text-base px-5 inline-flex items-center justify-center gap-2",
      attrs: { type: "button" },
      dataset: { dailyChallengeCompleted: String(isCompleted) },
      on: {
        click: () => {
          onAccept(challenge);
        },
      },
    },
    icon(isCompleted ? Share2 : Play, "w-4 h-4 shrink-0"),
    el("span", {
      text: isCompleted ? t("dailyBanner.viewComparisonBtn") : t("dailyBanner.acceptBtn"),
    }),
  );

  let bannerEl!: HTMLElement;
  const dismissChallengeBtn = el(
    "button",
    {
      id: "btn-dismiss-daily-challenge",
      className:
        "w-8 h-8 rounded-full bg-white/10 hover:bg-white/20 text-slate-300 hover:text-white flex items-center justify-center transition-colors shrink-0",
      attrs: { type: "button", "aria-label": t("dailyBanner.dismissAria") },
      on: {
        click: () => {
          onDismiss(bannerEl);
        },
      },
    },
    icon(X, "w-4 h-4"),
  );

  bannerEl = el(
    "section",
    {
      id: "home-daily-challenge-banner",
      className:
        "glass-card-daily rounded-3xl p-4 sm:p-5 flex flex-col gap-3.5 border-amber-400/60 shadow-[0_0_25px_rgba(245,158,11,0.14)]",
      attrs: {
        "aria-label": challenge.challengerName
          ? t("dailyBanner.ariaFrom", {
              number: challengePuzzleNumber,
              name: challenge.challengerName,
            })
          : t("dailyBanner.ariaInvited", { number: challengePuzzleNumber }),
      },
      dataset: {
        dailyDateKey: challenge.dateKey,
        dailyCountry: challenge.country,
        dailyTargetScore: String(challenge.targetScore),
      },
    },
    el(
      "div",
      { className: "flex items-center justify-between gap-2" },
      el(
        "div",
        { className: "flex items-center gap-2.5 min-w-0" },
        el(
          "span",
          {
            className:
              "w-10 h-10 rounded-xl bg-amber-500/20 border border-amber-400/35 text-amber-400 flex items-center justify-center shrink-0",
            attrs: { "aria-hidden": "true" },
          },
          icon(Trophy, "w-5 h-5"),
        ),
        el(
          "h2",
          {
            id: "home-daily-challenge-heading",
            className: "text-base sm:text-lg font-extrabold text-white leading-snug break-words",
          },
          ...challengeHeadingChildren,
        ),
      ),
      dismissChallengeBtn,
    ),
    el(
      "div",
      {
        className:
          "rounded-2xl bg-slate-950/60 border border-amber-400/20 py-3 px-4 text-center space-y-1",
      },
      el("p", {
        id: "home-daily-challenge-target",
        className: "text-amber-300 font-extrabold text-base tabular-nums",
        text: t("dailyBanner.targetScore", { score: formatNumber(challenge.targetScore) }),
      }),
      el("p", {
        className: "text-slate-300 text-xs",
        text: isCompleted ? t("dailyBanner.completedSubtitle") : t("home.dailySubtitle"),
      }),
    ),
    acceptChallengeBtn,
  );

  return bannerEl;
}
