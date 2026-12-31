// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("canvas-confetti", () => ({
  default: Object.assign(vi.fn(), { reset: vi.fn() }),
}));

vi.mock("qrcode", () => ({
  default: {
    toCanvas: vi.fn(async () => undefined),
    toDataURL: vi.fn(async () => "data:image/png;base64,"),
  },
}));

import { getConstraintById } from "@/engine/constraints";
import { createRoomState } from "@/engine/room";
import { setLocale, t } from "@/i18n";
import {
  buildRulePresetUrl,
  loadRulePresets,
  MAX_SAVED_RULE_PRESETS_PER_COUNTRY,
  type SavedRulePreset,
  saveRulePreset,
} from "@/network/rulePresets";
import type { RoomState } from "@/types";
import { getActiveAnnouncerElement } from "./announcer";
import { mountNamesisApp } from "./app";
import { createImportedPresetBanner } from "./components/importedPresetBanner";
import { importedPresetBannerLoader } from "./loaders/componentLoaders";
import { createLobbyScreen } from "./screens/lobby";
import type { ToastOptions } from "./shell/toastController";

function makeCustomHostRoom(
  country: "IL" | "US" = "US",
  ruleIds: RoomState["settings"]["customConstraintPool"] = ["starts_a", "ends_a", "unisex"],
): RoomState {
  return createRoomState("TEST1", {
    country,
    constraintMode: "custom",
    customConstraintPool: [...ruleIds],
    hostPlays: true,
  });
}

