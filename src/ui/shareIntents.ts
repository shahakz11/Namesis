/**
 * Shared multi-channel share intent helpers and reusable compact direct-share
 * action row (WhatsApp, Telegram, X, plus honest Copy / Native Share).
 *
 * Uses standard HTTPS share intent URLs only (zero third-party SDKs or tracking
 * pixels) and enforces `noopener,noreferrer` on every external window launch.
 */

import { Check, Copy, MessageCircle, Send, Share2 } from "lucide";
import { t } from "@/i18n";
import { copyToClipboard, el, icon, type LucideIconNode, shareOrCopy } from "./dom";

const COPY_FEEDBACK_MS = 2000;
const X_MAX_WEIGHTED_LENGTH = 280;
const X_URL_RESERVED_WEIGHT = 24;
const MIN_TRIMMED_RAREST_LINE_WEIGHT = 16;
const URL_TOKEN_PATTERN = /https?:\/\/[^\s]+/gi;
const TRAILING_URL_PUNCTUATION_PATTERN = /[),.;!?]+$/;
const STRUCTURAL_SUMMARY_LINE_PREFIX = /^[🏆🥇🥈🥉🏅💎]/u;
const RAREST_NICKNAME_SUFFIX_PATTERN = /\s—\s[^()]+(?=\)\s*$)/;

type ShareChannel = "whatsapp" | "telegram" | "x";

export interface ShareIntentPayload {
  /** Formatted share text (may already end with `url`). */
  text: string;
  /** Optional title passed to `navigator.share`. */
  title?: string;
  /** Optional URL passed to Telegram, X, or `navigator.share`. */
  url?: string;
  /** Optional explicit clipboard fallback text (defaults to `text`, appending `url` if absent). */
  fallbackText?: string;
}

/**
 * Normalizes a URL string for trailing-link deduplication, handling trailing-slash
 * differences while preserving query-parameter and hash distinctions.
 */
function normalizeComparableUrl(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    parsed.pathname = parsed.pathname.replace(/\/+$/, "") || "/";
    return parsed.toString();
  } catch {
    // benign-catch: non-URL trailing line falls back to exact string comparison
    return null;
  }
}

/**
 * Strips a trailing duplicate URL from `text` when a channel (Telegram / X)
 * already receives `url` as its own query parameter.
 */
function stripTrailingUrl(text: string, url: string): string {
  const trimmedText = text.trim();
  const trimmedUrl = url.trim();
  if (!trimmedUrl) return trimmedText;
  if (trimmedText === trimmedUrl) return "";
  if (trimmedText.endsWith(trimmedUrl)) {
    return trimmedText.slice(0, trimmedText.length - trimmedUrl.length).trimEnd();
  }
  const lastNewlineIdx = trimmedText.lastIndexOf("\n");
  const lastLine = (
    lastNewlineIdx >= 0 ? trimmedText.slice(lastNewlineIdx + 1) : trimmedText
  ).trim();
  const normalizedUrl = normalizeComparableUrl(trimmedUrl);
  const normalizedLastLine = lastLine ? normalizeComparableUrl(lastLine) : null;
  if (normalizedUrl && normalizedLastLine && normalizedLastLine === normalizedUrl) {
    return lastNewlineIdx >= 0 ? trimmedText.slice(0, lastNewlineIdx).trimEnd() : "";
  }
  return trimmedText;
}

/**
 * Returns `true` when `text` already contains `url` after trailing-slash
 * normalization, while keeping query-parameter and hash differences distinct.
 */
function textContainsUrl(text: string, url: string): boolean {
  const trimmedUrl = url.trim();
  if (!trimmedUrl) return false;
  const normalizedTarget = normalizeComparableUrl(trimmedUrl);
  if (!normalizedTarget) {
    return text.includes(trimmedUrl);
  }
  const matches = text.match(URL_TOKEN_PATTERN);
  if (!matches) return false;
  for (const token of matches) {
    if (normalizeComparableUrl(token) === normalizedTarget) {
      return true;
    }
    const stripped = token.replace(TRAILING_URL_PUNCTUATION_PATTERN, "");
    if (stripped !== token && normalizeComparableUrl(stripped) === normalizedTarget) {
      return true;
    }
  }
  return false;
}

/**
 * Ensures `url` is included in plain-text payloads (WhatsApp & clipboard fallback)
 * without duplicating it when `text` already contains the URL.
 */
