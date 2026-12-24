/**
 * Safe DOM creation helpers, XSS escaping, bundled Lucide icons, URL validation,
 * and reduced-motion-aware confetti utilities.
 */

import confetti from "canvas-confetti";
import { createElement as createLucideElement } from "lucide";

const HTML_ESCAPE_MAP: Readonly<Record<string, string>> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

/**
 * Escapes HTML special characters (`&`, `<`, `>`, `"`, `'`) for safe interpolation
 * in both HTML text and attribute contexts.
 */
export function escapeHtml(value: string): string {
  return String(value ?? "").replace(/[&<>"']/g, (ch) => HTML_ESCAPE_MAP[ch] ?? ch);
}

export type DomChild = Node | string | number | null | undefined | false;

export interface ElementOptions {
  className?: string;
  id?: string;
  text?: string;
  attrs?: Record<string, string | number | boolean | undefined | null>;
  dataset?: Record<string, string | undefined>;
  on?: Partial<{
    [K in keyof HTMLElementEventMap]: (ev: HTMLElementEventMap[K]) => void;
  }>;
}

/**
 * Creates an HTML element safely using `textContent` and explicit attributes.
 * Never sets `innerHTML`, making XSS injection structurally impossible.
 */
export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  options: ElementOptions = {},
  ...children: DomChild[]
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (options.id) node.id = options.id;
  if (options.className) node.className = options.className;
  if (options.text !== undefined) node.textContent = options.text;

  if (options.attrs) {
    for (const [key, val] of Object.entries(options.attrs)) {
      if (val === undefined || val === null || val === false) continue;
      if (val === true) {
        node.setAttribute(key, "");
      } else {
        node.setAttribute(key, String(val));
      }
    }
  }

  if (options.dataset) {
    for (const [key, val] of Object.entries(options.dataset)) {
      if (val !== undefined) {
        node.dataset[key] = val;
      }
    }
  }

  if (options.on) {
    for (const [eventName, handler] of Object.entries(options.on)) {
      if (typeof handler === "function") {
        node.addEventListener(eventName, handler as EventListener);
      }
    }
  }

  appendChildren(node, children);
  return node;
}

export function appendChildren(parent: Element | DocumentFragment, children: readonly DomChild[]): void {
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    if (typeof child === "string" || typeof child === "number") {
      parent.appendChild(document.createTextNode(String(child)));
    } else {
      parent.appendChild(child);
    }
  }
}

/**
 * Sets or clears `aria-invalid="true"` and safely merges or removes `errorElementId`
 * inside space-separated `aria-describedby` tokens without disturbing unrelated IDs.
 * Removes `aria-describedby` completely when no tokens remain.
 */
export function setFieldError(
  input: HTMLElement | null | undefined,
  errorElementId: string,
  hasError: boolean,
): void {
  if (!input) return;

  const id = errorElementId.trim();
  const existingTokens = (input.getAttribute("aria-describedby") ?? "")
    .split(/\s+/)
    .filter(Boolean);

  if (hasError) {
    input.setAttribute("aria-invalid", "true");
    const nextTokens = id && !existingTokens.includes(id) ? [...existingTokens, id] : existingTokens;
    if (nextTokens.length > 0) {
      input.setAttribute("aria-describedby", nextTokens.join(" "));
    }
    return;
  }

  input.removeAttribute("aria-invalid");
  const nextTokens = id ? existingTokens.filter((token) => token !== id) : existingTokens;
  if (nextTokens.length > 0) {
    input.setAttribute("aria-describedby", nextTokens.join(" "));
  } else {
    input.removeAttribute("aria-describedby");
  }
}

export type LucideIconNode = Parameters<typeof createLucideElement>[0];

/**
 * Renders a bundled Lucide SVG icon element directly (zero CDN dependency).
 */
export function icon(iconNode: LucideIconNode, className = "w-5 h-5"): SVGElement {
  const svg = createLucideElement(iconNode);
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  if (className) {
    svg.setAttribute("class", className);
  }
  return svg;
}

/**
 * Checks whether the user prefers reduced motion.
 */
