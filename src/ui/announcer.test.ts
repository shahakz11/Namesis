import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  announce,
  announceAssertive,
  announcePolite,
  getActiveAnnouncerElement,
  mountAnnouncerScope,
} from "./announcer";
import {
  createReactionOverlay,
  REACTION_ANNOUNCE_THROTTLE_MS,
  REACTION_LABELS,
} from "./components/reactions";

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

  it("routes reaction bursts through the shared polite announcer with burst throttling and coalescing", () => {
    vi.useFakeTimers();
    const origMatchMedia = window.matchMedia;
    let reducedMotion = false;
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: reducedMotion && query.includes("prefers-reduced-motion"),
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));

    const unmount = mountAnnouncerScope(root, "root");
    const getPoliteText = (): string =>
      Array.from(root.querySelectorAll<HTMLElement>('[data-namesis-live-region="polite"]'))
        .map((node) => node.textContent)
        .join("");

    try {
      const overlay = createReactionOverlay();
      root.appendChild(overlay.element);

      // Default motion announces immediately
      overlay.pushBurst({
        playerId: "p1",
        nickname: "יעל",
        avatarEmoji: "🦊",
        avatarColor: "amber",
        emoji: "🔥",
        sentAt: Date.now(),
      });
      expect(getPoliteText()).toBe(`יעל: ${REACTION_LABELS["🔥"]}`);

      // Single queued burst inside throttle window announces individually after window elapses
      overlay.pushBurst({
        playerId: "p2",
        nickname: "עומר",
        avatarEmoji: "🦉",
        avatarColor: "sky",
        emoji: "🤯",
        sentAt: Date.now(),
      });
      expect(getPoliteText()).toBe(`יעל: ${REACTION_LABELS["🔥"]}`);
      vi.advanceTimersByTime(REACTION_ANNOUNCE_THROTTLE_MS);
      expect(getPoliteText()).toBe(`עומר: ${REACTION_LABELS["🤯"]}`);

      // Multiple queued bursts under reduced motion coalesce into one summary
      reducedMotion = true;
      overlay.pushBurst({
        playerId: "p3",
        nickname: "תמר",
        avatarEmoji: "🐙",
        avatarColor: "violet",
        emoji: "😂",
        sentAt: Date.now(),
      });
      overlay.pushBurst({
        playerId: "p4",
        nickname: "איתי",
        avatarEmoji: "🦁",
        avatarColor: "emerald",
        emoji: "💀",
        sentAt: Date.now(),
      });
      expect(getPoliteText()).toBe(`עומר: ${REACTION_LABELS["🤯"]}`);
      vi.advanceTimersByTime(REACTION_ANNOUNCE_THROTTLE_MS);
      expect(getPoliteText()).toBe(`2 תגובות חדשות (איתי: ${REACTION_LABELS["💀"]})`);

      // clear() cancels pending throttled announcements cleanly
      overlay.pushBurst({
        playerId: "p5",
        nickname: "ליאור",
        avatarEmoji: "🦊",
        avatarColor: "orange",
        emoji: "👏",
        sentAt: Date.now(),
      });
      overlay.clear();
      vi.advanceTimersByTime(REACTION_ANNOUNCE_THROTTLE_MS);
      expect(getPoliteText()).toBe(`2 תגובות חדשות (איתי: ${REACTION_LABELS["💀"]})`);

      overlay.dispose();
    } finally {
      unmount();
      window.matchMedia = origMatchMedia;
      vi.useRealTimers();
    }
  });
});