function ensureUrlInText(text: string, url?: string): string {
  const trimmedText = text.trim();
  const trimmedUrl = url?.trim() ?? "";
  if (!trimmedUrl) return trimmedText;
  if (!trimmedText) return trimmedUrl;
  if (textContainsUrl(trimmedText, trimmedUrl)) return trimmedText;
  return `${trimmedText}\n${trimmedUrl}`;
}

/**
 * Measures X (Twitter) weighted character length using `twitter-text` v3 rules:
 * standard BMP script/punctuation ranges count as 1, while astral code points
 * (including emojis) and other non-Latin/symbol ranges count as 2.
 */
export function measureXWeightedLength(text: string): number {
  let weight = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0);
    if (cp === undefined) continue;
    const isSingleWeight =
      cp <= 0x10ff ||
      (cp >= 0x2000 && cp <= 0x200d) ||
      (cp >= 0x2010 && cp <= 0x201f) ||
      (cp >= 0x2032 && cp <= 0x2037);
    weight += isSingleWeight ? 1 : 2;
  }
  return weight;
}

const graphemeSegmenter: Intl.Segmenter | null =
  typeof Intl !== "undefined" && typeof Intl.Segmenter === "function"
    ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
    : null;

function splitGraphemes(text: string): string[] {
  if (graphemeSegmenter) {
    const segments: string[] = [];
    for (const { segment } of graphemeSegmenter.segment(text)) {
      segments.push(segment);
    }
    return segments;
  }
  return Array.from(text);
}

/**
 * Truncates `text` to fit within `maxWeight` X weighted characters, cutting only
 * on grapheme-cluster / code-point boundaries so UTF-16 surrogate pairs and
 * multi-code-point emoji sequences are never split.
 */
function truncateToXWeightedLength(text: string, maxWeight: number): string {
  if (maxWeight <= 0) return "";
  if (measureXWeightedLength(text) <= maxWeight) return text;

  const ellipsis = "…";
  const ellipsisWeight = measureXWeightedLength(ellipsis);
  if (maxWeight < ellipsisWeight) return "";

  const contentBudget = maxWeight - ellipsisWeight;
  let usedWeight = 0;
  const kept: string[] = [];

  for (const grapheme of splitGraphemes(text)) {
    const graphemeWeight = measureXWeightedLength(grapheme);
    if (usedWeight + graphemeWeight > contentBudget) {
      break;
    }
    kept.push(grapheme);
    usedWeight += graphemeWeight;
  }

  return `${kept.join("").trimEnd()}${ellipsis}`;
}

/**
 * Compacts X share text deterministically to fit within `budget` weighted
 * characters while preserving the header and podium winners whenever possible.
 * Returns `text` unchanged when it already fits.
 */
function compactXShareText(text: string, budget: number): string {
  if (!text || measureXWeightedLength(text) <= budget) {
    return text;
  }

  // Stage 1: remove blank lines
  const lines = text.split(/\r?\n/).filter((line) => line.trim().length > 0);
  const withoutBlanks = lines.join("\n");
  if (measureXWeightedLength(withoutBlanks) <= budget) {
    return withoutBlanks;
  }

  // Stage 2: drop trailing CTA line (ends with ":" and is not a structural header/podium/rarest line)
  const lastLine = lines.at(-1)?.trim() ?? "";
  if (
    lines.length > 1 &&
    lastLine.endsWith(":") &&
    !STRUCTURAL_SUMMARY_LINE_PREFIX.test(lastLine)
  ) {
    lines.pop();
    const withoutCta = lines.join("\n");
    if (measureXWeightedLength(withoutCta) <= budget) {
      return withoutCta;
    }
  }

  // Stage 3: compact or drop the rarest-name line while preserving header & podium winners
  const rarestIdx = lines.findIndex((line) => line.trimStart().startsWith("💎"));
  if (rarestIdx >= 0) {
    const originalRarest = lines[rarestIdx] ?? "";
    const withoutRepeatedNickname = originalRarest.replace(RAREST_NICKNAME_SUFFIX_PATTERN, "");
    if (withoutRepeatedNickname !== originalRarest) {
      lines[rarestIdx] = withoutRepeatedNickname;
      const compactedRarest = lines.join("\n");
      if (measureXWeightedLength(compactedRarest) <= budget) {
        return compactedRarest;
      }
    }

    const otherLines = lines.filter((_, idx) => idx !== rarestIdx);
    const otherWeight = measureXWeightedLength(otherLines.join("\n"));
    const availableForRarest = budget - otherWeight - (otherLines.length > 0 ? 1 : 0);

    if (availableForRarest >= MIN_TRIMMED_RAREST_LINE_WEIGHT) {
      lines[rarestIdx] = truncateToXWeightedLength(lines[rarestIdx] ?? "", availableForRarest);
      const trimmedRarest = lines.join("\n");
      if (measureXWeightedLength(trimmedRarest) <= budget) {
        return trimmedRarest;
      }
    }

    lines.splice(rarestIdx, 1);
    const withoutRarest = lines.join("\n");
    if (measureXWeightedLength(withoutRarest) <= budget) {
      return withoutRarest;
    }
  }

  // Stage 4: fallback grapheme/code-point boundary truncation with ellipsis
  return truncateToXWeightedLength(lines.join("\n"), budget);
}

