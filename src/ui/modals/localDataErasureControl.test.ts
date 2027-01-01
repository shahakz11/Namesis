import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ensureDeferredEnglishCatalog, ensureDeferredHebrewCatalog, setLocale } from "@/i18n";
import {
  PLAYER_PROFILE_STORAGE_KEY,
  TELEMETRY_OPT_OUT_STORAGE_KEY,
  UI_LANG_STORAGE_KEY,
} from "@/network/storageKeys";
import { loadShadowGuess, saveShadowGuess } from "../shadowGuessStore";
import { openPrivacyNoticeModal } from "./privacyNoticeModal";
import { openStatsBackupModal } from "./statsBackupModal";

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 10));
}

describe("Local Data Erasure two-step confirmation UI controls", () => {
  let root: HTMLDivElement;

  beforeEach(async () => {
    document.body.innerHTML = "";
    root = document.createElement("div");
    document.body.appendChild(root);
    window.localStorage.clear();
    window.sessionStorage.clear();
    await setLocale("en", { persist: false });
    await ensureDeferredEnglishCatalog();
  });

  afterEach(async () => {
    document.body.innerHTML = "";
    window.localStorage.clear();
    window.sessionStorage.clear();
    await setLocale("he", { persist: false });
    vi.restoreAllMocks();
  });

  it("renders two-step erasure flow in Backup & Transfer modal and leaves data untouched on Cancel", () => {
    window.localStorage.setItem(PLAYER_PROFILE_STORAGE_KEY, '{"nickname":"Noam"}');
    window.localStorage.setItem(UI_LANG_STORAGE_KEY, "en");

    const onReload = vi.fn();
    const handle = openStatsBackupModal(root, { onReload });

    const triggerBtn = handle.element.querySelector<HTMLButtonElement>("#btn-backup-erase-trigger");
    const confirmPanel = handle.element.querySelector<HTMLElement>("#backup-erase-confirm-panel");
    const cancelBtn = handle.element.querySelector<HTMLButtonElement>("#btn-backup-erase-cancel");
    const confirmBtn = handle.element.querySelector<HTMLButtonElement>("#btn-backup-erase-confirm");

    expect(triggerBtn).not.toBeNull();
    expect(triggerBtn?.className).toContain("min-h-[44px]");
    expect(confirmPanel?.hidden).toBe(true);

    // Step 1: click trigger -> reveals confirmation panel and focuses Cancel for safety
    triggerBtn?.click();
    expect(confirmPanel?.hidden).toBe(false);
    expect(triggerBtn?.hidden).toBe(true);
    expect(document.activeElement).toBe(cancelBtn);
    expect(confirmBtn?.className).toContain("min-h-[44px]");

    // Cancel -> hides panel, restores focus to trigger, leaves storage untouched
    cancelBtn?.click();
    expect(confirmPanel?.hidden).toBe(true);
    expect(triggerBtn?.hidden).toBe(false);
    expect(document.activeElement).toBe(triggerBtn);
    expect(window.localStorage.getItem(PLAYER_PROFILE_STORAGE_KEY)).toBe('{"nickname":"Noam"}');
    expect(onReload).not.toHaveBeenCalled();

    handle.close();
  });

  it("executes erasure with preserve preferences option and clears shadow guess in Backup & Transfer modal", async () => {
    window.localStorage.setItem(PLAYER_PROFILE_STORAGE_KEY, '{"nickname":"Noam"}');
    window.localStorage.setItem(UI_LANG_STORAGE_KEY, "en");
    window.localStorage.setItem(TELEMETRY_OPT_OUT_STORAGE_KEY, "true");
    saveShadowGuess("ABCD", 1, "Noam");

    const onReload = vi.fn();
    const handle = openStatsBackupModal(root, { onReload });

    handle.element.querySelector<HTMLButtonElement>("#btn-backup-erase-trigger")?.click();
    const preserveCheckbox = handle.element.querySelector<HTMLInputElement>(
      "#backup-erase-preserve-prefs",
    );
    expect(preserveCheckbox?.checked).toBe(false);
    preserveCheckbox!.checked = true;

    handle.element.querySelector<HTMLButtonElement>("#btn-backup-erase-confirm")?.click();
    await flushMicrotasks();

    expect(window.localStorage.getItem(PLAYER_PROFILE_STORAGE_KEY)).toBeNull();
    expect(window.localStorage.getItem(UI_LANG_STORAGE_KEY)).toBe("en");
    expect(window.localStorage.getItem(TELEMETRY_OPT_OUT_STORAGE_KEY)).toBe("true");
    expect(loadShadowGuess("ABCD", 1)).toBeNull();
    expect(onReload).toHaveBeenCalledTimes(1);

    handle.close();
  });

  it("renders two-step erasure flow and Export Backup First shortcut in Privacy & Data modal (EN & HE)", async () => {
    const onOpenBackup = vi.fn();
    const onReload = vi.fn();
    const enHandle = openPrivacyNoticeModal(root, { onOpenBackup, onReload });

    const triggerEn = enHandle.element.querySelector<HTMLButtonElement>(
      "#btn-privacy-erase-trigger",
    );
    expect(triggerEn?.textContent).toContain("Erase Local Data");
    triggerEn?.click();

    const exportBtn = enHandle.element.querySelector<HTMLButtonElement>(
      "#btn-privacy-erase-export-backup",
    );
    expect(exportBtn).not.toBeNull();
    expect(exportBtn?.textContent).toContain("Export Backup First");
    exportBtn?.click();
    expect(onOpenBackup).toHaveBeenCalledTimes(1);

    // Hebrew (RTL) rendering
    await setLocale("he", { persist: false });
    await ensureDeferredHebrewCatalog();
    const heHandle = openPrivacyNoticeModal(root, { onOpenBackup, onReload });
    const triggerHe = heHandle.element.querySelector<HTMLButtonElement>(
      "#btn-privacy-erase-trigger",
    );
    expect(triggerHe?.textContent).toContain("מחיקת נתונים מקומיים");
    triggerHe?.click();

    const confirmPanelHe = heHandle.element.querySelector<HTMLElement>(
      "#privacy-erase-confirm-panel",
    );
    expect(confirmPanelHe?.hidden).toBe(false);
    expect(confirmPanelHe?.textContent).toContain("אישור מחיקת נתונים מקומיים");
    expect(confirmPanelHe?.textContent).toContain("שמירת העדפת שפת ממשק וטלמטריה");
    expect(confirmPanelHe?.textContent).toContain("ניקוי גם של מטמון האופליין");

    // Full wipe (unchecked preserve) + clearCaches checked
    window.localStorage.setItem(PLAYER_PROFILE_STORAGE_KEY, '{"nickname":"נועם"}');
    window.localStorage.setItem(UI_LANG_STORAGE_KEY, "he");
    const clearCachesCheckbox = heHandle.element.querySelector<HTMLInputElement>(
      "#privacy-erase-clear-caches",
    );
    clearCachesCheckbox!.checked = true;

    heHandle.element.querySelector<HTMLButtonElement>("#btn-privacy-erase-confirm")?.click();
    await flushMicrotasks();

    expect(window.localStorage.getItem(PLAYER_PROFILE_STORAGE_KEY)).toBeNull();
    expect(window.localStorage.getItem(UI_LANG_STORAGE_KEY)).toBeNull();
    expect(onReload).toHaveBeenCalledTimes(1);

    heHandle.close();
  });
});
