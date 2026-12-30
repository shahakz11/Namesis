/**
 * Reduced-motion-aware celebratory confetti utilities (deferred to results/podium screens).
 */

import type confettiType from "canvas-confetti";
import { registerConfettiStopper } from "./confettiStop";

function isReducedMotion(): boolean {
  try {
    return (
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches
    );
  } catch {
    // benign-catch: matchMedia unavailable in restricted environments
    return false;
  }
}

type ConfettiFn = typeof confettiType;

let cachedConfetti: ConfettiFn | null = null;
let confettiLoaderPromise: Promise<ConfettiFn> | null = null;
let confettiCanvas: HTMLCanvasElement | null = null;
let confettiLauncher: confettiType.CreateTypes | null = null;
let confettiGeneration = 0;
const pendingConfettiTimers = new Set<number>();

function loadConfetti(): Promise<ConfettiFn> {
  if (cachedConfetti) {
    return Promise.resolve(cachedConfetti);
  }
  if (!confettiLoaderPromise) {
    confettiLoaderPromise = import("canvas-confetti")
      .then((mod) => {
        const fn = ((mod as { default?: ConfettiFn }).default ?? mod) as ConfettiFn;
        cachedConfetti = fn;
        return fn;
      })
      .catch((err) => {
        confettiLoaderPromise = null;
        throw err;
      });
  }
  return confettiLoaderPromise;
}

function getConfettiLauncher(confettiMod: ConfettiFn): confettiType.CreateTypes | null {
  if (typeof window === "undefined" || typeof document === "undefined" || !document.body) {
    return null;
  }

  if (confettiCanvas && confettiLauncher && confettiCanvas.isConnected) {
    return confettiLauncher;
  }

  const canvas = document.createElement("canvas");
  canvas.className = "fixed inset-0 w-full h-full pointer-events-none z-[100]";
  canvas.setAttribute("aria-hidden", "true");
  canvas.setAttribute("tabindex", "-1");
  canvas.dataset.confettiCanvas = "true";

  let launcher: confettiType.CreateTypes;
  try {
    launcher = confettiMod.create(canvas, { resize: true, useWorker: false });
  } catch {
    // benign-catch: canvas/confetti unsupported in headless or jsdom environments
    return null;
  }

  document.body.appendChild(canvas);
  confettiCanvas = canvas;
  confettiLauncher = launcher;
  return launcher;
}

/**
 * Stops any active confetti animation, cancels pending delayed bursts,
 * and invalidates any in-flight `canvas-confetti` dynamic imports.
 */
export function stopConfetti(): void {
  confettiGeneration += 1;
  if (typeof window !== "undefined") {
    for (const timerId of pendingConfettiTimers) {
      window.clearTimeout(timerId);
    }
  }
  pendingConfettiTimers.clear();
  if (confettiLauncher && typeof confettiLauncher.reset === "function") {
    try {
      confettiLauncher.reset();
    } catch {
      // benign-catch: ignore canvas reset errors in headless/jsdom environments
    }
  }
}

/**
 * Fires celebratory confetti while respecting `prefers-reduced-motion` and
 * safely no-oping in headless/canvas-less environments (e.g., jsdom).
 */
export function triggerConfetti(kind: "gem" | "podium"): void {
  registerConfettiStopper(stopConfetti);
  if (isReducedMotion()) return;
  if (typeof window === "undefined" || typeof document === "undefined") return;

  const generation = confettiGeneration;

  const launch = (confettiMod: ConfettiFn): void => {
    if (generation !== confettiGeneration || isReducedMotion()) return;
    try {
      const fire = getConfettiLauncher(confettiMod);
      if (!fire) return;
      if (kind === "gem") {
        void fire({
          particleCount: 45,
          spread: 65,
          origin: { y: 0.62 },
          colors: ["#fbbf24", "#a78bfa", "#38bdf8", "#f472b6"],
        });
      } else {
        void fire({
          particleCount: 95,
          spread: 85,
          origin: { y: 0.58 },
          colors: ["#fbbf24", "#ec4899", "#8b5cf6", "#34d399", "#38bdf8"],
        });
        const timerId = window.setTimeout(() => {
          pendingConfettiTimers.delete(timerId);
          if (generation !== confettiGeneration || isReducedMotion()) return;
          try {
            const delayedFire = getConfettiLauncher(confettiMod);
            if (!delayedFire) return;
            void delayedFire({
              particleCount: 55,
              angle: 60,
              spread: 55,
              origin: { x: 0.1, y: 0.68 },
            });
            void delayedFire({
              particleCount: 55,
              angle: 120,
              spread: 55,
              origin: { x: 0.9, y: 0.68 },
            });
          } catch {
            // benign-catch: ignore canvas errors in headless browsers
          }
        }, 260);
        pendingConfettiTimers.add(timerId);
      }
    } catch {
      // benign-catch: ignore canvas errors in jsdom
    }
  };

  if (cachedConfetti) {
    launch(cachedConfetti);
    return;
  }

  void loadConfetti()
    .then((confettiMod) => {
      launch(confettiMod);
    })
    .catch(() => {
      // benign-catch: gracefully no-op if canvas-confetti fails to load on a flaky network
    });
}