export function isReducedMotion(): boolean {
  try {
    return typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  } catch {
    return false;
  }
}

/**
 * Strictly validates that a URL uses http:// or https:// and strips any hash/query
 * so it is safe to embed in QR codes and invite links (blocks `javascript:` URIs).
 */
export function safeHttpUrl(raw: string): string | null {
  const trimmed = String(raw || "").trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    parsed.hash = "";
    parsed.search = "";
    return parsed.toString().replace(/\/+$/, parsed.pathname === "/" ? "/" : "");
  } catch {
    return null;
  }
}

/**
 * Returns the current page's clean origin + pathname (without query or #hash),
 * or empty string if running from a non-HTTP origin (e.g. `file://`).
 */
export function detectDefaultBaseUrl(): string {
  try {
    const loc = window.location;
    if (!loc || (loc.protocol !== "http:" && loc.protocol !== "https:")) {
      return "";
    }
    const cleanPath = loc.pathname || "/";
    return `${loc.origin}${cleanPath}`;
  } catch {
    return "";
  }
}

/**
 * Detects whether a URL points to localhost / private loopback / non-HTTP origin
 * where external mobile phones on Wi-Fi cannot reach it via QR code.
 */
export function isLocalOrUnreachableOrigin(url: string): boolean {
  if (!url) return true;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return true;
    const host = parsed.hostname.toLowerCase();
    return (
      host === "localhost" ||
      host === "127.0.0.1" ||
      host === "0.0.0.0" ||
      host === "[::1]" ||
      host.endsWith(".local")
    );
  } catch {
    return true;
  }
}

/**
 * Builds an invite URL encoding `?room=CODE` cleanly without preserving `#hash`.
 */
export function buildInviteUrl(baseUrl: string, roomCode: string): string {
  const safeBase = safeHttpUrl(baseUrl);
  if (!safeBase) return "";
  try {
    const url = new URL(safeBase);
    url.searchParams.set("room", roomCode);
    url.hash = "";
    return url.toString();
  } catch {
    return "";
  }
}

/**
 * Formats an integer in Hebrew locale (`94,200`).
 */
export function formatNumber(value: number): string {
  return Number.isFinite(value) ? Math.round(value).toLocaleString("he-IL") : "0";
}

/**
 * Copies text to clipboard using Navigator Clipboard API with safe fallback.
 */
export async function copyToClipboard(text: string): Promise<boolean> {
  if (!text) return false;
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to execCommand fallback
  }

  try {
    const textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.setAttribute("readonly", "");
    textarea.style.position = "fixed";
    textarea.style.opacity = "0";
    textarea.style.pointerEvents = "none";
    document.body.appendChild(textarea);
    textarea.select();
    const ok = document.execCommand("copy");
    textarea.remove();
    return ok;
  } catch {
    return false;
  }
}

/**
 * Fires celebratory confetti while respecting `prefers-reduced-motion` and
 * safely no-oping in headless/canvas-less environments (e.g., jsdom).
 */
export function triggerConfetti(kind: "gem" | "podium"): void {
  if (isReducedMotion()) return;
  if (typeof window === "undefined" || typeof document === "undefined") return;
  try {
    if (kind === "gem") {
      void confetti({
        particleCount: 45,
        spread: 65,
        origin: { y: 0.62 },
        colors: ["#fbbf24", "#a78bfa", "#38bdf8", "#f472b6"],
      });
    } else {
      void confetti({
        particleCount: 95,
        spread: 85,
        origin: { y: 0.58 },
        colors: ["#fbbf24", "#ec4899", "#8b5cf6", "#34d399", "#38bdf8"],
      });
      window.setTimeout(() => {
        if (isReducedMotion()) return;
        try {
          void confetti({
            particleCount: 55,
            angle: 60,
            spread: 55,
            origin: { x: 0.1, y: 0.68 },
          });
          void confetti({
            particleCount: 55,
            angle: 120,
            spread: 55,
            origin: { x: 0.9, y: 0.68 },
          });
        } catch {
          // Ignore canvas errors in headless browsers
        }
      }, 260);
    }
  } catch {
    // Ignore canvas errors in jsdom
  }
}