/**
 * Builds a WhatsApp share intent URL (`https://wa.me/?text=...`).
 */
export function buildWhatsAppShareUrl(text: string, url?: string): string {
  const fullText = ensureUrlInText(text, url);
  return `https://wa.me/?text=${encodeURIComponent(fullText)}`;
}

/**
 * Builds a Telegram share intent URL (`https://t.me/share/url?url=...&text=...`).
 */
export function buildTelegramShareUrl(url: string, text?: string): string {
  const cleanUrl = url.trim();
  const cleanText = text ? stripTrailingUrl(text, cleanUrl) : "";
  const params: string[] = [];
  if (cleanUrl) {
    params.push(`url=${encodeURIComponent(cleanUrl)}`);
  }
  if (cleanText) {
    params.push(`text=${encodeURIComponent(cleanText)}`);
  }
  return params.length > 0
    ? `https://t.me/share/url?${params.join("&")}`
    : "https://t.me/share/url";
}

/**
 * Builds an X (Twitter) share intent URL (`https://x.com/intent/tweet?text=...&url=...`),
 * enforcing X's 280 weighted-character budget (reserving 24 weighted characters when `url`
 * is present for the t.co link and separating space).
 */
export function buildXShareUrl(text: string, url?: string): string {
  const cleanUrl = url?.trim() ?? "";
  const textBudget = cleanUrl
    ? X_MAX_WEIGHTED_LENGTH - X_URL_RESERVED_WEIGHT
    : X_MAX_WEIGHTED_LENGTH;
  const cleanText = compactXShareText(stripTrailingUrl(text, cleanUrl), textBudget);
  const params: string[] = [];
  if (cleanText) {
    params.push(`text=${encodeURIComponent(cleanText)}`);
  }
  if (cleanUrl) {
    params.push(`url=${encodeURIComponent(cleanUrl)}`);
  }
  return params.length > 0
    ? `https://x.com/intent/tweet?${params.join("&")}`
    : "https://x.com/intent/tweet";
}

/**
 * Builds the encoded HTTPS intent URL for the requested share channel.
 */
export function buildChannelShareUrl(channel: ShareChannel, payload: ShareIntentPayload): string {
  switch (channel) {
    case "whatsapp":
      return buildWhatsAppShareUrl(payload.text, payload.url);
    case "telegram":
      return buildTelegramShareUrl(payload.url ?? "", payload.text);
    case "x":
      return buildXShareUrl(payload.text, payload.url);
  }
}

/**
 * Returns `true` when the browser exposes the Web Share API (`navigator.share`).
 */
export function supportsNativeWebShare(): boolean {
  return typeof navigator !== "undefined" && typeof navigator.share === "function";
}

/**
 * Opens an HTTPS share intent URL in a new browsing context with `noopener,noreferrer`
 * to prevent reverse tabnabbing. Rejects non-HTTPS URLs.
 */
export function openShareIntent(url: string): Window | null {
  if (typeof window === "undefined" || typeof window.open !== "function") {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    // benign-catch: invalid URL input is rejected cleanly by returning null
    return null;
  }
  if (parsed.protocol !== "https:") {
    return null;
  }
  return window.open(parsed.toString(), "_blank", "noopener,noreferrer");
}

interface ShareActionRowIds {
  container?: string;
  whatsapp?: string;
  telegram?: string;
  x?: string;
  primary?: string;
}

