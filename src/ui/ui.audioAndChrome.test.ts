import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetI18nForTests, setLocale } from "@/i18n";
import { markHowToPlaySeen } from "@/network/storage/preferences";
import { installUiTestLifecycle } from "../../tests/helpers/uiTestHarness";
import { mountNamesisApp } from "./app";

vi.mock("../data/nameInsights", async () => {
  const { createNameInsightsMockModule } = await import("../../tests/helpers/uiTestHarness");
  return createNameInsightsMockModule();
});

vi.mock("@/network/hostTransport", async () => {
  const { createHostTransportMockModule } = await import("../../tests/helpers/uiTestHarness");
  return createHostTransportMockModule();
});

vi.mock("@/network/clientTransport", async () => {
  const { createClientTransportMockModule } = await import("../../tests/helpers/uiTestHarness");
  return createClientTransportMockModule();
});

installUiTestLifecycle();

describe("iOS Safari audio recovery & gesture unlock lifecycle", () => {
  type TestAudioState = AudioContextState | "interrupted";

  class LifecycleMockAudioContext {
    static instances: LifecycleMockAudioContext[] = [];
    static defaultAutoResume = true;
    state: TestAudioState = "suspended";
    currentTime = 0;
    destination = {};
    autoResumeToRunning = LifecycleMockAudioContext.defaultAutoResume;
    stateChangeListeners = new Set<EventListener>();

    addEventListener = vi.fn((type: string, listener: EventListener) => {
      if (type === "statechange") {
        this.stateChangeListeners.add(listener);
      }
    });

    removeEventListener = vi.fn((type: string, listener: EventListener) => {
      if (type === "statechange") {
        this.stateChangeListeners.delete(listener);
      }
    });

    dispatchStateChange(nextState: TestAudioState): void {
      this.state = nextState;
      const ev = new Event("statechange");
      for (const listener of [...this.stateChangeListeners]) {
        listener(ev);
      }
    }

    resume = vi.fn(() => {
      if (this.autoResumeToRunning) {
        this.state = "running";
      }
      return Promise.resolve();
    });

    close = vi.fn(() => {
      this.state = "closed";
      return Promise.resolve();
    });

    createOscillator = vi.fn(() => ({
      type: "sine",
      frequency: { setValueAtTime: vi.fn() },
      connect: vi.fn(),
      start: vi.fn(),
      stop: vi.fn(),
    }));

    createGain = vi.fn(() => ({
      gain: {
        setValueAtTime: vi.fn(),
        linearRampToValueAtTime: vi.fn(),
        exponentialRampToValueAtTime: vi.fn(),
      },
      connect: vi.fn(),
    }));

    constructor() {
      LifecycleMockAudioContext.instances.push(this);
    }
  }

  let root: HTMLElement;
  const originalAudioContext = (globalThis as Record<string, unknown>)["AudioContext"];
  const originalVisibilityDescriptor = Object.getOwnPropertyDescriptor(document, "visibilityState");

  const setDocumentVisibility = (state: DocumentVisibilityState): void => {
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => state,
    });
  };

  beforeEach(() => {
    LifecycleMockAudioContext.instances = [];
    LifecycleMockAudioContext.defaultAutoResume = true;
    window.history.replaceState({}, "", "/");
    localStorage.clear();
    sessionStorage.clear();
    (globalThis as Record<string, unknown>)["AudioContext"] = LifecycleMockAudioContext;
    setDocumentVisibility("visible");
    root = document.createElement("div");
    document.body.appendChild(root);
  });

  afterEach(() => {
    root.remove();
    if (originalAudioContext === undefined) {
      delete (globalThis as Record<string, unknown>)["AudioContext"];
    } else {
      (globalThis as Record<string, unknown>)["AudioContext"] = originalAudioContext;
    }
    if (originalVisibilityDescriptor) {
      Object.defineProperty(document, "visibilityState", originalVisibilityDescriptor);
    } else {
      delete (document as unknown as Record<string, unknown>)["visibilityState"];
    }
    vi.restoreAllMocks();
  });

  it("keeps gesture listeners armed with passive pointerdown/touchstart until running, then disarms", () => {
    const addSpy = vi.spyOn(document, "addEventListener");
    const removeSpy = vi.spyOn(document, "removeEventListener");

    const dispose = mountNamesisApp(root);
    try {
      expect(addSpy).toHaveBeenCalledWith("pointerdown", expect.any(Function), { passive: true });
      expect(addSpy).toHaveBeenCalledWith("touchstart", expect.any(Function), { passive: true });
      expect(addSpy).toHaveBeenCalledWith("click", expect.any(Function));
      expect(addSpy).toHaveBeenCalledWith("keydown", expect.any(Function));
      expect(addSpy).toHaveBeenCalledWith("visibilitychange", expect.any(Function));

      // First gesture: simulate blocked resume (context stays suspended) -> listeners stay armed
      LifecycleMockAudioContext.defaultAutoResume = false;
      document.dispatchEvent(new Event("pointerdown"));
      const ctx = LifecycleMockAudioContext.instances[0]!;
      expect(ctx.resume).toHaveBeenCalledTimes(1);
      expect(ctx.state).toBe("suspended");
      expect(removeSpy).not.toHaveBeenCalledWith("pointerdown", expect.any(Function));

      // Second gesture succeeds -> context reaches running and redundant gesture listeners are removed
      ctx.autoResumeToRunning = true;
      document.dispatchEvent(new Event("touchstart"));
      expect(ctx.resume).toHaveBeenCalledTimes(2);
      expect(ctx.state).toBe("running");

      // Once running, redundant gesture unlock listeners are removed
      expect(removeSpy).toHaveBeenCalledWith("pointerdown", expect.any(Function));
      expect(removeSpy).toHaveBeenCalledWith("touchstart", expect.any(Function));
      expect(removeSpy).toHaveBeenCalledWith("click", expect.any(Function));
      expect(removeSpy).toHaveBeenCalledWith("keydown", expect.any(Function));
    } finally {
      dispose();
    }
  });

  it("re-arms gesture listeners on statechange to interrupted/suspended and resumes on next tap or keydown", () => {
    const dispose = mountNamesisApp(root);
    try {
      // Initial unlock via touchstart
      document.dispatchEvent(new Event("touchstart"));
      const ctx = LifecycleMockAudioContext.instances[0]!;
      expect(ctx.resume).toHaveBeenCalledTimes(1);
      expect(ctx.state).toBe("running");

      // Simulate iOS interruption while audio was running
      ctx.dispatchStateChange("interrupted");

      // Next click re-unlocks the interrupted context
      document.dispatchEvent(new MouseEvent("click"));
      expect(ctx.resume).toHaveBeenCalledTimes(2);
      expect(ctx.state).toBe("running");

      // Simulate suspension -> next keydown re-unlocks
      ctx.dispatchStateChange("suspended");
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
      expect(ctx.resume).toHaveBeenCalledTimes(3);
      expect(ctx.state).toBe("running");
    } finally {
      dispose();
    }
  });

  it("attempts unlock on visibilitychange to visible and re-arms gesture listeners when still not running", () => {
    const dispose = mountNamesisApp(root);
    try {
      document.dispatchEvent(new Event("pointerdown"));
      const ctx = LifecycleMockAudioContext.instances[0]!;
      expect(ctx.resume).toHaveBeenCalledTimes(1);

      // Tab hidden -> visibilitychange does not unlock
      ctx.autoResumeToRunning = false;
      ctx.dispatchStateChange("interrupted");
      setDocumentVisibility("hidden");
      document.dispatchEvent(new Event("visibilitychange"));
      expect(ctx.resume).toHaveBeenCalledTimes(1);

      // Tab returns visible -> attempts unlock; since still interrupted, gesture listeners remain armed
      setDocumentVisibility("visible");
      document.dispatchEvent(new Event("visibilitychange"));
      expect(ctx.resume).toHaveBeenCalledTimes(2);
      expect(ctx.state).toBe("interrupted");

      // Next user gesture succeeds and resumes audio
      ctx.autoResumeToRunning = true;
      document.dispatchEvent(new Event("touchstart"));
      expect(ctx.resume).toHaveBeenCalledTimes(3);
      expect(ctx.state).toBe("running");
    } finally {
      dispose();
    }
  });

  it("detaches all gesture, visibilitychange, and statechange listeners cleanly on dispose()", () => {
    const removeSpy = vi.spyOn(document, "removeEventListener");
    const dispose = mountNamesisApp(root);

    // Trigger context creation while keeping it interrupted so all listeners are armed at dispose time
    document.dispatchEvent(new Event("pointerdown"));
    const ctx = LifecycleMockAudioContext.instances[0]!;
    ctx.dispatchStateChange("interrupted");

    removeSpy.mockClear();
    dispose();

    expect(removeSpy).toHaveBeenCalledWith("pointerdown", expect.any(Function));
    expect(removeSpy).toHaveBeenCalledWith("touchstart", expect.any(Function));
    expect(removeSpy).toHaveBeenCalledWith("click", expect.any(Function));
    expect(removeSpy).toHaveBeenCalledWith("keydown", expect.any(Function));
    expect(removeSpy).toHaveBeenCalledWith("visibilitychange", expect.any(Function));
    expect(ctx.removeEventListener).toHaveBeenCalledWith("statechange", expect.any(Function));
    expect(ctx.stateChangeListeners.size).toBe(0);

    // Post-dispose events do not attempt to resume
    const resumeCallsAtDispose = ctx.resume.mock.calls.length;
    document.dispatchEvent(new Event("pointerdown"));
    document.dispatchEvent(new Event("visibilitychange"));
    expect(ctx.resume).toHaveBeenCalledTimes(resumeCallsAtDispose);
  });
});

