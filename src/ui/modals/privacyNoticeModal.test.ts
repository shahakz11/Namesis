import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSoundController } from "@/audio";
import { ensureDeferredEnglishCatalog, ensureDeferredHebrewCatalog, setLocale } from "@/i18n";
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

  it("renders accurate 6-country bilingual Privacy & Data Notice modal and restores focus on close", async () => {
    const trigger = document.createElement("button");
    trigger.type = "button";
    trigger.textContent = "Trigger";
    root.appendChild(trigger);
    trigger.focus();

    const handleHe = openPrivacyNoticeModal(root);
    expect(handleHe.element.id).toBe("modal-privacy-notice");
    expect(handleHe.element.textContent).toContain("פרטיות ונתונים");
    expect(handleHe.element.textContent).toContain("namesis_*");
    expect(handleHe.element.textContent).toContain("NMS1-");
    expect(handleHe.element.textContent).toContain("/api/room");
    expect(handleHe.element.textContent).toContain("/api/telemetry");
    expect(handleHe.element.textContent).toContain("/api/rum");
    expect(handleHe.element.textContent).toContain("Google Fonts");
    expect(handleHe.element.textContent).toContain("קנדה");
    expect(handleHe.element.textContent).toContain("אירלנד");
    expect(
      handleHe.element
        .querySelector<HTMLAnchorElement>("#link-privacy-standalone")
        ?.getAttribute("href"),
    ).toBe("/privacy");

    handleHe.close();
    expect(document.activeElement).toBe(trigger);

    await setLocale("en", { persist: false });
    await ensureDeferredEnglishCatalog();
    const handleEn = openPrivacyNoticeModal(root);
    expect(handleEn.element.textContent).toContain("Privacy & Data");
    expect(handleEn.element.textContent).toContain("Canada");
    expect(handleEn.element.textContent).toContain("Ireland");
    expect(handleEn.element.textContent).toContain("namesis_*");
    expect(handleEn.element.textContent).toContain("/api/telemetry");
    expect(handleEn.element.textContent).toContain("/api/rum");
    handleEn.close();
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

    // Closing Privacy modal finally resumes the solo round
    reopenedDialog?.querySelector<HTMLButtonElement>("#btn-privacy-notice-close")?.click();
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
});
