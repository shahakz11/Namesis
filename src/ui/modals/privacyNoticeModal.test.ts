import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSoundController } from "@/audio";
import { ensureDeferredEnglishCatalog, ensureDeferredHebrewCatalog, setLocale } from "@/i18n";
import { TELEMETRY_OPT_OUT_STORAGE_KEY } from "@/network/storageKeys";
import {
  __getRumQueueSnapshotForTests,
  __resetRumForTests,
  initRumTelemetry,
} from "@/telemetry/rum";
import { recordChunkLoad } from "@/telemetry/rumState";
import { privacyNoticeModalLoader } from "../loaders/componentLoaders";
import { createPwaInstallController } from "../pwaInstall";
import { createHomeScreen } from "../screens/home";
import { createModalLaunchers } from "../shell/modalLaunchers";
import { openHowToPlayModal } from "./howToPlayModal";
import { openPrivacyNoticeModal } from "./privacyNoticeModal";
import { openStatsBackupModal } from "./statsBackupModal";

async function flushDeferred(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 25));
}

describe("Privacy & Data Notice modal and in-app triggers", () => {
  let root: HTMLDivElement;

  beforeEach(async () => {
    document.body.innerHTML = "";
    root = document.createElement("div");
    document.body.appendChild(root);
    await setLocale("he", { persist: false });
    await ensureDeferredHebrewCatalog();
  });

  afterEach(async () => {
    document.body.innerHTML = "";
    await setLocale("he", { persist: false });
    vi.restoreAllMocks();
  });

  it("renders a lightweight Home footer landmark with a >=44x44px Privacy button in Hebrew and English", async () => {
    const onOpenPrivacyNotice = vi.fn();
    const heHome = createHomeScreen(
      {
        initialRoomCode: "",
        initialNickname: "",
        isDeepLinked: false,
        isJoining: false,
        errorMessage: "",
      },
      {
        onSoloQuickPlay: vi.fn(),
        onCreateHostRoom: vi.fn(),
        onJoinRoom: vi.fn(),
        onClearDeepLink: vi.fn(),
        onOpenPrivacyNotice,
      },
    );
    root.appendChild(heHome.element);

    const footer = root.querySelector<HTMLElement>("footer#home-footer");
    const privacyBtn = root.querySelector<HTMLButtonElement>("#btn-home-privacy");
    expect(footer).not.toBeNull();
    expect(footer?.getAttribute("aria-label")).toBe("פרטיות ונתונים");
    expect(privacyBtn).not.toBeNull();
    expect(privacyBtn?.textContent).toContain("פרטיות ונתונים");
    expect(privacyBtn?.className).toContain("min-h-[44px]");
    expect(privacyBtn?.className).toContain("min-w-[44px]");

    privacyBtn?.click();
    expect(onOpenPrivacyNotice).toHaveBeenCalledTimes(1);

    heHome.dispose?.();
    root.innerHTML = "";

    await setLocale("en", { persist: false });
    const enHome = createHomeScreen(
      {
        initialRoomCode: "",
        initialNickname: "",
        isDeepLinked: false,
        isJoining: false,
        errorMessage: "",
      },
      {
        onSoloQuickPlay: vi.fn(),
        onCreateHostRoom: vi.fn(),
        onJoinRoom: vi.fn(),
        onClearDeepLink: vi.fn(),
        onOpenPrivacyNotice,
      },
    );
    root.appendChild(enHome.element);

    const enFooter = root.querySelector<HTMLElement>("footer#home-footer");
    const enPrivacyBtn = root.querySelector<HTMLButtonElement>("#btn-home-privacy");
    expect(enFooter?.getAttribute("aria-label")).toBe("Privacy & Data");
    expect(enPrivacyBtn?.textContent).toContain("Privacy & Data");
    enHome.dispose?.();
  });

  it("renders secondary Privacy triggers in How to Play and Stats Backup modals", () => {
    const onOpenPrivacyFromHtp = vi.fn();
    const htpHandle = openHowToPlayModal(root, undefined, "IL", {
      onOpenPrivacyNotice: onOpenPrivacyFromHtp,
    });
    const htpPrivacyBtn = htpHandle.element.querySelector<HTMLButtonElement>("#btn-htp-privacy");
    expect(htpPrivacyBtn).not.toBeNull();
    expect(htpPrivacyBtn?.className).toContain("min-h-[44px]");
    htpPrivacyBtn?.click();
    expect(onOpenPrivacyFromHtp).toHaveBeenCalledTimes(1);
    htpHandle.close();

    const onOpenPrivacyFromBackup = vi.fn();
    const backupHandle = openStatsBackupModal(root, {
      onOpenPrivacyNotice: onOpenPrivacyFromBackup,
    });
    const backupPrivacyBtn =
      backupHandle.element.querySelector<HTMLButtonElement>("#btn-backup-privacy");
    expect(backupPrivacyBtn).not.toBeNull();
    expect(backupPrivacyBtn?.className).toContain("min-h-[44px]");
    backupPrivacyBtn?.click();
    expect(onOpenPrivacyFromBackup).toHaveBeenCalledTimes(1);
    backupHandle.close();
  });

  it("renders plain-language scannable cards, collapsed technical details disclosure, localized standalone link, and restores focus on close", async () => {
    const trigger = document.createElement("button");
    trigger.type = "button";
    trigger.textContent = "Trigger";
    root.appendChild(trigger);
    trigger.focus();

    const rawTokens = [
      "/api/telemetry",
      "/api/rum",
      "/api/room",
      "namesis_*",
      "localStorage",
      "sessionStorage",
      "NMS1-",
      "shadow-guess state",
    ];
    const getVisibleTextWithoutDetails = (dialog: HTMLElement): string => {
      const clone = dialog.cloneNode(true) as HTMLElement;
      for (const details of clone.querySelectorAll("details")) {
        details.remove();
      }
      return clone.textContent ?? "";
    };

    const handleHe = openPrivacyNoticeModal(root);
    expect(handleHe.element.id).toBe("modal-privacy-notice");
    expect(handleHe.element.textContent).toContain("פרטיות ונתונים");

    // Default collapsed view omits raw technical tokens and duplicate Hebrew headings
    const visibleHe = getVisibleTextWithoutDetails(handleHe.element);
    for (const token of rawTokens) {
      expect(visibleHe).not.toContain(token);
    }
    const heEraseHeadings = Array.from(handleHe.element.querySelectorAll("h2, h3")).filter(
      (h) => h.textContent?.trim() === "מחיקת נתונים מקומיים",
    );
    expect(heEraseHeadings).toHaveLength(1);

    // Technical details disclosure is collapsed by default and lists technical tokens on demand
    const detailsHe = handleHe.element.querySelector<HTMLDetailsElement>("#privacy-tech-details");
    expect(detailsHe).not.toBeNull();
    expect(detailsHe?.open).toBe(false);
    expect(detailsHe?.querySelector("summary")?.textContent).toContain("פרטים טכניים");
    expect(detailsHe?.textContent).toContain("namesis_*");
    expect(detailsHe?.textContent).toContain("localStorage");
    expect(detailsHe?.textContent).toContain("sessionStorage");
    expect(detailsHe?.textContent).toContain("NMS1-...");
    expect(detailsHe?.textContent).toContain("PeerJS");
    expect(detailsHe?.textContent).toContain("BroadcastChannel");
    expect(detailsHe?.textContent).toContain("/api/room");
    expect(detailsHe?.textContent).toContain("/api/telemetry");
    expect(detailsHe?.textContent).toContain("/api/rum");
    expect(detailsHe?.textContent).toContain("Rubik");
    expect(handleHe.element.textContent).not.toContain("fonts.googleapis.com");
    expect(handleHe.element.textContent).not.toContain("fonts.gstatic.com");

    const standaloneHe = handleHe.element.querySelector<HTMLAnchorElement>(
      "#link-privacy-standalone",
    );
    expect(standaloneHe?.getAttribute("href")).toBe("/privacy");
    expect(standaloneHe?.textContent).not.toContain("(/privacy)");

    handleHe.close();
    expect(document.activeElement).toBe(trigger);

    await setLocale("en", { persist: false });
    await ensureDeferredEnglishCatalog();
    const handleEn = openPrivacyNoticeModal(root);
    expect(handleEn.element.textContent).toContain("Privacy & Data");

    const visibleEn = getVisibleTextWithoutDetails(handleEn.element);
    for (const token of rawTokens) {
      expect(visibleEn).not.toContain(token);
    }

    const detailsEn = handleEn.element.querySelector<HTMLDetailsElement>("#privacy-tech-details");
    expect(detailsEn).not.toBeNull();
    expect(detailsEn?.open).toBe(false);
    expect(detailsEn?.querySelector("summary")?.textContent).toContain("Technical details");
    expect(detailsEn?.textContent).toContain("namesis_*");
    expect(detailsEn?.textContent).toContain("localStorage");
    expect(detailsEn?.textContent).toContain("sessionStorage");
    expect(detailsEn?.textContent).toContain("NMS1-...");
    expect(detailsEn?.textContent).toContain("PeerJS");
    expect(detailsEn?.textContent).toContain("BroadcastChannel");
    expect(detailsEn?.textContent).toContain("/api/room");
    expect(detailsEn?.textContent).toContain("/api/telemetry");
    expect(detailsEn?.textContent).toContain("/api/rum");

    const standaloneEn = handleEn.element.querySelector<HTMLAnchorElement>(
      "#link-privacy-standalone",
    );
    expect(standaloneEn?.getAttribute("href")).toBe("/privacy#en");
    expect(standaloneEn?.textContent).not.toContain("(/privacy)");
    handleEn.close();
  });

  it("documents all 8 countries, in-app diagnostics toggle, DNT/GPC, and in-app erasure in public/privacy/index.html", () => {
    const html = readFileSync(resolve(process.cwd(), "public/privacy/index.html"), "utf8");
    for (const code of ["IL", "US", "GB", "FR", "CA", "IE", "CH", "AT"]) {
      expect(html).toContain(`>${code}<`);
    }
    expect(html).toContain("Do Not Track (DNT)");
    expect(html).toContain("Global Privacy Control (GPC)");
    expect(html).toContain("in-app diagnostics toggle");
    expect(html).toContain("מתג האבחון");
    expect(html).toContain("Erase Local Data");
    expect(html).toContain("מחיקת נתונים מקומיים");
  });

  it("re-renders Privacy modal via reopenForLocale and preserves solo auto-pause from Help modal", async () => {
    const modalRoot = document.createElement("div");
    root.appendChild(modalRoot);

    const sound = createSoundController();
    const pwaInstall = createPwaInstallController();
    let activeLocale: "he" | "en" = "he";
    let soloPaused = false;
    const pauseSoloRoundForModal = vi.fn(() => {
      if (soloPaused) return false;
      soloPaused = true;
      return true;
    });
    const resumeSoloRoundFromModal = vi.fn(() => {
      if (!soloPaused) return false;
      soloPaused = false;
      return true;
    });

    const launchers = createModalLaunchers({
      modalRoot,
      sound,
      pwaInstall,
      publicBaseUrl: "https://namesis.netlify.app",
      isDisposed: () => false,
      showToast: vi.fn(),
      syncToastBottomOffset: vi.fn(),
      getActiveUiLocale: () => activeLocale,
      getActiveCountry: () => "IL",
      getPreferredNickname: () => "",
      setPreferredAvatar: vi.fn(),
      syncHomeScreenIfMounted: vi.fn(),
      isOnHomeScreen: () => false,
      startDailyChallengeSession: vi.fn(),
      getShortcutsContext: () => ({
        showShortcutsBtn: false,
        isHostInRoom: false,
        isMultiplayerHost: false,
        isSoloSession: true,
        isDailyChallenge: false,
      }),
      isFullscreenSupported: () => false,
      isSingleKeyShortcutsEnabled: () => false,
      setSingleKeyShortcutsEnabled: vi.fn(),
      syncHostShortcutsButton: vi.fn(),
      getActiveRoundTimerState: () => ({
        phase: "input",
        isFinalizing: false,
        isPaused: soloPaused,
        remainingMs: 18_000,
        totalDurationMs: 30_000,
        isSoloSession: true,
        isDailyChallenge: false,
        role: "host",
      }),
      pauseSoloRoundForModal,
      resumeSoloRoundFromModal,
    });

    // Open How to Play during active solo round -> auto-pauses solo round
    launchers.openHowToPlayModalForCurrentContext();
    await flushDeferred();
    expect(modalRoot.querySelector("#modal-how-to-play")).not.toBeNull();
    expect(pauseSoloRoundForModal).toHaveBeenCalledTimes(1);
    expect(soloPaused).toBe(true);

    // Click secondary Privacy trigger inside How to Play -> preserves solo pause
    const htpPrivacyBtn = modalRoot.querySelector<HTMLButtonElement>("#btn-htp-privacy");
    expect(htpPrivacyBtn).not.toBeNull();
    htpPrivacyBtn?.click();
    await flushDeferred();

    expect(modalRoot.querySelector("#modal-privacy-notice")).not.toBeNull();
    expect(resumeSoloRoundFromModal).not.toHaveBeenCalled();
    expect(soloPaused).toBe(true);

    // Switch locale while Privacy modal is open -> re-renders in English without resuming solo pause
    activeLocale = "en";
    await setLocale("en", { persist: false });
    await ensureDeferredEnglishCatalog();
    expect(launchers.reopenActiveModalForLocaleIfNeeded()).toBe(true);
    await flushDeferred();

    const reopenedDialog = modalRoot.querySelector<HTMLDialogElement>("#modal-privacy-notice");
    expect(reopenedDialog).not.toBeNull();
    expect(reopenedDialog?.textContent).toContain("Privacy & Data");
    expect(resumeSoloRoundFromModal).not.toHaveBeenCalled();
    expect(soloPaused).toBe(true);

    // Export Backup First from Privacy modal keeps Solo paused and shows paused round timer subbar in Backup modal
    reopenedDialog?.querySelector<HTMLButtonElement>("#btn-privacy-erase-trigger")?.click();
    reopenedDialog?.querySelector<HTMLButtonElement>("#btn-privacy-erase-export-backup")?.click();
    await flushDeferred();

    const backupDialog = modalRoot.querySelector<HTMLDialogElement>("#stats-backup-modal");
    expect(backupDialog).not.toBeNull();
    expect(modalRoot.querySelector("#modal-privacy-notice")).toBeNull();
    expect(resumeSoloRoundFromModal).not.toHaveBeenCalled();
    expect(soloPaused).toBe(true);
    const backupTimerStrip = backupDialog?.querySelector<HTMLElement>("#modal-round-timer-strip");
    expect(backupTimerStrip).not.toBeNull();
    expect(backupTimerStrip?.dataset.timerState).toBe("paused");

    // Closing Backup modal finally resumes the solo round
    backupDialog?.querySelector<HTMLButtonElement>(".namesis-dialog-close-btn")?.click();
    expect(resumeSoloRoundFromModal).toHaveBeenCalledTimes(1);
    expect(soloPaused).toBe(false);

    launchers.dispose();
    pwaInstall.dispose();
  });

  it("shows localized error toast when privacyNoticeModalLoader fails", async () => {
    const modalRoot = document.createElement("div");
    root.appendChild(modalRoot);
    const showToast = vi.fn();
    const sound = createSoundController();
    const pwaInstall = createPwaInstallController();

    vi.spyOn(privacyNoticeModalLoader, "get").mockReturnValue(null);
    vi.spyOn(privacyNoticeModalLoader, "load").mockRejectedValue(new Error("chunk failed"));

    const launchers = createModalLaunchers({
      modalRoot,
      sound,
      pwaInstall,
      publicBaseUrl: "https://namesis.netlify.app",
      isDisposed: () => false,
      showToast,
      syncToastBottomOffset: vi.fn(),
      getActiveUiLocale: () => "he",
      getActiveCountry: () => "IL",
      getPreferredNickname: () => "",
      setPreferredAvatar: vi.fn(),
      syncHomeScreenIfMounted: vi.fn(),
      startDailyChallengeSession: vi.fn(),
      getShortcutsContext: () => ({
        showShortcutsBtn: false,
        isHostInRoom: false,
        isMultiplayerHost: false,
        isSoloSession: false,
        isDailyChallenge: false,
      }),
      isFullscreenSupported: () => false,
      isSingleKeyShortcutsEnabled: () => false,
      setSingleKeyShortcutsEnabled: vi.fn(),
      syncHostShortcutsButton: vi.fn(),
    });

    launchers.openPrivacyNoticeModal();
    await flushDeferred();

    expect(showToast).toHaveBeenCalledWith("שגיאה בטעינת הודעת הפרטיות — נסו שוב");
    launchers.dispose();
    pwaInstall.dispose();
  });

  it("renders accessible telemetry switch, persists opt-out, clears queued RUM buffers, and supports RTL and LTR", async () => {
    localStorage.clear();
    __resetRumForTests();

    const disposeRum = initRumTelemetry({
      allowInTest: true,
      endpoint: "/api/rum",
      sampleRate: 1,
      scheduleIdle: () => () => {},
    });
    recordChunkLoad("privacy-modal", 18, "ok");
    expect(__getRumQueueSnapshotForTests()).toHaveLength(1);

    try {
      // Hebrew RTL default (enabled)
      const handleHe = openPrivacyNoticeModal(root);
      const toggleHe = handleHe.element.querySelector<HTMLButtonElement>("#btn-toggle-telemetry");
      const badgeHe = handleHe.element.querySelector<HTMLElement>(
        "#privacy-telemetry-status-badge",
      );
      expect(toggleHe).not.toBeNull();
      expect(toggleHe?.getAttribute("role")).toBe("switch");
      expect(toggleHe?.getAttribute("aria-checked")).toBe("true");
      expect(toggleHe?.getAttribute("aria-labelledby")).toBe("privacy-telemetry-toggle-label");
      expect(toggleHe?.getAttribute("aria-describedby")).toBe("privacy-telemetry-toggle-desc");
      expect(toggleHe?.className).toContain("min-h-[44px]");
      expect(toggleHe?.className).toContain("min-w-[44px]");
      expect(toggleHe?.querySelector(".namesis-switch-track")?.getAttribute("data-checked")).toBe(
        "true",
      );
      expect(badgeHe?.textContent).toBe("פעיל");

      // Toggle off -> persists opt-out and clears queued RUM buffers immediately
      toggleHe?.click();
      expect(toggleHe?.getAttribute("aria-checked")).toBe("false");
      expect(toggleHe?.querySelector(".namesis-switch-track")?.getAttribute("data-checked")).toBe(
        "false",
      );
      expect(localStorage.getItem(TELEMETRY_OPT_OUT_STORAGE_KEY)).toBe("true");
      expect(badgeHe?.textContent).toBe("כבוי");
      expect(__getRumQueueSnapshotForTests()).toHaveLength(0);
      handleHe.close();

      // Reopen in English LTR -> reflects persisted opted-out state
      await setLocale("en", { persist: false });
      await ensureDeferredEnglishCatalog();
      const handleEn = openPrivacyNoticeModal(root);
      const toggleEn = handleEn.element.querySelector<HTMLButtonElement>("#btn-toggle-telemetry");
      const badgeEn = handleEn.element.querySelector<HTMLElement>(
        "#privacy-telemetry-status-badge",
      );
      expect(toggleEn?.getAttribute("aria-checked")).toBe("false");
      expect(badgeEn?.textContent).toBe("Off");

      // Toggle back on
      toggleEn?.click();
      expect(toggleEn?.getAttribute("aria-checked")).toBe("true");
      expect(localStorage.getItem(TELEMETRY_OPT_OUT_STORAGE_KEY)).toBe("false");
      expect(badgeEn?.textContent).toBe("On");
      handleEn.close();
    } finally {
      disposeRum();
      __resetRumForTests();
      localStorage.clear();
    }
  });

  it("renders read-only browser privacy signal explanation when DNT or GPC is active", async () => {
    const originalGpc = Object.getOwnPropertyDescriptor(navigator, "globalPrivacyControl");
    Object.defineProperty(navigator, "globalPrivacyControl", {
      configurable: true,
      value: true,
    });

    try {
      await setLocale("en", { persist: false });
      await ensureDeferredEnglishCatalog();
      const handleEn = openPrivacyNoticeModal(root);
      const toggleEn = handleEn.element.querySelector<HTMLButtonElement>("#btn-toggle-telemetry");
      const descEn = handleEn.element.querySelector<HTMLElement>("#privacy-telemetry-toggle-desc");
      const badgeEn = handleEn.element.querySelector<HTMLElement>(
        "#privacy-telemetry-status-badge",
      );

      expect(toggleEn?.getAttribute("role")).toBe("switch");
      expect(toggleEn?.getAttribute("aria-checked")).toBe("false");
      expect(toggleEn?.getAttribute("aria-disabled")).toBe("true");
      expect(toggleEn?.disabled).toBe(true);
      expect(badgeEn?.textContent).toContain("Browser privacy signal active");
      expect(descEn?.textContent).toContain("Do Not Track (DNT)");
      expect(descEn?.textContent).toContain("Global Privacy Control (GPC)");

      // Clicking disabled switch must not toggle state or mutate localStorage
      toggleEn?.click();
      expect(toggleEn?.getAttribute("aria-checked")).toBe("false");
      expect(localStorage.getItem(TELEMETRY_OPT_OUT_STORAGE_KEY)).toBeNull();
      handleEn.close();

      await setLocale("he", { persist: false });
      await ensureDeferredHebrewCatalog();
      const handleHe = openPrivacyNoticeModal(root);
      const badgeHe = handleHe.element.querySelector<HTMLElement>(
        "#privacy-telemetry-status-badge",
      );
      const descHe = handleHe.element.querySelector<HTMLElement>("#privacy-telemetry-toggle-desc");
      expect(badgeHe?.textContent).toContain("אות פרטיות דפדפן פעיל");
      expect(descHe?.textContent).toContain("Do Not Track (DNT)");
      handleHe.close();
    } finally {
      if (originalGpc) {
        Object.defineProperty(navigator, "globalPrivacyControl", originalGpc);
      } else {
        delete (navigator as { globalPrivacyControl?: unknown }).globalPrivacyControl;
      }
      localStorage.clear();
    }
  });
});
