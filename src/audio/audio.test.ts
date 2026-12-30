import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ALL_AUDIO_CUES, AUDIO_MUTE_STORAGE_KEY, createSoundController } from "@/audio";

interface MockOscillator {
  type: OscillatorType;
  frequency: { setValueAtTime: ReturnType<typeof vi.fn> };
  connect: ReturnType<typeof vi.fn>;
  start: ReturnType<typeof vi.fn>;
  stop: ReturnType<typeof vi.fn>;
}

interface MockGain {
  gain: {
    setValueAtTime: ReturnType<typeof vi.fn>;
    linearRampToValueAtTime: ReturnType<typeof vi.fn>;
    exponentialRampToValueAtTime: ReturnType<typeof vi.fn>;
  };
  connect: ReturnType<typeof vi.fn>;
}

type MockAudioState = AudioContextState | "interrupted";

class MockAudioContext {
  static instances: MockAudioContext[] = [];
  state: MockAudioState = "suspended";
  currentTime = 1.5;
  destination = {};
  oscillators: MockOscillator[] = [];
  gains: MockGain[] = [];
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

  dispatchStateChange(nextState?: MockAudioState): void {
    if (nextState !== undefined) {
      this.state = nextState;
    }
    const ev = new Event("statechange");
    for (const listener of [...this.stateChangeListeners]) {
      listener(ev);
    }
  }

  resume = vi.fn(() => {
    this.state = "running";
    return Promise.resolve();
  });

  close = vi.fn(() => {
    this.state = "closed";
    return Promise.resolve();
  });

  createOscillator = vi.fn(() => {
    const osc: MockOscillator = {
      type: "sine",
      frequency: { setValueAtTime: vi.fn() },
      connect: vi.fn(),
      start: vi.fn(),
      stop: vi.fn(),
    };
    this.oscillators.push(osc);
    return osc;
  });

  createGain = vi.fn(() => {
    const g: MockGain = {
      gain: {
        setValueAtTime: vi.fn(),
        linearRampToValueAtTime: vi.fn(),
        exponentialRampToValueAtTime: vi.fn(),
      },
      connect: vi.fn(),
    };
    this.gains.push(g);
    return g;
  });

  constructor() {
    MockAudioContext.instances.push(this);
  }
}

const originalAudioContext = (globalThis as Record<string, unknown>)["AudioContext"];
const originalWebkitAudioContext = (globalThis as Record<string, unknown>)["webkitAudioContext"];