describe("Rule presets UX flows (Home banner, broken links, Lobby conflict & undo)", () => {
  let root: HTMLDivElement;

  beforeEach(async () => {
    window.localStorage.clear();
    window.sessionStorage.clear();
    window.history.replaceState({}, "", "/");
    await setLocale("en");
    root = document.createElement("div");
    document.body.replaceChildren(root);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    window.history.replaceState({}, "", "/");
    window.localStorage.clear();
    window.sessionStorage.clear();
    await setLocale("he");
    document.body.replaceChildren();
  });

  it("renders inline localized rule preview chips with expand/collapse toggle on Home imported preset banner (EN & HE)", async () => {
    const usRules = ["starts_a", "starts_j", "short_4", "ends_a", "unisex", "ends_y"] as const;

    const usBanner = createImportedPresetBanner({
      preset: { country: "US", ruleIds: [...usRules], name: "Chaos Night" },
      onHost: vi.fn(),
      onDismiss: vi.fn(),
    });
    root.appendChild(usBanner);

    const listEl = usBanner.querySelector<HTMLUListElement>("#home-imported-preset-rules");
    expect(listEl).not.toBeNull();
    // Collapsed shows first 4 rules
    expect(listEl?.querySelectorAll("li")).toHaveLength(4);
    expect(listEl?.textContent).toContain(getConstraintById("starts_a", "US", "en").label);
    expect(listEl?.textContent).not.toContain(getConstraintById("ends_y", "US", "en").label);

    const toggleBtn = usBanner.querySelector<HTMLButtonElement>(
      "#btn-toggle-imported-preset-rules",
    )!;
    expect(toggleBtn).not.toBeNull();
    expect(toggleBtn.getAttribute("aria-expanded")).toBe("false");
    expect(toggleBtn.textContent).toBe(t("home.importedPreset.showMoreRules", { count: 2 }));

    // Expand shows all 6 rules
    toggleBtn.click();
    expect(toggleBtn.getAttribute("aria-expanded")).toBe("true");
    expect(listEl?.querySelectorAll("li")).toHaveLength(6);
    expect(listEl?.textContent).toContain(getConstraintById("ends_y", "US", "en").label);
    expect(toggleBtn.textContent).toBe(t("home.importedPreset.showFewerRules"));

    // Hebrew RTL pack renders localized IL labels
    await setLocale("he");
    const ilBanner = createImportedPresetBanner({
      preset: { country: "IL", ruleIds: ["starts_alef", "unisex"] },
      onHost: vi.fn(),
      onDismiss: vi.fn(),
    });
    expect(ilBanner.getAttribute("dir")).toBe("rtl");
    const ilList = ilBanner.querySelector<HTMLUListElement>("#home-imported-preset-rules");
    expect(ilList?.querySelectorAll("li")).toHaveLength(2);
    expect(ilList?.textContent).toContain(getConstraintById("starts_alef", "IL", "he").label);
    // <= 4 rules has no toggle button
    expect(ilBanner.querySelector("#btn-toggle-imported-preset-rules")).toBeNull();
  });

  it("auto-suffixes two unnamed shared preset saves and keeps Save enabled on storage_failed", () => {
    const onSave1 = vi.fn();
    const banner1 = createImportedPresetBanner({
      preset: { country: "US", ruleIds: ["starts_a", "ends_a"] },
      onHost: vi.fn(),
      onSaveResult: onSave1,
      onDismiss: vi.fn(),
    });
    banner1.querySelector<HTMLButtonElement>("#btn-save-imported-preset")!.click();
    expect(onSave1).toHaveBeenCalledWith(
      true,
      t("home.importedPreset.savedToast", { name: t("home.importedPreset.defaultName") }),
    );

    const onSave2 = vi.fn();
    const banner2 = createImportedPresetBanner({
      preset: { country: "US", ruleIds: ["unisex", "ends_y"] },
      onHost: vi.fn(),
      onSaveResult: onSave2,
      onDismiss: vi.fn(),
    });
    banner2.querySelector<HTMLButtonElement>("#btn-save-imported-preset")!.click();
    const expectedSecondName = `${t("home.importedPreset.defaultName")} (2)`;
    expect(onSave2).toHaveBeenCalledWith(
      true,
      t("home.importedPreset.savedToast", { name: expectedSecondName }),
    );
    expect(loadRulePresets("US")).toHaveLength(2);

    // Storage failure keeps Save button enabled and passes localized error toast
    const setItemSpy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw Object.assign(new Error("QuotaExceededError"), { name: "QuotaExceededError" });
    });
    const onSaveFail = vi.fn();
    const banner3 = createImportedPresetBanner({
      preset: { country: "US", ruleIds: ["starts_j"], name: "Blocked Pack" },
      onHost: vi.fn(),
      onSaveResult: onSaveFail,
      onDismiss: vi.fn(),
    });
    const saveBtn3 = banner3.querySelector<HTMLButtonElement>("#btn-save-imported-preset")!;
    saveBtn3.click();

    expect(saveBtn3.disabled).toBe(false);
    expect(saveBtn3.dataset.presetSaved).toBe("false");
    expect(onSaveFail).toHaveBeenCalledWith(false, t("home.importedPreset.storageErrorToast"));
    setItemSpy.mockRestore();
  });

  it("clears broken ?preset= query string and shows localized error toast, and shows toast on chunk load rejection", async () => {
    // 1. Broken preset query (sync cached loader path)
    window.history.replaceState({}, "", "/?preset=zzzz&c=US");
    const disposeInvalid = mountNamesisApp(root);
    try {
      expect(window.location.search).toBe("");
      expect(root.querySelector("#home-imported-preset-banner")).toBeNull();
      const toastEl = document.body.querySelector<HTMLElement>("#toast-banner");
      expect(toastEl?.textContent).toContain(t("app.presetInvalidLink"));
    } finally {
      disposeInvalid();
    }

    // 2. Chunk load rejection path
    const shareUrl = buildRulePresetUrl("https://namesis.app/", {
      country: "US",
      ruleIds: ["starts_a"],
      name: "Retry Pack",
    })!;
    window.history.replaceState({}, "", `/${new URL(shareUrl).search}`);
    const getSpy = vi.spyOn(importedPresetBannerLoader, "get").mockReturnValue(null);
    const loadSpy = vi
      .spyOn(importedPresetBannerLoader, "load")
      .mockRejectedValueOnce(new Error("Chunk failed"));

    const disposeLoadErr = mountNamesisApp(root);
    try {
      await vi.waitFor(() => {
        const toastEl = document.body.querySelector<HTMLElement>("#toast-banner");
        expect(toastEl?.textContent).toContain(t("app.presetLoadErr"));
      });
    } finally {
      disposeLoadErr();
      getSpy.mockRestore();
      loadSpy.mockRestore();
    }
  });

  it("prompts inline in Lobby for name collisions (replace vs copy) and reports storage errors without false confirmation", () => {
    const first = saveRulePreset({
      name: "Friday Mix",
      country: "US",
      ruleIds: ["starts_a"],
    });
    expect(first.saved).not.toBeNull();

    const onNotify = vi.fn();
    const room = makeCustomHostRoom("US", ["ends_a", "unisex"]);
    const lobby = createLobbyScreen(
      room,
      "host",
      "host_1",
      "ready",
      "https://namesis.app/",
      "Host",
      {
        onUpdateSettings: vi.fn(),
        onToggleHostPlays: vi.fn(),
        onHostNicknameChange: vi.fn(),
        onAddBot: vi.fn(),
        onKickPlayer: vi.fn(),
        onStartGame: vi.fn(),
        onNotify,
      },
      { soloMode: true },
    );
    root.appendChild(lobby.element);

    const nameInput = lobby.element.querySelector<HTMLInputElement>("#inp-custom-preset-name")!;
    const saveBtn = lobby.element.querySelector<HTMLButtonElement>("#btn-save-custom-preset")!;
    const feedbackEl = lobby.element.querySelector<HTMLElement>("#custom-preset-feedback")!;

    // Trigger duplicate name collision
    nameInput.value = "Friday Mix";
    saveBtn.click();

    expect(feedbackEl.hidden).toBe(false);
    expect(feedbackEl.dataset.presetConflict).toBe("true");
    expect(feedbackEl.querySelector("#btn-custom-preset-replace")).not.toBeNull();
    expect(feedbackEl.querySelector("#btn-custom-preset-save-copy")).not.toBeNull();
    expect(onNotify).not.toHaveBeenCalled();
    // Storage still untouched
    expect(loadRulePresets("US")).toHaveLength(1);
    expect(loadRulePresets("US")[0]?.ruleIds).toEqual(["starts_a"]);

    // Click "Save as copy" -> creates Friday Mix (2)
    feedbackEl.querySelector<HTMLButtonElement>("#btn-custom-preset-save-copy")!.click();
    expect(loadRulePresets("US")).toHaveLength(2);
    expect(loadRulePresets("US").map((p) => p.name)).toContain("Friday Mix (2)");

    // Trigger collision again and click "Replace existing" -> updates Friday Mix in place
    nameInput.value = "Friday Mix";
    saveBtn.click();
    feedbackEl.querySelector<HTMLButtonElement>("#btn-custom-preset-replace")!.click();
    const afterReplace = loadRulePresets("US");
    expect(afterReplace).toHaveLength(2);
    const replaced = afterReplace.find((p) => p.name === "Friday Mix");
    expect(replaced?.id).toBe(first.saved!.id);
    expect(replaced?.ruleIds).toEqual(["ends_a", "unisex"]);

    // Storage failure shows storage error and does not call onNotify with success
    onNotify.mockClear();
    const setItemSpy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("QuotaExceededError");
    });
    nameInput.value = "New Pack";
    saveBtn.click();
    expect(feedbackEl.hidden).toBe(false);
    expect(feedbackEl.textContent).toBe(t("lobby.custom.storageError"));
    expect(onNotify).not.toHaveBeenCalled();
    setItemSpy.mockRestore();

    lobby.dispose?.();
  });

  it("shows an Undo action toast when deleting a Lobby preset and restores its original ID and name", () => {
    const seeded = saveRulePreset({
      name: "Keep Pack",
      country: "US",
      ruleIds: ["starts_a", "unisex"],
    });
    const original: SavedRulePreset = seeded.saved!;

    const notifications: Array<{ message: string; options?: ToastOptions }> = [];
    const onNotify = vi.fn((message: string, options?: ToastOptions) => {
      notifications.push({ message, options });
    });

    const room = makeCustomHostRoom("US", ["starts_a", "unisex"]);
    const lobby = createLobbyScreen(
      room,
      "host",
      "host_1",
      "ready",
      "https://namesis.app/",
      "Host",
      {
        onUpdateSettings: vi.fn(),
        onToggleHostPlays: vi.fn(),
        onHostNicknameChange: vi.fn(),
        onAddBot: vi.fn(),
        onKickPlayer: vi.fn(),
        onStartGame: vi.fn(),
        onNotify,
      },
      { soloMode: true },
    );
    root.appendChild(lobby.element);

    // 1. If storage removal fails, chip must remain intact
    const removeSpy = vi.spyOn(Storage.prototype, "removeItem").mockImplementation(() => {
      throw new Error("SecurityError");
    });
    lobby.element
      .querySelector<HTMLButtonElement>(`button[data-preset-delete-id="${original.id}"]`)!
      .click();
    expect(lobby.element.querySelector(`[data-preset-chip-id="${original.id}"]`)).not.toBeNull();
    expect(loadRulePresets("US")).toHaveLength(1);
    removeSpy.mockRestore();

    // 2. Normal delete removes chip and emits Undo action toast
    notifications.length = 0;
    lobby.element
      .querySelector<HTMLButtonElement>(`button[data-preset-delete-id="${original.id}"]`)!
      .click();
    expect(lobby.element.querySelector(`[data-preset-chip-id="${original.id}"]`)).toBeNull();
    expect(loadRulePresets("US")).toHaveLength(0);

    const undoToast = notifications.find((n) => n.options?.action);
    expect(undoToast).toBeDefined();
    expect(undoToast?.message).toBe(t("lobby.custom.deletedToast", { name: original.name }));
    expect(undoToast?.options?.action?.label).toBe(t("lobby.custom.undoDeleteBtn"));

    // 3. Clicking Undo restores preset with original ID and name
    undoToast!.options!.action!.onClick();
    const restoredPresets = loadRulePresets("US");
    expect(restoredPresets).toHaveLength(1);
    expect(restoredPresets[0]?.id).toBe(original.id);
    expect(restoredPresets[0]?.name).toBe(original.name);
    expect(restoredPresets[0]?.ruleIds).toEqual(original.ruleIds);
    expect(lobby.element.querySelector(`[data-preset-chip-id="${original.id}"]`)).not.toBeNull();

    lobby.dispose?.();
  });

  it("contains no HTML jargon in lobby.custom.invalidNameError in both English and Hebrew", async () => {
    await setLocale("en");
    expect(t("lobby.custom.invalidNameError")).not.toMatch(/html/i);

    await setLocale("he");
    expect(t("lobby.custom.invalidNameError")).not.toMatch(/html/i);
  });

  it("uses singular and plural copy for 1-rule vs multi-rule custom preset save toasts and apply SR announcements in EN and HE", async () => {
    const cases: ReadonlyArray<{
      locale: "en" | "he";
      oneName: string;
      manyName: string;
      savedOne: string;
      savedMany: string;
      appliedOne: string;
      appliedMany: string;
    }> = [
      {
        locale: "en",
        oneName: "Solo Rule",
        manyName: "Double Mix",
        savedOne: 'Saved preset "Solo Rule" (1 rule)',
        savedMany: 'Saved preset "Double Mix" (2 rules)',
        appliedOne: 'Loaded preset "Solo Rule" (1 rule)',
        appliedMany: 'Loaded preset "Double Mix" (2 rules)',
      },
      {
        locale: "he",
        oneName: "חוק בודד",
        manyName: "שני חוקים",
        savedOne: 'הפריסט "חוק בודד" נשמר (חוק אחד)',
        savedMany: 'הפריסט "שני חוקים" נשמר (2 חוקים)',
        appliedOne: 'נטען הפריסט "חוק בודד" (חוק אחד)',
        appliedMany: 'נטען הפריסט "שני חוקים" (2 חוקים)',
      },
    ];

    for (const c of cases) {
      window.localStorage.clear();
      await setLocale(c.locale);

      const onNotify = vi.fn();
      const oneRuleRoom = makeCustomHostRoom("US", ["starts_a"]);
      const lobby = createLobbyScreen(
        oneRuleRoom,
        "host",
        "host_1",
        "ready",
        "https://namesis.app/",
        "Host",
        {
          onUpdateSettings: vi.fn(),
          onToggleHostPlays: vi.fn(),
          onHostNicknameChange: vi.fn(),
          onAddBot: vi.fn(),
          onKickPlayer: vi.fn(),
          onStartGame: vi.fn(),
          onNotify,
        },
        { soloMode: true },
      );
      root.replaceChildren(lobby.element);

      const nameInput = lobby.element.querySelector<HTMLInputElement>("#inp-custom-preset-name")!;
      const saveBtn = lobby.element.querySelector<HTMLButtonElement>("#btn-save-custom-preset")!;

      // Save 1-rule preset
      nameInput.value = c.oneName;
      saveBtn.click();
      expect(onNotify).toHaveBeenLastCalledWith(c.savedOne);
      expect(getActiveAnnouncerElement()?.textContent).toBe(c.savedOne);

      // Update room to 2 rules and save multi-rule preset
      const twoRuleRoom = makeCustomHostRoom("US", ["starts_a", "unisex"]);
      lobby.patch(twoRuleRoom, "ready");
      nameInput.value = c.manyName;
      saveBtn.click();
      expect(onNotify).toHaveBeenLastCalledWith(c.savedMany);
      expect(getActiveAnnouncerElement()?.textContent).toBe(c.savedMany);

      const savedPresets = loadRulePresets("US");
      const onePreset = savedPresets.find((p) => p.name === c.oneName)!;
      const manyPreset = savedPresets.find((p) => p.name === c.manyName)!;

      // Apply 1-rule preset -> singular SR announcement
      lobby.element
        .querySelector<HTMLButtonElement>(`button[data-preset-apply-id="${onePreset.id}"]`)!
        .click();
      expect(getActiveAnnouncerElement()?.textContent).toBe(c.appliedOne);

      // Apply 2-rule preset -> plural SR announcement
      lobby.element
        .querySelector<HTMLButtonElement>(`button[data-preset-apply-id="${manyPreset.id}"]`)!
        .click();
      expect(getActiveAnnouncerElement()?.textContent).toBe(c.appliedMany);

      lobby.dispose?.();
    }
  });

  it("links #custom-preset-feedback to #inp-custom-preset-name on invalid preset names, returns focus, clears on edit, and isolates non-field errors", async () => {
    const onNotify = vi.fn();
    const room = makeCustomHostRoom("US", ["starts_a", "unisex"]);
    const lobby = createLobbyScreen(
      room,
      "host",
      "host_1",
      "ready",
      "https://namesis.app/",
      "Host",
      {
        onUpdateSettings: vi.fn(),
        onToggleHostPlays: vi.fn(),
        onHostNicknameChange: vi.fn(),
        onAddBot: vi.fn(),
        onKickPlayer: vi.fn(),
        onStartGame: vi.fn(),
        onNotify,
      },
      { soloMode: true },
    );
    root.appendChild(lobby.element);

    const nameInput = lobby.element.querySelector<HTMLInputElement>("#inp-custom-preset-name")!;
    const saveBtn = lobby.element.querySelector<HTMLButtonElement>("#btn-save-custom-preset")!;
    const feedbackEl = lobby.element.querySelector<HTMLElement>("#custom-preset-feedback")!;
    const copyLinkBtn = lobby.element.querySelector<HTMLButtonElement>(
      "#btn-copy-custom-preset-link",
    )!;

    // 1. Empty preset name links error, preserves unrelated aria-describedby token, and focuses input
    nameInput.setAttribute("aria-describedby", "preset-hint");
    saveBtn.focus();
    nameInput.value = "   ";
    saveBtn.click();

    expect(feedbackEl.hidden).toBe(false);
    expect(feedbackEl.textContent).toBe(t("lobby.custom.invalidNameError"));
    expect(nameInput.getAttribute("aria-invalid")).toBe("true");
    expect(nameInput.getAttribute("aria-describedby")).toBe("preset-hint custom-preset-feedback");
    expect(document.activeElement).toBe(nameInput);

    // Editing input clears banner and removes only the error token
    nameInput.value = "A";
    nameInput.dispatchEvent(new Event("input", { bubbles: true }));
    expect(feedbackEl.hidden).toBe(true);
    expect(feedbackEl.textContent).toBe("");
    expect(nameInput.getAttribute("aria-invalid")).toBeNull();
    expect(nameInput.getAttribute("aria-describedby")).toBe("preset-hint");

    // 2. Invalid characters without unrelated tokens -> clears aria-describedby completely on edit
    nameInput.removeAttribute("aria-describedby");
    saveBtn.focus();
    nameInput.value = "<script>";
    saveBtn.click();

    expect(feedbackEl.hidden).toBe(false);
    expect(nameInput.getAttribute("aria-invalid")).toBe("true");
    expect(nameInput.getAttribute("aria-describedby")).toBe("custom-preset-feedback");
    expect(document.activeElement).toBe(nameInput);

    nameInput.value = "Party Mix";
    nameInput.dispatchEvent(new Event("input", { bubbles: true }));
    expect(feedbackEl.hidden).toBe(true);
    expect(nameInput.getAttribute("aria-invalid")).toBeNull();
    expect(nameInput.getAttribute("aria-describedby")).toBeNull();

    // Successful save keeps field error attributes clean
    saveBtn.click();
    expect(feedbackEl.hidden).toBe(true);
    expect(nameInput.getAttribute("aria-invalid")).toBeNull();
    expect(nameInput.getAttribute("aria-describedby")).toBeNull();

    // 3. Collision prompt clears any prior invalid state on the input
    nameInput.value = "";
    saveBtn.click();
    expect(nameInput.getAttribute("aria-invalid")).toBe("true");

    nameInput.value = "Party Mix";
    saveBtn.click();
    expect(feedbackEl.hidden).toBe(false);
    expect(feedbackEl.dataset.presetConflict).toBe("true");
    expect(nameInput.getAttribute("aria-invalid")).toBeNull();
    expect(nameInput.getAttribute("aria-describedby")).toBeNull();

    // 4. Non-field share copy failure displays feedback without marking nameInput invalid
    nameInput.value = "";
    saveBtn.click();
    expect(nameInput.getAttribute("aria-invalid")).toBe("true");

    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: vi.fn().mockRejectedValue(new Error("Clipboard denied")) },
      configurable: true,
    });
    Object.defineProperty(navigator, "share", {
      value: undefined,
      configurable: true,
    });
    const origExecCommand = document.execCommand;
    document.execCommand = vi.fn().mockReturnValue(false);
    try {
      copyLinkBtn.click();
      await vi.waitFor(() => {
        expect(feedbackEl.textContent).toBe(t("lobby.custom.linkCopyError"));
      });
    } finally {
      document.execCommand = origExecCommand;
    }

    expect(feedbackEl.hidden).toBe(false);
    expect(nameInput.getAttribute("aria-invalid")).toBeNull();
    expect(nameInput.getAttribute("aria-describedby")).toBeNull();

    // 5. Non-field preset limit reached displays feedback without marking nameInput invalid
    for (let i = loadRulePresets("US").length; i < MAX_SAVED_RULE_PRESETS_PER_COUNTRY; i += 1) {
      saveRulePreset({
        name: `Seeded Pack ${i + 1}`,
        country: "US",
        ruleIds: ["starts_a"],
      });
    }
    nameInput.value = "";
    saveBtn.click();
    expect(nameInput.getAttribute("aria-invalid")).toBe("true");

    nameInput.value = "Overflow Pack";
    saveBtn.click();
    expect(feedbackEl.hidden).toBe(false);
    expect(feedbackEl.textContent).toBe(
      t("lobby.custom.limitReachedError", { max: MAX_SAVED_RULE_PRESETS_PER_COUNTRY }),
    );
    expect(nameInput.getAttribute("aria-invalid")).toBeNull();
    expect(nameInput.getAttribute("aria-describedby")).toBeNull();

    lobby.dispose?.();
  });
});
