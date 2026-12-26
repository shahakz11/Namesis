import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  announce,
  announceAssertive,
  announcePolite,
  getActiveAnnouncerElement,
  mountAnnouncerScope,
} from "./announcer";

describe("shared screen-reader live-region announcer", () => {
  let root: HTMLDivElement;

  beforeEach(() => {
    document.body.innerHTML = "";
    root = document.createElement("div");
    document.body.appendChild(root);
  });

  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("mounts persistent sr-only polite and assertive live regions without moving nodes", () => {
    const unmount = mountAnnouncerScope(root, "root");
    const scopeEl = root.querySelector<HTMLElement>('[data-namesis-announcer-scope="root"]');
    expect(scopeEl).not.toBeNull();
    expect(scopeEl?.classList.contains("sr-only")).toBe(true);

    const politeSlots = Array.from(
      scopeEl?.querySelectorAll<HTMLElement>('[data-namesis-live-region="polite"]') ?? [],
    );
    const assertiveSlots = Array.from(
      scopeEl?.querySelectorAll<HTMLElement>('[data-namesis-live-region="assertive"]') ?? [],
    );

    expect(politeSlots).toHaveLength(2);
    expect(assertiveSlots).toHaveLength(2);

    for (const slot of politeSlots) {
      expect(slot.getAttribute("role")).toBe("status");
      expect(slot.getAttribute("aria-live")).toBe("polite");
      expect(slot.getAttribute("aria-atomic")).toBe("true");
    }
    for (const slot of assertiveSlots) {
      expect(slot.getAttribute("role")).toBe("alert");
      expect(slot.getAttribute("aria-live")).toBe("assertive");
      expect(slot.getAttribute("aria-atomic")).toBe("true");
    }

    announcePolite("הודעה ראשונה");
    const populatedPolite = politeSlots.filter((s) => s.textContent === "הודעה ראשונה");
    expect(populatedPolite).toHaveLength(1);
    expect(scopeEl?.parentElement).toBe(root);

    announceAssertive("שגיאה דחופה");
    const populatedAssertive = assertiveSlots.filter((s) => s.textContent === "שגיאה דחופה");
    expect(populatedAssertive).toHaveLength(1);

    unmount();
    expect(root.querySelector('[data-namesis-announcer-scope="root"]')).toBeNull();
  });

  it("alternates slots so two identical consecutive messages produce two distinct live-region updates", () => {
    const unmount = mountAnnouncerScope(root, "root");
    const politeSlots = Array.from(
      root.querySelectorAll<HTMLElement>('[data-namesis-live-region="polite"]'),
    );
    const assertiveSlots = Array.from(
      root.querySelectorAll<HTMLElement>('[data-namesis-live-region="assertive"]'),
    );

    announcePolite("קוד החדר הועתק!");
    const firstActivePolite = politeSlots.find((s) => s.textContent === "קוד החדר הועתק!");
    expect(firstActivePolite).toBeDefined();

    announcePolite("קוד החדר הועתק!");
    const secondActivePolite = politeSlots.find((s) => s.textContent === "קוד החדר הועתק!");
    expect(secondActivePolite).toBeDefined();
    expect(secondActivePolite).not.toBe(firstActivePolite);
    expect(firstActivePolite?.textContent).toBe("");

    announceAssertive("החיבור אבד");
    const firstActiveAssertive = assertiveSlots.find((s) => s.textContent === "החיבור אבד");
    announceAssertive("החיבור אבד");
    const secondActiveAssertive = assertiveSlots.find((s) => s.textContent === "החיבור אבד");
    expect(secondActiveAssertive).toBeDefined();
    expect(secondActiveAssertive).not.toBe(firstActiveAssertive);
    expect(firstActiveAssertive?.textContent).toBe("");

    unmount();
  });

  it("routes announcements into an active dialog scope while background root is inert and restores on close", () => {
    const unmountRoot = mountAnnouncerScope(root, "root");
    const dialog = document.createElement("dialog");
    dialog.setAttribute("open", "");
    document.body.appendChild(dialog);

    // Simulate modal inertness on background root
    root.setAttribute("inert", "");
    const unmountDialog = mountAnnouncerScope(dialog, "dialog");

    expect(getActiveAnnouncerElement()?.closest("dialog")).toBe(dialog);

    announce("הועתק מתוך מודאל", "polite");
    const dialogPoliteText = Array.from(
      dialog.querySelectorAll<HTMLElement>('[data-namesis-live-region="polite"]'),
    )
      .map((el) => el.textContent)
      .join("");
    const rootPoliteText = Array.from(
      root.querySelectorAll<HTMLElement>('[data-namesis-live-region="polite"]'),
    )
      .map((el) => el.textContent)
      .join("");

    expect(dialogPoliteText).toBe("הועתק מתוך מודאל");
    expect(rootPoliteText).toBe("");

    // Close dialog & remove inert from root
    unmountDialog();
    dialog.remove();
    root.removeAttribute("inert");

    expect(getActiveAnnouncerElement()?.parentElement).toBe(root);
    announcePolite("חזרה למסך הראשי");
    const restoredText = Array.from(
      root.querySelectorAll<HTMLElement>('[data-namesis-live-region="polite"]'),
    )
      .map((el) => el.textContent)
      .join("");
    expect(restoredText).toBe("חזרה למסך הראשי");

    unmountRoot();
  });

  it("ignores empty or whitespace-only messages", () => {
    const unmount = mountAnnouncerScope(root, "root");
    announcePolite("   ");
    announceAssertive("");
    const allTexts = Array.from(
      root.querySelectorAll<HTMLElement>("[data-namesis-live-region]"),
    ).map((el) => el.textContent);
    expect(allTexts.every((t) => t === "")).toBe(true);
    unmount();
  });
});