describe("SoundController (Web Audio synthesizer)", () => {
  beforeEach(() => {
    MockAudioContext.instances = [];
    localStorage.clear();
    (globalThis as Record<string, unknown>)["AudioContext"] = MockAudioContext;
    delete (globalThis as Record<string, unknown>)["webkitAudioContext"];
  });

  afterEach(() => {
    if (originalAudioContext === undefined) {
      delete (globalThis as Record<string, unknown>)["AudioContext"];
    } else {
      (globalThis as Record<string, unknown>)["AudioContext"] = originalAudioContext;
    }
    if (originalWebkitAudioContext === undefined) {
      delete (globalThis as Record<string, unknown>)["webkitAudioContext"];
    } else {
      (globalThis as Record<string, unknown>)["webkitAudioContext"] = originalWebkitAudioContext;
    }
    vi.restoreAllMocks();
  });

  it("persists and restores mute state via localStorage", () => {
    const ctrl1 = createSoundController();
    expect(ctrl1.isMuted()).toBe(false);

    ctrl1.setMuted(true);
    expect(ctrl1.isMuted()).toBe(true);
    expect(localStorage.getItem(AUDIO_MUTE_STORAGE_KEY)).toBe("true");

    const ctrl2 = createSoundController();
    expect(ctrl2.isMuted()).toBe(true);

    expect(ctrl2.toggleMuted()).toBe(false);
    expect(localStorage.getItem(AUDIO_MUTE_STORAGE_KEY)).toBe("false");

    ctrl1.dispose();
    ctrl2.dispose();
  });

  it("lazily creates and resumes suspended AudioContext on unlock()", () => {
    const ctrl = createSoundController();
    expect(MockAudioContext.instances).toHaveLength(0);

    ctrl.unlock();
    expect(MockAudioContext.instances).toHaveLength(1);
    const ctx = MockAudioContext.instances[0]!;
    expect(ctx.resume).toHaveBeenCalledTimes(1);
    expect(ctx.state).toBe("running");

    // Calling unlock again when already running does not create a second context or re-resume
    ctrl.unlock();
    expect(MockAudioContext.instances).toHaveLength(1);
    expect(ctx.resume).toHaveBeenCalledTimes(1);

    ctrl.dispose();
  });

  it("synthesizes all 9 cues cleanly with smooth gain envelopes", () => {
    const ctrl = createSoundController();
    ctrl.unlock();
    const ctx = MockAudioContext.instances[0]!;

    for (const cue of ALL_AUDIO_CUES) {
      const beforeCount = ctx.oscillators.length;
      expect(() => ctrl.play(cue)).not.toThrow();
      expect(ctx.oscillators.length).toBeGreaterThan(beforeCount);
    }

    // Verify smooth envelope applied to every generated gain node
    for (const g of ctx.gains) {
      expect(g.gain.setValueAtTime).toHaveBeenCalled();
      expect(g.gain.linearRampToValueAtTime).toHaveBeenCalled();
      expect(g.gain.exponentialRampToValueAtTime).toHaveBeenCalled();
      expect(g.connect).toHaveBeenCalledWith(ctx.destination);
    }

    // Verify reveal_step shifts pitch upward with stepIndex and clamps high values safely
    const beforeStep = ctx.oscillators.length;
    ctrl.play("reveal_step", { stepIndex: 0 });
    ctrl.play("reveal_step", { stepIndex: 3 });
    ctrl.play("reveal_step", { stepIndex: 99 });

    const f0 = ctx.oscillators[beforeStep]!.frequency.setValueAtTime.mock.calls[0]![0] as number;
    const f3 = ctx.oscillators[beforeStep + 1]!.frequency.setValueAtTime.mock
      .calls[0]![0] as number;
    const fMax = ctx.oscillators[beforeStep + 2]!.frequency.setValueAtTime.mock
      .calls[0]![0] as number;
    expect(f0).toBe(440);
    expect(f3).toBe(440 + 3 * 45);
    expect(fMax).toBe(440 + 12 * 45);

    ctrl.dispose();
  });

  it("does not emit notes or instantiate AudioContext while muted", () => {
    const ctrl = createSoundController();
    ctrl.setMuted(true);

    for (const cue of ALL_AUDIO_CUES) {
      ctrl.play(cue);
    }
    expect(MockAudioContext.instances).toHaveLength(0);
    ctrl.dispose();
  });

  it("degrades gracefully without throwing when Web Audio API is unavailable", () => {
    delete (globalThis as Record<string, unknown>)["AudioContext"];

    const ctrl = createSoundController();
    expect(() => ctrl.unlock()).not.toThrow();
    for (const cue of ALL_AUDIO_CUES) {
      expect(() => ctrl.play(cue)).not.toThrow();
    }
    expect(() => ctrl.dispose()).not.toThrow();
  });

  it("closes AudioContext on dispose() and ignores subsequent play/unlock calls", () => {
    const ctrl = createSoundController();
    ctrl.play("join");
    const ctx = MockAudioContext.instances[0]!;
    const oscCountBeforeDispose = ctx.oscillators.length;

    ctrl.dispose();
    expect(ctx.close).toHaveBeenCalledTimes(1);
    expect(ctx.state).toBe("closed");

    // Subsequent calls are clean no-ops
    ctrl.unlock();
    ctrl.play("podium_fanfare");
    expect(MockAudioContext.instances).toHaveLength(1);
    expect(ctx.oscillators.length).toBe(oscCountBeforeDispose);

    // Double dispose is safe
    expect(() => ctrl.dispose()).not.toThrow();
  });

  it("handles localStorage errors safely (e.g. private browsing mode)", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("SecurityError");
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("QuotaExceededError");
    });

    const ctrl = createSoundController();
    expect(ctrl.isMuted()).toBe(false);
    expect(() => ctrl.setMuted(true)).not.toThrow();
    expect(ctrl.isMuted()).toBe(true);
    expect(() => ctrl.toggleMuted()).not.toThrow();
    expect(ctrl.isMuted()).toBe(false);
    ctrl.dispose();
  });

  it("resumes an interrupted AudioContext on unlock() and play()", () => {
    const ctrl = createSoundController();
    ctrl.unlock();
    const ctx = MockAudioContext.instances[0]!;
    expect(ctx.resume).toHaveBeenCalledTimes(1);
    expect(ctrl.getState()).toBe("running");

    // Simulate iOS Safari interruption -> recover via unlock()
    ctx.dispatchStateChange("interrupted");
    expect(ctrl.getState()).toBe("interrupted");
    ctrl.unlock();
    expect(ctx.resume).toHaveBeenCalledTimes(2);
    expect(ctrl.getState()).toBe("running");

    // Simulate second iOS Safari interruption -> recover via play()
    ctx.dispatchStateChange("interrupted");
    const oscBefore = ctx.oscillators.length;
    ctrl.play("join");
    expect(ctx.resume).toHaveBeenCalledTimes(3);
    expect(ctrl.getState()).toBe("running");
    expect(ctx.oscillators.length).toBeGreaterThan(oscBefore);

    ctrl.dispose();
  });

  it("falls back to webkitAudioContext when AudioContext is unavailable and plays all 9 cues", () => {
    delete (globalThis as Record<string, unknown>)["AudioContext"];
    (globalThis as Record<string, unknown>)["webkitAudioContext"] = MockAudioContext;

    const ctrl = createSoundController();
    ctrl.unlock();
    expect(MockAudioContext.instances).toHaveLength(1);
    const ctx = MockAudioContext.instances[0]!;
    expect(ctx.resume).toHaveBeenCalledTimes(1);
    expect(ctrl.getState()).toBe("running");

    for (const cue of ALL_AUDIO_CUES) {
      const beforeCount = ctx.oscillators.length;
      expect(() => ctrl.play(cue)).not.toThrow();
      expect(ctx.oscillators.length).toBeGreaterThan(beforeCount);
    }

    ctrl.dispose();
  });

  it("notifies onStateChange subscribers on statechange events and detaches listener on dispose()", () => {
    const ctrl = createSoundController();
    expect(ctrl.getState()).toBe("uninitialized");

    const seen: string[] = [];
    const unsubscribe = ctrl.onStateChange((state) => {
      seen.push(state);
    });

    ctrl.unlock();
    const ctx = MockAudioContext.instances[0]!;
    expect(ctx.addEventListener).toHaveBeenCalledWith("statechange", expect.any(Function));
    expect(seen).toEqual(["running"]);

    ctx.dispatchStateChange("interrupted");
    expect(seen).toEqual(["running", "interrupted"]);

    ctx.dispatchStateChange("suspended");
    expect(seen).toEqual(["running", "interrupted", "suspended"]);

    unsubscribe();
    ctx.dispatchStateChange("running");
    expect(seen).toEqual(["running", "interrupted", "suspended"]);

    ctrl.dispose();
    expect(ctx.removeEventListener).toHaveBeenCalledWith("statechange", expect.any(Function));
    expect(ctx.stateChangeListeners.size).toBe(0);
  });

  it("handles resume() errors and throwing statechange subscribers gracefully", () => {
    const ctrl = createSoundController();
    ctrl.onStateChange(() => {
      throw new Error("subscriber failure");
    });

    ctrl.unlock();
    const ctx = MockAudioContext.instances[0]!;
    ctx.resume.mockImplementationOnce(() => {
      throw new Error("NotAllowedError");
    });
    ctx.dispatchStateChange("interrupted");

    expect(() => ctrl.unlock()).not.toThrow();
    expect(() => ctrl.play("submit")).not.toThrow();
    ctrl.dispose();
  });
});