interface ShareActionRowOptions {
  /** Lazily resolves the share payload at click time; return `null` when unavailable. */
  getPayload: () => ShareIntentPayload | null;
  /** Called when clipboard copy succeeds on the primary Copy/Share button. */
  onCopied?: () => void;
  /** Called when a direct share popup is blocked and the fallback text is copied to clipboard. */
  onPopupBlockedCopied?: (message: string) => void;
  /** Called when clipboard copy fails on the primary Copy/Share button or popup-blocked fallback. */
  onFailed?: () => void;
  /** Called when `getPayload()` returns `null`. */
  onUnavailable?: () => void;
  /** Include the 4th Copy / Native Share button (default: `true`). */
  includePrimaryAction?: boolean;
  /** Compact density for tight containers such as modals and invite panels (default: `false`). */
  compact?: boolean;
  /** Responsive column mode: `"auto"` uses 2x2 on mobile / 4-col on sm+, `2` stays 2x2 (ideal for narrow modals). */
  columns?: "auto" | 2;
  /** Visual prominence: `"brand"` uses solid social brand colors (default); `"subtle"` uses neutral ghost styles. */
  variant?: "brand" | "subtle";
  /** Optional accessible label for the button group (defaults to `t("share.rowAria")`). */
  ariaLabel?: string;
  /** Optional deterministic element IDs for tests and keyboard focus fallbacks. */
  ids?: ShareActionRowIds;
}

export interface ShareActionRowHandle {
  element: HTMLElement;
  whatsappButton: HTMLButtonElement;
  telegramButton: HTMLButtonElement;
  xButton: HTMLButtonElement;
  primaryButton: HTMLButtonElement | null;
  dispose: () => void;
}

/**
 * Creates a reusable, RTL/LTR-aware compact direct-share action row with
 * WhatsApp, Telegram, X, and (optionally) Copy or Native Share actions.
 */
