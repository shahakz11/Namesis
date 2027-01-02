import type { Page, Request } from "@playwright/test";
import { expect } from "./helpers";

export interface RelayCallRecord {
  readonly action: string;
  readonly status: number;
  readonly roomCode: string | null;
}

export interface RelayStreamEventRecord {
  readonly event: "open" | "close" | "failed";
  readonly status: number | null;
  readonly role: string | null;
  readonly roomCode: string | null;
  readonly errorText: string | null;
}

export interface RelayObserver {
  readonly calls: RelayCallRecord[];
  readonly streamEvents: RelayStreamEventRecord[];
}

function parsePathname(rawUrl: string): string | null {
  try {
    return new URL(rawUrl).pathname;
  } catch {
    // benign-catch: ignore unparseable URLs in test observer
    return null;
  }
}

function parseRelayPostBody(req: Request): {
  action: string;
  role: string | null;
  roomCode: string | null;
} {
  let action = "unknown";
  let role: string | null = null;
  let roomCode: string | null = null;
  const rawBody = req.postData();
  if (rawBody) {
    try {
      const parsed = JSON.parse(rawBody) as {
        action?: unknown;
        role?: unknown;
        code?: unknown;
      };
      if (typeof parsed.action === "string") {
        action = parsed.action;
      }
      if (typeof parsed.role === "string") {
        role = parsed.role;
      }
      if (typeof parsed.code === "string") {
        roomCode = parsed.code;
      }
    } catch {
      // benign-catch: non-JSON POST body is recorded with default metadata
    }
  }
  return { action, role, roomCode };
}

/**
 * Observes both `POST /api/room` relay actions and `POST /api/room/stream`
 * SSE open, status, close, and failure lifecycle events on a Playwright page.
 */
export function attachRelayObserver(page: Page): RelayObserver {
  const calls: RelayCallRecord[] = [];
  const streamEvents: RelayStreamEventRecord[] = [];

  page.on("response", (response) => {
    const req = response.request();
    if (req.method() !== "POST") return;
    const pathname = parsePathname(response.url());
    if (pathname === "/api/room") {
      const { action, roomCode } = parseRelayPostBody(req);
      calls.push({
        action,
        status: response.status(),
        roomCode,
      });
      return;
    }
    if (pathname === "/api/room/stream") {
      const { role, roomCode } = parseRelayPostBody(req);
      streamEvents.push({
        event: "open",
        status: response.status(),
        role,
        roomCode,
        errorText: null,
      });
    }
  });

  page.on("requestfinished", (req) => {
    if (req.method() !== "POST") return;
    if (parsePathname(req.url()) !== "/api/room/stream") return;
    const { role, roomCode } = parseRelayPostBody(req);
    streamEvents.push({
      event: "close",
      status: null,
      role,
      roomCode,
      errorText: null,
    });
  });

  page.on("requestfailed", (req) => {
    if (req.method() !== "POST") return;
    if (parsePathname(req.url()) !== "/api/room/stream") return;
    const { role, roomCode } = parseRelayPostBody(req);
    streamEvents.push({
      event: "failed",
      status: null,
      role,
      roomCode,
      errorText: req.failure()?.errorText ?? "requestfailed",
    });
  });

  return { calls, streamEvents };
}

export async function readResultCardEntries(page: Page): Promise<string[]> {
  return await page
    .locator("[data-result-player-id]")
    .evaluateAll((nodes) =>
      nodes.map((node) => (node.textContent ?? "").replace(/\s+/g, " ").trim()).sort(),
    );
}

export async function pauseAutoAdvanceIfVisible(hostPage: Page): Promise<void> {
  const pauseAutoAdvanceBtn = hostPage.locator("#btn-results-pause-auto-advance");
  if (await pauseAutoAdvanceBtn.isVisible()) {
    await pauseAutoAdvanceBtn.click();
  }
}

export async function skipRevealIfVisible(pages: readonly Page[]): Promise<void> {
  for (const page of pages) {
    const skipRevealBtn = page.locator("#btn-skip-reveal");
    if (await skipRevealBtn.isVisible()) {
      await skipRevealBtn.click();
    }
  }
}

export async function expectSseStreamOpen(
  observer: RelayObserver,
  roomCode: string,
  role: "host" | "client",
  label: string,
): Promise<void> {
  await expect
    .poll(
      () =>
        observer.streamEvents.some(
          (ev) =>
            ev.event === "open" &&
            ev.status === 200 &&
            ev.roomCode === roomCode &&
            ev.role === role,
        ),
      {
        message: `Expected ${label} to establish HTTP 200 POST /api/room/stream (${role}) for room ${roomCode}`,
      },
    )
    .toBe(true);
}

export function assertRelayGuardrails(
  observers: readonly RelayObserver[],
  maxHostOpenCalls = 1,
): void {
  const allCalls = observers.flatMap((obs) => obs.calls);
  const allStreamEvents = observers.flatMap((obs) => obs.streamEvents);

  expect(
    allCalls.filter((call) => call.status === 429),
    "Expected zero HTTP 429 responses on POST /api/room",
  ).toHaveLength(0);
  expect(
    allStreamEvents.filter((ev) => ev.status === 429),
    "Expected zero HTTP 429 responses on POST /api/room/stream",
  ).toHaveLength(0);
  expect(
    allCalls.filter((call) => call.action === "host_open").length,
    `Expected at most ${maxHostOpenCalls} host_open call(s)`,
  ).toBeLessThanOrEqual(maxHostOpenCalls);
}