describe("topNav fullscreen presentation toggle", () => {
  let root: HTMLElement;
  let origFullscreenEnabledDesc: PropertyDescriptor | undefined;
  let origFullscreenElementDesc: PropertyDescriptor | undefined;
  let origRequestFullscreenDesc: PropertyDescriptor | undefined;
  let origExitFullscreenDesc: PropertyDescriptor | undefined;

  const setFullscreenApi = (options: {
    enabled: boolean;
    fullscreenElement?: Element | null;
    requestFullscreen?: (() => Promise<void>) | undefined;
    exitFullscreen?: (() => Promise<void>) | undefined;
  }) => {
    let currentEl: Element | null = options.fullscreenElement ?? null;
    Object.defineProperty(document, "fullscreenEnabled", {
      configurable: true,
      get: () => options.enabled,
    });
    Object.defineProperty(document, "fullscreenElement", {
      configurable: true,
      get: () => currentEl,
    });
    Object.defineProperty(document.documentElement, "requestFullscreen", {
      configurable: true,
      writable: true,
      value: options.requestFullscreen,
    });
    Object.defineProperty(document, "exitFullscreen", {
      configurable: true,
      writable: true,
      value: options.exitFullscreen,
    });
    return {
      setElement(el: Element | null) {
        currentEl = el;
      },
    };
  };

  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    markHowToPlaySeen();
    history.replaceState({}, "", "/");
    resetI18nForTests();
    root = document.createElement("div");
    root.id = "app";
    document.body.innerHTML = "";
    document.body.append(root);
    origFullscreenEnabledDesc = Object.getOwnPropertyDescriptor(document, "fullscreenEnabled");
    origFullscreenElementDesc = Object.getOwnPropertyDescriptor(document, "fullscreenElement");
    origRequestFullscreenDesc = Object.getOwnPropertyDescriptor(
      document.documentElement,
      "requestFullscreen",
    );
    origExitFullscreenDesc = Object.getOwnPropertyDescriptor(document, "exitFullscreen");
  });

  afterEach(() => {
    if (origFullscreenEnabledDesc) {
      Object.defineProperty(document, "fullscreenEnabled", origFullscreenEnabledDesc);
    } else {
      Reflect.deleteProperty(document, "fullscreenEnabled");
    }
    if (origFullscreenElementDesc) {
      Object.defineProperty(document, "fullscreenElement", origFullscreenElementDesc);
    } else {
      Reflect.deleteProperty(document, "fullscreenElement");
    }
    if (origRequestFullscreenDesc) {
      Object.defineProperty(
        document.documentElement,
        "requestFullscreen",
        origRequestFullscreenDesc,
      );
    } else {
      Reflect.deleteProperty(document.documentElement, "requestFullscreen");
    }
    if (origExitFullscreenDesc) {
      Object.defineProperty(document, "exitFullscreen", origExitFullscreenDesc);
    } else {
      Reflect.deleteProperty(document, "exitFullscreen");
    }
    document.body.innerHTML = "";
    localStorage.clear();
    sessionStorage.clear();
    resetI18nForTests();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("hides #btn-fullscreen and ignores F shortcut when Fullscreen API is unsupported", () => {
    setFullscreenApi({ enabled: false, requestFullscreen: undefined });
    const dispose = mountNamesisApp(root);
    try {
      const btn = root.querySelector<HTMLButtonElement>("#btn-fullscreen")!;
      expect(btn).not.toBeNull();
      expect(btn.hidden).toBe(true);

      const keyEv = new KeyboardEvent("keydown", {
        key: "f",
        code: "KeyF",
        bubbles: true,
        cancelable: true,
      });
      document.dispatchEvent(keyEv);
      expect(keyEv.defaultPrevented).toBe(false);
    } finally {
      dispose();
    }
  });

  it("toggles fullscreen on click with toast feedback, syncs on fullscreenchange, and handles rejections safely", async () => {
    let api!: ReturnType<typeof setFullscreenApi>;
    const requestFullscreen = vi.fn(() => {
      api.setElement(document.documentElement);
      document.dispatchEvent(new Event("fullscreenchange"));
      return Promise.resolve();
    });
    const exitFullscreen = vi.fn(() => {
      api.setElement(null);
      document.dispatchEvent(new Event("fullscreenchange"));
      return Promise.resolve();
    });
    api = setFullscreenApi({
      enabled: true,
      requestFullscreen,
      exitFullscreen,
    });

    const dispose = mountNamesisApp(root);
    try {
      const btn = root.querySelector<HTMLButtonElement>("#btn-fullscreen")!;
      expect(btn.hidden).toBe(false);
      expect(btn.getAttribute("aria-pressed")).toBe("false");
      expect(btn.getAttribute("aria-keyshortcuts")).toBe("F");
      expect(btn.getAttribute("aria-label")).toBe("מסך מלא");
      expect(btn.getAttribute("title")).toBe("מעבר למסך מלא (F)");
      const initialIconHtml = btn.innerHTML;

      // Enter fullscreen via click
      btn.click();
      await Promise.resolve();
      expect(requestFullscreen).toHaveBeenCalledTimes(1);
      expect(btn.getAttribute("aria-pressed")).toBe("true");
      expect(btn.getAttribute("aria-label")).toBe("מסך מלא");
      expect(btn.getAttribute("title")).toBe("יציאה ממסך מלא (F)");
      expect(btn.innerHTML).not.toBe(initialIconHtml);
      expect(root.querySelector("#toast-region")?.textContent ?? "").toContain("מצב מסך מלא הופעל");

      // Exit fullscreen via click
      btn.click();
      await Promise.resolve();
      expect(exitFullscreen).toHaveBeenCalledTimes(1);
      expect(btn.getAttribute("aria-pressed")).toBe("false");
      expect(btn.getAttribute("aria-label")).toBe("מסך מלא");
      expect(btn.getAttribute("title")).toBe("מעבר למסך מלא (F)");
      expect(root.querySelector("#toast-region")?.textContent ?? "").toContain(
        "יציאה ממצב מסך מלא",
      );

      // External fullscreenchange (e.g. Escape key) keeps state synchronized
      api.setElement(document.documentElement);
      document.dispatchEvent(new Event("fullscreenchange"));
      expect(btn.getAttribute("aria-pressed")).toBe("true");
      api.setElement(null);
      document.dispatchEvent(new Event("fullscreenchange"));
      expect(btn.getAttribute("aria-pressed")).toBe("false");

      // Rejection does not cause unhandled rejection and keeps button synced
      requestFullscreen.mockImplementationOnce(() => Promise.reject(new Error("gesture required")));
      btn.click();
      await new Promise((r) => setTimeout(r, 0));
      expect(btn.getAttribute("aria-pressed")).toBe("false");
    } finally {
      dispose();
    }
  });

  it("handles bare F shortcut, respects modifiers/modals/inputs, updates on locale switch, and cleans up on dispose", async () => {
    let api!: ReturnType<typeof setFullscreenApi>;
    const requestFullscreen = vi.fn(() => {
      api.setElement(document.documentElement);
      document.dispatchEvent(new Event("fullscreenchange"));
      return Promise.resolve();
    });
    const exitFullscreen = vi.fn(() => {
      api.setElement(null);
      document.dispatchEvent(new Event("fullscreenchange"));
      return Promise.resolve();
    });
    api = setFullscreenApi({
      enabled: true,
      requestFullscreen,
      exitFullscreen,
    });

    const dispose = mountNamesisApp(root);
    const btn = root.querySelector<HTMLButtonElement>("#btn-fullscreen")!;

    // Modified and repeated KeyF events must NOT toggle fullscreen
    for (const init of [
      { key: "f", code: "KeyF", ctrlKey: true },
      { key: "f", code: "KeyF", altKey: true },
      { key: "f", code: "KeyF", metaKey: true },
      { key: "F", code: "KeyF", shiftKey: true },
      { key: "f", code: "KeyF", repeat: true },
    ]) {
      const ev = new KeyboardEvent("keydown", { ...init, bubbles: true, cancelable: true });
      document.dispatchEvent(ev);
      expect(ev.defaultPrevented).toBe(false);
    }
    expect(requestFullscreen).not.toHaveBeenCalled();

    // Editable input guard blocks F shortcut
    const nickInput = root.querySelector<HTMLInputElement>("#inp-nick")!;
    nickInput.focus();
    const inputEv = new KeyboardEvent("keydown", {
      key: "f",
      code: "KeyF",
      bubbles: true,
      cancelable: true,
    });
    nickInput.dispatchEvent(inputEv);
    expect(inputEv.defaultPrevented).toBe(false);
    expect(requestFullscreen).not.toHaveBeenCalled();

    // Modal guard blocks F shortcut while How-to-Play dialog is open
    root.querySelector<HTMLButtonElement>("#btn-how-to-play")!.click();
    expect(root.querySelector("dialog#modal-how-to-play")).not.toBeNull();
    const modalEv = new KeyboardEvent("keydown", {
      key: "f",
      code: "KeyF",
      bubbles: true,
      cancelable: true,
    });
    document.dispatchEvent(modalEv);
    expect(modalEv.defaultPrevented).toBe(false);
    expect(requestFullscreen).not.toHaveBeenCalled();

    // Close modal -> bare F toggles fullscreen
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    const soloBtn = root.querySelector<HTMLButtonElement>("#btn-solo-quick-play")!;
    soloBtn.focus();
    const toggleEv = new KeyboardEvent("keydown", {
      key: "f",
      code: "KeyF",
      bubbles: true,
      cancelable: true,
    });
    soloBtn.dispatchEvent(toggleEv);
    await Promise.resolve();
    expect(toggleEv.defaultPrevented).toBe(true);
    expect(requestFullscreen).toHaveBeenCalledTimes(1);
    expect(btn.getAttribute("aria-pressed")).toBe("true");

    // Live locale switch updates aria-label & title
    await setLocale("en", { persist: false });
    expect(btn.getAttribute("aria-label")).toBe("Fullscreen");
    expect(btn.getAttribute("title")).toBe("Exit fullscreen (F)");

    // Dispose removes fullscreenchange listener
    const removeSpy = vi.spyOn(document, "removeEventListener");
    dispose();
    expect(removeSpy).toHaveBeenCalledWith("fullscreenchange", expect.any(Function));
  });
});