export function createShareActionRow(options: ShareActionRowOptions): ShareActionRowHandle {
  const ids = options.ids ?? {};
  const includePrimary = options.includePrimaryAction !== false;
  const compact = Boolean(options.compact);
  const variant = options.variant ?? "brand";
  const isSubtle = variant === "subtle";
  let disposed = false;
  let copyResetTimer: number | null = null;

  const sizeClasses = compact
    ? "min-h-[44px] min-w-[44px] rounded-xl px-2 sm:px-2.5 py-2 gap-1 sm:gap-1.5 text-xs sm:text-sm font-bold"
    : "min-h-[48px] min-w-[44px] rounded-2xl px-3.5 py-2.5 gap-1.5 text-sm font-bold";

  const baseBtnClasses = `${sizeClasses} inline-flex items-center justify-center transition active:scale-[0.98] whitespace-nowrap`;
  const subtleBtnClasses =
    "bg-slate-900/75 hover:bg-slate-800 border border-slate-700/75 text-slate-200 hover:text-white";

  const launchChannel = async (channel: ShareChannel): Promise<void> => {
    const payload = options.getPayload();
    if (!payload) {
      options.onUnavailable?.();
      return;
    }
    const intentUrl = buildChannelShareUrl(channel, payload);
    const opened = openShareIntent(intentUrl);
    if (opened !== null) {
      return;
    }
    const fallbackText = payload.fallbackText ?? ensureUrlInText(payload.text, payload.url);
    const copied = await copyToClipboard(fallbackText);
    if (disposed) return;
    if (copied) {
      if (options.onPopupBlockedCopied) {
        options.onPopupBlockedCopied(t("share.popupBlockedCopied"));
      } else {
        options.onCopied?.();
      }
    } else {
      options.onFailed?.();
    }
  };

  const whatsappButton = el(
    "button",
    {
      id: ids.whatsapp,
      className: `${baseBtnClasses} ${
        isSubtle
          ? subtleBtnClasses
          : "bg-emerald-700 hover:bg-emerald-800 border border-emerald-300/40 text-white"
      }`,
      attrs: {
        type: "button",
        "aria-label": t("share.whatsappAria"),
      },
      dataset: { shareChannel: "whatsapp" },
      on: {
        click: () => {
          void launchChannel("whatsapp");
        },
      },
    },
    icon(MessageCircle, "w-4 h-4 shrink-0"),
    el("span", { text: t("share.whatsapp") }),
  );

  const telegramButton = el(
    "button",
    {
      id: ids.telegram,
      className: `${baseBtnClasses} ${
        isSubtle
          ? subtleBtnClasses
          : "bg-indigo-600 hover:bg-indigo-700 border border-indigo-300/40 text-white"
      }`,
      attrs: {
        type: "button",
        "aria-label": t("share.telegramAria"),
      },
      dataset: { shareChannel: "telegram" },
      on: {
        click: () => {
          void launchChannel("telegram");
        },
      },
    },
    icon(Send, "w-4 h-4 shrink-0"),
    el("span", { text: t("share.telegram") }),
  );

  const xSvg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  xSvg.setAttribute("viewBox", "0 0 24 24");
  xSvg.setAttribute("fill", "currentColor");
  xSvg.setAttribute("aria-hidden", "true");
  xSvg.setAttribute("focusable", "false");
  xSvg.setAttribute("class", "w-4 h-4 shrink-0");
  const xSvgPath = document.createElementNS("http://www.w3.org/2000/svg", "path");
  xSvgPath.setAttribute(
    "d",
    "M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z",
  );
  xSvg.appendChild(xSvgPath);

  const xButton = el(
    "button",
    {
      id: ids.x,
      className: `${baseBtnClasses} ${
        isSubtle
          ? subtleBtnClasses
          : "bg-slate-800/90 hover:bg-slate-700 border border-slate-500/70 text-white"
      }`,
      attrs: {
        type: "button",
        "aria-label": t("share.xAria"),
      },
      dataset: { shareChannel: "x" },
      on: {
        click: () => {
          void launchChannel("x");
        },
      },
    },
    xSvg,
  );

  let primaryButton: HTMLButtonElement | null = null;
  if (includePrimary) {
    const isNativeShare = supportsNativeWebShare();
    const initialIcon: LucideIconNode = isNativeShare ? Share2 : Copy;
    const initialLabel = isNativeShare ? t("share.native") : t("share.copy");
    const initialAria = isNativeShare ? t("share.nativeAria") : t("share.copyAria");
    const primaryLabelEl = el("span", { text: initialLabel });

    const flashCopied = (): void => {
      if (disposed || !primaryButton) return;
      if (copyResetTimer !== null && typeof window !== "undefined") {
        window.clearTimeout(copyResetTimer);
      }
      const copiedLabel = t("share.copied");
      primaryLabelEl.textContent = copiedLabel;
      primaryButton.replaceChildren(
        icon(Check, "w-4 h-4 text-emerald-300 shrink-0"),
        primaryLabelEl,
      );
      primaryButton.dataset.copied = "true";
      primaryButton.setAttribute("aria-label", copiedLabel);

      if (typeof window !== "undefined") {
        copyResetTimer = window.setTimeout(() => {
          copyResetTimer = null;
          if (disposed || !primaryButton) return;
          primaryLabelEl.textContent = initialLabel;
          primaryButton.replaceChildren(icon(initialIcon, "w-4 h-4 shrink-0"), primaryLabelEl);
          delete primaryButton.dataset.copied;
          primaryButton.setAttribute("aria-label", initialAria);
        }, COPY_FEEDBACK_MS);
      }
    };

    primaryButton = el(
      "button",
      {
        id: ids.primary,
        className: `${baseBtnClasses} bg-slate-900/75 hover:bg-slate-800 border border-slate-500/70 text-slate-100`,
        attrs: {
          type: "button",
          "aria-label": initialAria,
        },
        dataset: {
          shareAction: isNativeShare ? "native" : "copy",
        },
        on: {
          click: async () => {
            const payload = options.getPayload();
            if (!payload) {
              options.onUnavailable?.();
              return;
            }
            const trimmedUrl = payload.url?.trim() ?? "";
            const shareData: ShareData = {
              ...(payload.title ? { title: payload.title } : {}),
              text: payload.text,
              ...(trimmedUrl && !textContainsUrl(payload.text, trimmedUrl)
                ? { url: trimmedUrl }
                : {}),
            };
            const fallbackText = payload.fallbackText ?? ensureUrlInText(payload.text, payload.url);
            const outcome = await shareOrCopy(shareData, fallbackText);
            if (outcome === "shared" || outcome === "aborted") {
              return;
            }
            if (outcome === "copied") {
              flashCopied();
              options.onCopied?.();
            } else {
              options.onFailed?.();
            }
          },
        },
      },
      icon(initialIcon, "w-4 h-4 shrink-0"),
      primaryLabelEl,
    );
  }

  const gridClass = includePrimary
    ? options.columns === 2
      ? "w-full grid grid-cols-2 gap-2"
      : "w-full grid grid-cols-2 sm:grid-cols-4 gap-2.5"
    : "w-full grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] sm:grid-cols-3 gap-1.5 sm:gap-2";

  const element = el(
    "div",
    {
      id: ids.container,
      className: gridClass,
      attrs: {
        role: "group",
        "aria-label": options.ariaLabel ?? t("share.rowAria"),
      },
      dataset: { shareActionRow: "true", shareVariant: variant },
    },
    whatsappButton,
    telegramButton,
    xButton,
    primaryButton,
  );

  return {
    element,
    whatsappButton,
    telegramButton,
    xButton,
    primaryButton,
    dispose: () => {
      disposed = true;
      if (copyResetTimer !== null && typeof window !== "undefined") {
        window.clearTimeout(copyResetTimer);
        copyResetTimer = null;
      }
    },
  };
}
