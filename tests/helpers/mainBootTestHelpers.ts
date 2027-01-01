import { type Mock, vi } from "vitest";
import type { NamesisBootController } from "@/main";
import { __resetErrorReporterForTests } from "@/telemetry/errorReporter";

export interface MainBootTestContext {
  root: HTMLDivElement;
  markMountedSpy: Mock<() => void>;
  showFailureSpy: Mock<() => void>;
}

export function setupMainBootHarness(): MainBootTestContext {
  __resetErrorReporterForTests();
  window.localStorage.clear();
  window.sessionStorage.clear();
  document.documentElement.lang = "";
  document.documentElement.dir = "";
  delete window.__NAMESIS_LOCALE__;
  document.body.innerHTML = "";
  const root = document.createElement("div");
  root.id = "app";
  root.innerHTML = '<div id="namesis-boot-shell">טוען את המשחק...</div>';
  document.body.appendChild(root);

  const markMountedSpy = vi.fn<() => void>();
  const showFailureSpy = vi.fn<() => void>();
  const bootController: NamesisBootController = {
    mounted: false,
    timerId: 123,
    markMounted: markMountedSpy,
    showFailure: showFailureSpy,
  };
  window.__NAMESIS_BOOT__ = bootController;

  return { root, markMountedSpy, showFailureSpy };
}

export function teardownMainBootHarness(cleanup: (() => void) | null): void {
  cleanup?.();
  __resetErrorReporterForTests();
  vi.useRealTimers();
  vi.restoreAllMocks();
  window.localStorage.clear();
  window.sessionStorage.clear();
  document.documentElement.lang = "";
  document.documentElement.dir = "";
  delete window.__NAMESIS_LOCALE__;
  document.body.innerHTML = "";
  delete window.__NAMESIS_BOOT__;
}
