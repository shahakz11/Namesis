/**
 * Shared UI test harness for domain-scoped `src/ui/ui.<domain>.test.ts` suites.
 *
 * Note: `tests/setupDeferredModules.ts` already centralizes hoisted default
 * `qrcode`, `canvas-confetti`, and `peerjs` mocks as well as the
 * `HTMLDialogElement.prototype.showModal`/`close` and `Escape` keydown shim.
 * This module re-exports `makePlayer`/`makeRoom` from `roomFixtures.ts` and
 * provides reusable lifecycle setup and per-suite mock module factories.
 */

import { beforeEach, expect, vi } from "vitest";
import type { NameInsights } from "@/data/nameInsights";
import { markHowToPlaySeen } from "@/network/storage/preferences";

export { type MakeRoomOptions, makePlayer, makeRoom } from "./roomFixtures";

export const MOCK_INSIGHTS_MAP: Record<string, NameInsights> = {
  עתליה: {
    name: "עתליה",
    total: 885,
    gender: { male: 15, female: 870 },
    sectors: { jewish: 880, muslim: 5, christian: 0, druze: 0 },
    decades: [
      { label: "שנות ה-50", shortLabel: "50׳", startYear: 1949, endYear: 1959, count: 40 },
      { label: "שנות ה-60", shortLabel: "60׳", startYear: 1960, endYear: 1969, count: 65 },
      { label: "שנות ה-70", shortLabel: "70׳", startYear: 1970, endYear: 1979, count: 95 },
      { label: "שנות ה-80", shortLabel: "80׳", startYear: 1980, endYear: 1989, count: 120 },
      { label: "שנות ה-90", shortLabel: "90׳", startYear: 1990, endYear: 1999, count: 140 },
      { label: "שנות ה-2000", shortLabel: "2000׳", startYear: 2000, endYear: 2009, count: 175 },
      { label: "שנות ה-2010", shortLabel: "2010׳", startYear: 2010, endYear: 2019, count: 190 },
      { label: "2020–2024", shortLabel: "2020+", startYear: 2020, endYear: 2024, count: 60 },
    ],
    peakYear: 2018,
    peakYearCount: 42,
  },
};

export function createNameInsightsMockModule(
  insightsMap: Record<string, NameInsights> = MOCK_INSIGHTS_MAP,
) {
  return {
    loadNameInsights: vi.fn(async (rawName: string) => insightsMap[rawName] ?? null),
    preloadNameInsights: vi.fn(),
  };
}

export function createAudioMockModule(
  actual: typeof import("@/audio"),
  soundPlaySpy: (...args: unknown[]) => void,
) {
  return {
    ...actual,
    createSoundController: vi.fn((...args: Parameters<typeof actual.createSoundController>) => {
      const ctrl = actual.createSoundController(...args);
      const origPlay = ctrl.play.bind(ctrl);
      return {
        ...ctrl,
        play: (cue: Parameters<typeof ctrl.play>[0], opts?: Parameters<typeof ctrl.play>[1]) => {
          soundPlaySpy(cue, opts);
          return origPlay(cue, opts);
        },
      };
    }),
  };
}

export function createHostTransportMockModule() {
  return {
    createHostTransport: vi.fn(
      (callbacks: { onPeerStatusChange: (status: "ready", code: string) => void }) => {
        let currentCode = "";
        let currentToken = "mock_relay_token";
        return {
          get status() {
            return "ready" as const;
          },
          get roomCode() {
            return currentCode;
          },
          get relayHostToken() {
            return currentToken;
          },
          start(code: string, persistedRelayHostToken?: string) {
            currentCode = code;
            if (persistedRelayHostToken) {
              currentToken = persistedRelayHostToken;
            }
            callbacks.onPeerStatusChange("ready", code);
          },
          reconnect: vi.fn(),
          broadcast: vi.fn(),
          kickPeer: vi.fn(),
          dispose: vi.fn(),
        };
      },
    ),
  };
}

export function createClientTransportMockModule() {
  return {
    createClientTransport: vi.fn(() => ({
      get status() {
        return "connecting" as const;
      },
      get isLocalTab() {
        return false;
      },
      get reconnectState() {
        return {
          state: "idle" as const,
          attempt: 0,
          maxAttempts: 3,
          reason: null,
        };
      },
      connect: vi.fn(),
      reconnect: vi.fn(() => true),
      submitGuess: vi.fn(() => Promise.resolve(true)),
      leave: vi.fn(),
      dispose: vi.fn(),
    })),
  };
}

export function installUiTestLifecycle(): void {
  beforeEach(() => {
    if (typeof window !== "undefined") {
      window.scrollTo = vi.fn();
      markHowToPlaySeen();
    }
  });
}

/**
 * Shared WCAG 2.2 SC 2.5.3 (Label in Name) guard:
 * Inspects every visible `button[aria-label]` with non-icon text inside `container`
 * and asserts that its accessible name contains its exact visible text.
 */
export function getVisibleButtonText(button: HTMLButtonElement): string {
  const collect = (node: Node): string => {
    if (node.nodeType === Node.TEXT_NODE) {
      const text = node.textContent ?? "";
      return /[\p{L}\p{N}]/u.test(text) ? text : " ";
    }
    if (node.nodeType === Node.ELEMENT_NODE) {
      const elem = node as Element;
      if (
        elem.hasAttribute("hidden") ||
        elem.classList.contains("sr-only") ||
        (elem as HTMLElement).style?.display === "none" ||
        elem.tagName.toLowerCase() === "svg" ||
        elem.tagName.toLowerCase() === "kbd"
      ) {
        return "";
      }
      let out = "";
      for (const child of elem.childNodes) {
        out += collect(child);
      }
      return out;
    }
    return "";
  };
  return collect(button).replace(/\s+/g, " ").trim();
}

export function getComputedButtonAccessibleName(button: HTMLButtonElement): string {
  const ariaLabel = button.getAttribute("aria-label");
  if (ariaLabel?.trim()) {
    return ariaLabel.replace(/\s+/g, " ").trim();
  }
  const collect = (node: Node): string => {
    if (node.nodeType === Node.TEXT_NODE) return node.textContent ?? "";
    if (node.nodeType === Node.ELEMENT_NODE) {
      const elem = node as Element;
      if (
        elem.getAttribute("aria-hidden") === "true" ||
        elem.hasAttribute("hidden") ||
        (elem as HTMLElement).style?.display === "none" ||
        elem.tagName.toLowerCase() === "svg"
      ) {
        return "";
      }
      let out = "";
      for (const child of elem.childNodes) out += collect(child);
      return out;
    }
    return "";
  };
  return collect(button).replace(/\s+/g, " ").trim();
}

export function assertButtonAriaLabelsMatchVisibleText(
  container: ParentNode,
  screenLabel: string,
): void {
  const buttons = Array.from(container.querySelectorAll<HTMLButtonElement>("button"));
  for (const btn of buttons) {
    if (btn.hidden || btn.closest("[hidden]") !== null) continue;
    const visibleText = getVisibleButtonText(btn);
    // Skip icon-only or emoji-only buttons without visible alphanumeric/Hebrew text
    if (!/[\p{L}\p{N}]/u.test(visibleText)) continue;
    const accessibleName = getComputedButtonAccessibleName(btn);
    expect(
      accessibleName,
      `[${screenLabel}] button#${btn.id || "(no-id)"} accessible name "${accessibleName}" must contain visible text "${visibleText}" (WCAG 2.2 SC 2.5.3)`,
    ).toContain(visibleText);
  }
}
