import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createAppServer } from "../../server/index";

export interface ParsedSseEvent {
  readonly event: string;
  readonly data: Record<string, unknown>;
}

export interface SseTestClient {
  readonly response: Response;
  readonly events: ParsedSseEvent[];
  readonly rawChunks: string[];
  waitForEvent(
    predicate: (ev: ParsedSseEvent) => boolean,
    timeoutMs?: number,
  ): Promise<ParsedSseEvent>;
  waitForRaw(substring: string, timeoutMs?: number): Promise<void>;
  waitForClose(timeoutMs?: number): Promise<void>;
  close(): void;
}

export async function openSseStream(
  baseUrl: string,
  body: Record<string, unknown>,
  extraHeaders?: Record<string, string>,
): Promise<SseTestClient> {
  const controller = new AbortController();
  const response = await fetch(`${baseUrl}/api/room/stream`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "text/event-stream",
      ...extraHeaders,
    },
    body: JSON.stringify(body),
    signal: controller.signal,
  });

  const events: ParsedSseEvent[] = [];
  const rawChunks: string[] = [];
  const waiters: Array<{
    predicate: (ev: ParsedSseEvent) => boolean;
    resolve: (ev: ParsedSseEvent) => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }> = [];
  const rawWaiters: Array<{
    substring: string;
    resolve: () => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }> = [];
  let closed = false;
  const closeWaiters: Array<() => void> = [];

  const notifyClose = (): void => {
    if (closed) return;
    closed = true;
    for (const resolve of closeWaiters.splice(0)) {
      resolve();
    }
  };

  if (response.ok && response.body) {
    const reader = response.body.getReader();
    const decoder = new TextDecoder("utf-8");
    let buffer = "";
    let eventName = "message";
    let dataLines: string[] = [];

    const flushFrame = (): void => {
      if (dataLines.length === 0) {
        eventName = "message";
        return;
      }
      const parsed: ParsedSseEvent = {
        event: eventName || "message",
        data: JSON.parse(dataLines.join("\n")) as Record<string, unknown>,
      };
      eventName = "message";
      dataLines = [];
      events.push(parsed);
      for (let i = waiters.length - 1; i >= 0; i -= 1) {
        const w = waiters[i];
        if (!w) continue;
        if (w.predicate(parsed)) {
          clearTimeout(w.timer);
          waiters.splice(i, 1);
          w.resolve(parsed);
        }
      }
    };

    void (async () => {
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          const text = decoder.decode(value, { stream: true });
          rawChunks.push(text);
          const combinedRaw = rawChunks.join("");
          for (let i = rawWaiters.length - 1; i >= 0; i -= 1) {
            const rw = rawWaiters[i];
            if (!rw) continue;
            if (combinedRaw.includes(rw.substring)) {
              clearTimeout(rw.timer);
              rawWaiters.splice(i, 1);
              rw.resolve();
            }
          }
          buffer += text;
          let newlineIdx = buffer.indexOf("\n");
          while (newlineIdx !== -1) {
            const line = buffer.slice(0, newlineIdx).replace(/\r$/, "");
            buffer = buffer.slice(newlineIdx + 1);
            if (line === "") {
              flushFrame();
            } else if (!line.startsWith(":")) {
              const colonIdx = line.indexOf(":");
              const field = colonIdx === -1 ? line : line.slice(0, colonIdx);
              let val = colonIdx === -1 ? "" : line.slice(colonIdx + 1);
              if (val.startsWith(" ")) val = val.slice(1);
              if (field === "event") eventName = val;
              else if (field === "data") dataLines.push(val);
            }
            newlineIdx = buffer.indexOf("\n");
          }
        }
      } catch {
        // benign-catch: abort or server close terminates test SSE reader
      } finally {
        notifyClose();
      }
    })();
  } else {
    notifyClose();
  }

  return {
    response,
    events,
    rawChunks,
    waitForEvent(predicate, timeoutMs = 2_000) {
      const existing = events.find(predicate);
      if (existing) return Promise.resolve(existing);
      return new Promise<ParsedSseEvent>((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(
            new Error(
              `Timed out waiting for SSE event after ${timeoutMs}ms (received: ${events.map((e) => e.event).join(", ")})`,
            ),
          );
        }, timeoutMs);
        waiters.push({ predicate, resolve, reject, timer });
      });
    },
    waitForRaw(substring, timeoutMs = 2_000) {
      if (rawChunks.join("").includes(substring)) return Promise.resolve();
      return new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new Error(`Timed out waiting for raw SSE chunk "${substring}"`));
        }, timeoutMs);
        rawWaiters.push({ substring, resolve, reject, timer });
      });
    },
    waitForClose(timeoutMs = 2_000) {
      if (closed) return Promise.resolve();
      return new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new Error(`Timed out waiting for SSE stream close after ${timeoutMs}ms`));
        }, timeoutMs);
        closeWaiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    },
    close() {
      controller.abort();
    },
  };
}

export async function postRoom(
  baseUrl: string,
  body: Record<string, unknown>,
): Promise<{ status: number; data: Record<string, unknown> }> {
  const res = await fetch(`${baseUrl}/api/room`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = (await res.json()) as Record<string, unknown>;
  return { status: res.status, data };
}

export async function startServer(
  options?: Parameters<typeof createAppServer>[0],
): Promise<{ server: Server; baseUrl: string }> {
  const server = createAppServer(options);
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address() as AddressInfo;
  return { server, baseUrl: `http://127.0.0.1:${address.port}` };
}

export async function stopServer(server: Server): Promise<void> {
  if (!server.listening) return;
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
  });
}
