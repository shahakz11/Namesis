#!/usr/bin/env node
/**
 * Zero-dependency Node 22 load, backpressure, rate-limit, and soak test harness
 * for the Namesis multiplayer relay (`dist-server/server/index.js`).
 *
 * Usage:
 *   Local CI profile (default):
 *     node scripts/load-check-relay.mjs --mode ci
 *
 *   Full local stress profile:
 *     node scripts/load-check-relay.mjs --mode full
 *
 *   Extended room-churn soak profile:
 *     node scripts/load-check-relay.mjs --mode soak --duration-sec 60
 *
 *   Remote target mode:
 *     node scripts/load-check-relay.mjs --url https://staging.example.com --mode soak --duration-sec 30
 */

import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { connect as createTlsConnection } from "node:tls";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const DEFAULT_SERVER_ENTRY = resolve(REPO_ROOT, "dist-server", "server", "index.js");

const VALID_MODES = new Set(["ci", "full", "soak"]);
const ROOM_CODE_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";

const DEFAULT_BOOT_RETRIES = 40;
const DEFAULT_BOOT_RETRY_DELAY_MS = 200;
const DEFAULT_TIMEOUT_MS = 10_000;
const SHUTDOWN_GRACE_MS = 3_000;
const MAX_OUTPUT_CHARS = 4_000;

const DEFAULT_SSE_MAX_GLOBAL_STREAMS = 200;
const DEFAULT_SSE_MAX_PER_IP_STREAMS = 8;
const HOST_OPEN_RATE_LIMIT_MAX = 10;
const MAX_CLIENT_SEND_PER_WINDOW = 20;
const MAX_CLIENT_POLL_PER_WINDOW = 30;
const MAX_SENDERS_PER_ROOM = 40;

const PROFILE_DEFAULTS = {
  ci: {
    rooms: 4,
    guests: 4,
    broadcastsPerRoom: 5,
    soakCycles: 5,
    soakBatchRooms: 4,
    soakGuestsPerRoom: 2,
    durationSec: 0,
    maxHeapGrowthMb: 128,
  },
  full: {
    rooms: 8,
    guests: 6,
    broadcastsPerRoom: 8,
    soakCycles: 12,
    soakBatchRooms: 8,
    soakGuestsPerRoom: 3,
    durationSec: 0,
    maxHeapGrowthMb: 160,
  },
  soak: {
    rooms: 6,
    guests: 3,
    broadcastsPerRoom: 3,
    soakCycles: 0,
    soakBatchRooms: 6,
    soakGuestsPerRoom: 2,
    durationSec: 30,
    maxHeapGrowthMb: 160,
  },
};

function parsePositiveInt(rawValue, flagName) {
  const parsed = Number.parseInt(rawValue, 10);
  if (!Number.isFinite(parsed) || parsed <= 0 || String(parsed) !== rawValue.trim()) {
    throw new Error(
      `Invalid value for ${flagName}: expected a positive integer, got ${JSON.stringify(rawValue)}`,
    );
  }
  return parsed;
}

export function normalizeBaseUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch (err) {
    throw new Error(
      `Invalid --url value ${JSON.stringify(rawUrl)}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(
      `Unsupported URL protocol ${JSON.stringify(parsed.protocol)}; expected http: or https:`,
    );
  }

  return parsed.origin + parsed.pathname.replace(/\/+$/, "");
}

export function parseCliArgs(argv) {
  let url = null;
  let serverEntry = DEFAULT_SERVER_ENTRY;
  let mode = "ci";
  let rooms = null;
  let guests = null;
  let durationSec = null;
  let timeoutMs = DEFAULT_TIMEOUT_MS;
  let maxHeapGrowthMb = null;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];

    if (arg === "--url") {
      const next = argv[i + 1];
      if (!next || next.startsWith("--")) {
        throw new Error("Missing value for --url");
      }
      url = normalizeBaseUrl(next);
      i += 1;
      continue;
    }
    if (arg.startsWith("--url=")) {
      url = normalizeBaseUrl(arg.slice("--url=".length));
      continue;
    }

    if (arg === "--entry") {
      const next = argv[i + 1];
      if (!next || next.startsWith("--")) {
        throw new Error("Missing value for --entry");
      }
      serverEntry = resolve(next);
      i += 1;
      continue;
    }
    if (arg.startsWith("--entry=")) {
      serverEntry = resolve(arg.slice("--entry=".length));
      continue;
    }

    if (arg === "--mode") {
      const next = argv[i + 1];
      if (!next || !VALID_MODES.has(next)) {
        throw new Error(
          `Invalid value for --mode: expected one of ci|full|soak, got ${JSON.stringify(next)}`,
        );
      }
      mode = next;
      i += 1;
      continue;
    }
    if (arg.startsWith("--mode=")) {
      const value = arg.slice("--mode=".length);
      if (!VALID_MODES.has(value)) {
        throw new Error(
          `Invalid value for --mode: expected one of ci|full|soak, got ${JSON.stringify(value)}`,
        );
      }
      mode = value;
      continue;
    }

    if (arg === "--rooms") {
      const next = argv[i + 1];
      if (!next) throw new Error("Missing value for --rooms");
      rooms = parsePositiveInt(next, "--rooms");
      i += 1;
      continue;
    }
    if (arg.startsWith("--rooms=")) {
      rooms = parsePositiveInt(arg.slice("--rooms=".length), "--rooms");
      continue;
    }

    if (arg === "--guests") {
      const next = argv[i + 1];
      if (!next) throw new Error("Missing value for --guests");
      guests = parsePositiveInt(next, "--guests");
      i += 1;
      continue;
    }
    if (arg.startsWith("--guests=")) {
      guests = parsePositiveInt(arg.slice("--guests=".length), "--guests");
      continue;
    }

    if (arg === "--duration-sec") {
      const next = argv[i + 1];
      if (!next) throw new Error("Missing value for --duration-sec");
      durationSec = parsePositiveInt(next, "--duration-sec");
      i += 1;
      continue;
    }
    if (arg.startsWith("--duration-sec=")) {
      durationSec = parsePositiveInt(arg.slice("--duration-sec=".length), "--duration-sec");
      continue;
    }

    if (arg === "--timeout-ms") {
      const next = argv[i + 1];
      if (!next) throw new Error("Missing value for --timeout-ms");
      timeoutMs = parsePositiveInt(next, "--timeout-ms");
      i += 1;
      continue;
    }
    if (arg.startsWith("--timeout-ms=")) {
      timeoutMs = parsePositiveInt(arg.slice("--timeout-ms=".length), "--timeout-ms");
      continue;
    }

    if (arg === "--max-heap-growth-mb") {
      const next = argv[i + 1];
      if (!next) throw new Error("Missing value for --max-heap-growth-mb");
      maxHeapGrowthMb = parsePositiveInt(next, "--max-heap-growth-mb");
      i += 1;
      continue;
    }
    if (arg.startsWith("--max-heap-growth-mb=")) {
      maxHeapGrowthMb = parsePositiveInt(
        arg.slice("--max-heap-growth-mb=".length),
        "--max-heap-growth-mb",
      );
      continue;
    }

    throw new Error(`Unknown argument: ${arg}`);
  }

  const defaults = PROFILE_DEFAULTS[mode];
  return {
    url,
    serverEntry,
    mode,
    rooms: rooms ?? defaults.rooms,
    guests: guests ?? defaults.guests,
    broadcastsPerRoom: defaults.broadcastsPerRoom,
    soakCycles: defaults.soakCycles,
    soakBatchRooms: rooms ?? defaults.soakBatchRooms,
    soakGuestsPerRoom: guests ?? defaults.soakGuestsPerRoom,
    durationSec: durationSec ?? defaults.durationSec,
    timeoutMs,
    maxHeapGrowthMb: maxHeapGrowthMb ?? defaults.maxHeapGrowthMb,
  };
}

function appendCapped(current, chunk) {
  const combined = current + chunk;
  if (combined.length <= MAX_OUTPUT_CHARS) {
    return combined;
  }
  return combined.slice(combined.length - MAX_OUTPUT_CHARS);
}

function generateRoomCode() {
  const bytes = randomBytes(6);
  let code = "";
  for (let i = 0; i < 6; i += 1) {
    code += ROOM_CODE_ALPHABET[bytes[i] % ROOM_CODE_ALPHABET.length];
  }
  return code;
}

function syntheticIp(subnetA, subnetB, index) {
  const octet3 = Math.floor(index / 250) % 250;
  const octet4 = (index % 250) + 1;
  return `${subnetA}.${subnetB}.${octet3}.${octet4}`;
}

function percentile(values, pct) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((pct / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(2));
}

function formatMb(bytes) {
  return Number((bytes / (1024 * 1024)).toFixed(2));
}

function allocateEphemeralPort(host = "127.0.0.1") {
  return new Promise((resolvePort, rejectPort) => {
    const probe = createServer();
    probe.unref();
    probe.once("error", rejectPort);
    probe.listen(0, host, () => {
      const address = probe.address();
      if (!address || typeof address === "string") {
        probe.close(() => {
          rejectPort(new Error("Failed to resolve ephemeral port"));
        });
        return;
      }
      const { port } = address;
      probe.close((err) => {
        if (err) {
          rejectPort(err);
          return;
        }
        resolvePort(port);
      });
    });
  });
}

async function fetchWithTimeout(url, init, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new Error(`Request timed out after ${timeoutMs}ms: ${url}`));
  }, timeoutMs);
  timer.unref?.();

  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function postJson(baseUrl, path, payload, { ip, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const headers = {
    "Content-Type": "application/json",
    ...(ip ? { "X-Forwarded-For": ip } : {}),
  };
  const response = await fetchWithTimeout(
    `${baseUrl}${path}`,
    {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
    },
    timeoutMs,
  );
  const text = await response.text();
  let body = null;
  if (text.length > 0) {
    try {
      body = JSON.parse(text);
    } catch {
      // benign-catch: non-JSON error responses are preserved as null body
      body = null;
    }
  }
  return {
    status: response.status,
    headers: response.headers,
    body,
    rawText: text,
  };
}

async function getReadySnapshot(baseUrl, timeoutMs = DEFAULT_TIMEOUT_MS) {
  const response = await fetchWithTimeout(`${baseUrl}/api/ready`, { method: "GET" }, timeoutMs);
  const body = await response.json();
  if (response.status !== 200 || body?.ok !== true) {
    throw new Error(
      `GET /api/ready failed (status=${response.status}, body=${JSON.stringify(body)})`,
    );
  }
  return body;
}

async function waitForServerReady(baseUrl, abortCheck, timeoutMs) {
  let lastError = null;
  for (let attempt = 1; attempt <= DEFAULT_BOOT_RETRIES; attempt += 1) {
    if (abortCheck) abortCheck();
    try {
      return await getReadySnapshot(baseUrl, timeoutMs);
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(String(err));
      if (abortCheck) abortCheck();
      if (attempt < DEFAULT_BOOT_RETRIES) {
        await delay(DEFAULT_BOOT_RETRY_DELAY_MS);
      }
    }
  }
  throw new Error(
    `Server at ${baseUrl} did not become ready after ${DEFAULT_BOOT_RETRIES} attempts: ${lastError?.message ?? "unknown error"}`,
  );
}

/**
 * Tracks all open rooms, SSE streams, and raw sockets so cleanup always runs
 * deterministically on both success and failure.
 */
class ResourceTracker {
  constructor(baseUrl, timeoutMs) {
    this.baseUrl = baseUrl;
    this.timeoutMs = timeoutMs;
    this.streams = new Set();
    this.sockets = new Set();
    this.rooms = new Map();
  }

  trackStream(streamHandle) {
    this.streams.add(streamHandle);
    return streamHandle;
  }

  untrackStream(streamHandle) {
    this.streams.delete(streamHandle);
  }

  trackSocket(socket) {
    this.sockets.add(socket);
    return socket;
  }

  untrackSocket(socket) {
    this.sockets.delete(socket);
  }

  trackRoom(code, hostToken, ip) {
    this.rooms.set(code, { code, hostToken, ip });
  }

  untrackRoom(code) {
    this.rooms.delete(code);
  }

  async closeAll() {
    const streamClosers = [...this.streams].map((handle) =>
      handle.close().catch(() => {
        // benign-catch: stream may already be closed during cleanup
      }),
    );
    await Promise.all(streamClosers);
    this.streams.clear();

    for (const socket of [...this.sockets]) {
      try {
        socket.destroy();
      } catch {
        // benign-catch: socket may already be destroyed during cleanup
      }
    }
    this.sockets.clear();

    const roomClosers = [...this.rooms.values()].map(async ({ code, hostToken, ip }) => {
      try {
        await postJson(
          this.baseUrl,
          "/api/room",
          { action: "host_close", code, hostToken },
          { ip, timeoutMs: this.timeoutMs },
        );
      } catch {
        // benign-catch: room may already be closed or server already stopping
      }
    });
    await Promise.all(roomClosers);
    this.rooms.clear();
  }
}

function parseSseFrames(buffer) {
  const frames = [];
  const normalized = buffer.replace(/\r\n/g, "\n");
  let remainder = normalized;
  let splitIdx = remainder.indexOf("\n\n");
  while (splitIdx !== -1) {
    const rawBlock = remainder.slice(0, splitIdx);
    remainder = remainder.slice(splitIdx + 2);
    if (rawBlock.trim().length > 0 && !rawBlock.startsWith(":")) {
      let event = "message";
      const dataLines = [];
      for (const line of rawBlock.split("\n")) {
        if (line.startsWith("event:")) {
          event = line.slice("event:".length).trim();
        } else if (line.startsWith("data:")) {
          dataLines.push(line.slice("data:".length).trimStart());
        }
      }
      const rawData = dataLines.join("\n");
      let data = rawData;
      try {
        data = JSON.parse(rawData);
      } catch {
        // benign-catch: non-JSON SSE data payloads remain as raw strings
      }
      frames.push({ event, data, receivedAt: performance.now() });
    }
    splitIdx = remainder.indexOf("\n\n");
  }
  return { frames, remainder };
}

async function openSseStream(baseUrl, payload, { ip, timeoutMs, tracker, onFrame } = {}) {
  const controller = new AbortController();
  const connectTimer = setTimeout(() => {
    controller.abort(new Error(`SSE connect timed out after ${timeoutMs}ms`));
  }, timeoutMs);
  connectTimer.unref?.();

  let response;
  try {
    response = await fetch(`${baseUrl}/api/room/stream`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "text/event-stream",
        ...(ip ? { "X-Forwarded-For": ip } : {}),
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
  } catch (err) {
    clearTimeout(connectTimer);
    throw err;
  }

  if (response.status !== 200) {
    clearTimeout(connectTimer);
    const text = await response.text().catch(() => {
      // benign-catch: ignore body read errors on non-200 SSE responses
      return "";
    });
    let body = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      // benign-catch: preserve null body on non-JSON rejection payload
    }
    return {
      ok: false,
      status: response.status,
      headers: response.headers,
      body,
    };
  }

  if (!response.body) {
    clearTimeout(connectTimer);
    controller.abort();
    throw new Error("POST /api/room/stream returned HTTP 200 without a readable body");
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let closed = false;
  let connectedResolve = null;
  let connectedReject = null;
  const connectedPromise = new Promise((res, rej) => {
    connectedResolve = res;
    connectedReject = rej;
  });

  const handle = {
    ok: true,
    status: response.status,
    headers: response.headers,
    close: async () => {
      if (closed) return;
      closed = true;
      clearTimeout(connectTimer);
      tracker?.untrackStream(handle);
      try {
        await reader.cancel();
      } catch {
        // benign-catch: reader may already be closed
      }
      try {
        reader.releaseLock();
      } catch {
        // benign-catch: lock may already be released
      }
      try {
        controller.abort();
      } catch {
        // benign-catch: abort controller may already be aborted
      }
    },
  };

  tracker?.trackStream(handle);

  const pump = (async () => {
    let sawConnected = false;
    try {
      while (!closed) {
        const { done, value } = await reader.read();
        if (value) {
          buffer += decoder.decode(value, { stream: true });
          const parsed = parseSseFrames(buffer);
          buffer = parsed.remainder;
          for (const frame of parsed.frames) {
            if (!sawConnected && frame.event === "connected") {
              sawConnected = true;
              clearTimeout(connectTimer);
              connectedResolve?.();
            }
            onFrame?.(frame);
          }
        }
        if (done) break;
      }
      if (!sawConnected) {
        clearTimeout(connectTimer);
        connectedReject?.(new Error("SSE stream closed before emitting connected frame"));
      }
    } catch (err) {
      if (!sawConnected && !closed) {
        clearTimeout(connectTimer);
        connectedReject?.(err instanceof Error ? err : new Error(String(err)));
      }
    } finally {
      closed = true;
      tracker?.untrackStream(handle);
    }
  })();

  void pump.catch(() => {
    // benign-catch: background SSE reader errors are surfaced via connectedPromise
  });

  await connectedPromise;
  return handle;
}

async function openRoom(baseUrl, tracker, ip) {
  const code = generateRoomCode();
  const hostToken = `load-host-${randomUUID()}`;
  const res = await postJson(
    baseUrl,
    "/api/room",
    { action: "host_open", code, hostToken },
    { ip, timeoutMs: tracker.timeoutMs },
  );
  if (res.status !== 200 || res.body?.ok !== true) {
    throw new Error(
      `host_open failed for room ${code} (status=${res.status}, body=${JSON.stringify(res.body)})`,
    );
  }
  tracker.trackRoom(code, hostToken, ip);
  return { code, hostToken, ip };
}

async function closeRoom(baseUrl, tracker, room) {
  const res = await postJson(
    baseUrl,
    "/api/room",
    { action: "host_close", code: room.code, hostToken: room.hostToken },
    { ip: room.ip, timeoutMs: tracker.timeoutMs },
  );
  tracker.untrackRoom(room.code);
  if (res.status !== 200 || res.body?.closed !== true) {
    throw new Error(
      `host_close failed for room ${room.code} (status=${res.status}, body=${JSON.stringify(res.body)})`,
    );
  }
}

async function registerGuest(baseUrl, code, senderId, playerId, ip, timeoutMs) {
  const res = await postJson(
    baseUrl,
    "/api/room",
    {
      action: "client_send",
      code,
      senderId,
      payload: {
        type: "JOIN",
        playerId,
        nickname: `Guest_${playerId.slice(-6)}`,
      },
    },
    { ip, timeoutMs },
  );
  if (res.status !== 200 || res.body?.ok !== true || typeof res.body?.clientToken !== "string") {
    throw new Error(
      `client_send(JOIN) failed for ${senderId} in ${code} (status=${res.status}, body=${JSON.stringify(res.body)})`,
    );
  }
  return {
    senderId,
    playerId,
    clientToken: res.body.clientToken,
    ip,
  };
}

/**
 * Scenario 1: Multi-room HTTP and SSE fan-out stress test.
 * Verifies zero dropped frames for healthy host and guest SSE readers and
 * computes p50/p95/p99 broadcast delivery latencies.
 */
async function runFanoutScenario(baseUrl, config, tracker) {
  const { rooms: roomCount, guests: guestsPerRoom, broadcastsPerRoom, timeoutMs } = config;
  const latenciesMs = [];
  const startedAt = performance.now();
  let ipCounter = 1;

  const runSingleRoom = async (roomIndex) => {
    const hostIp = syntheticIp(198, 51, ipCounter++);
    const room = await openRoom(baseUrl, tracker, hostIp);

    const hostInboxPings = new Set();
    let hostPingWaiter = null;
    const hostStream = await openSseStream(
      baseUrl,
      { role: "host", code: room.code, hostToken: room.hostToken },
      {
        ip: hostIp,
        timeoutMs,
        tracker,
        onFrame: (frame) => {
          if (frame.event === "inbox" && Array.isArray(frame.data?.messages)) {
            for (const msg of frame.data.messages) {
              if (msg?.payload?.type === "PING" && typeof msg.senderId === "string") {
                hostInboxPings.add(msg.senderId);
              }
            }
            if (hostPingWaiter && hostInboxPings.size >= guestsPerRoom) {
              hostPingWaiter();
              hostPingWaiter = null;
            }
          }
        },
      },
    );
    if (!hostStream.ok) {
      throw new Error(`Host SSE stream rejected in fanout room ${room.code}: ${hostStream.status}`);
    }

    const guestStreams = [];
    const guestReceivedVersions = new Map();
    const versionSentAt = new Map();
    const senderToPlayerId = {};
    const guests = [];
    let allBroadcastsResolve = null;

    const checkAllBroadcastsReceived = () => {
      if (!allBroadcastsResolve) return;
      for (const versions of guestReceivedVersions.values()) {
        if (versions.size < broadcastsPerRoom) return;
      }
      allBroadcastsResolve();
      allBroadcastsResolve = null;
    };

    try {
      for (let g = 0; g < guestsPerRoom; g += 1) {
        const guestIp = syntheticIp(198, 51, ipCounter++);
        const senderId = `fan_r${roomIndex}_g${g}`;
        const playerId = `p_r${roomIndex}_g${g}`;
        const guest = await registerGuest(
          baseUrl,
          room.code,
          senderId,
          playerId,
          guestIp,
          timeoutMs,
        );
        guests.push(guest);
        senderToPlayerId[senderId] = playerId;
        guestReceivedVersions.set(senderId, new Set());

        const stream = await openSseStream(
          baseUrl,
          {
            role: "client",
            code: room.code,
            senderId: guest.senderId,
            clientToken: guest.clientToken,
          },
          {
            ip: guestIp,
            timeoutMs,
            tracker,
            onFrame: (frame) => {
              if (frame.event === "room_sync") {
                const version = frame.data?.roomSync?.room?.version;
                if (typeof version === "number") {
                  const received = guestReceivedVersions.get(senderId);
                  if (received && !received.has(version)) {
                    received.add(version);
                    const sentAt = versionSentAt.get(version);
                    if (sentAt !== undefined) {
                      latenciesMs.push(Math.max(0, frame.receivedAt - sentAt));
                    }
                    checkAllBroadcastsReceived();
                  }
                }
              }
            },
          },
        );
        if (!stream.ok) {
          throw new Error(
            `Client SSE stream rejected for ${senderId} in ${room.code}: status=${stream.status}`,
          );
        }
        guestStreams.push(stream);
      }

      // Send client PINGs and confirm host SSE receives every guest's inbox event
      const hostPingsPromise = new Promise((resolvePings, rejectPings) => {
        if (hostInboxPings.size >= guestsPerRoom) {
          resolvePings();
          return;
        }
        const timer = setTimeout(() => {
          rejectPings(
            new Error(
              `Host SSE for room ${room.code} received ${hostInboxPings.size}/${guestsPerRoom} PING inbox frames`,
            ),
          );
        }, timeoutMs);
        timer.unref?.();
        hostPingWaiter = () => {
          clearTimeout(timer);
          resolvePings();
        };
      });

      await Promise.all(
        guests.map(async (guest) => {
          const pingRes = await postJson(
            baseUrl,
            "/api/room",
            {
              action: "client_send",
              code: room.code,
              senderId: guest.senderId,
              clientToken: guest.clientToken,
              payload: {
                type: "PING",
                playerId: guest.playerId,
                ts: Date.now(),
              },
            },
            { ip: guest.ip, timeoutMs },
          );
          if (pingRes.status !== 200 || pingRes.body?.ok !== true) {
            throw new Error(
              `client_send(PING) failed for ${guest.senderId}: status=${pingRes.status}`,
            );
          }
        }),
      );
      await hostPingsPromise;

      // Broadcast versions sequentially and assert every healthy guest receives every version
      const allBroadcastsPromise = new Promise((resolveDone, rejectDone) => {
        const timer = setTimeout(() => {
          const missing = [];
          for (const [sid, set] of guestReceivedVersions.entries()) {
            if (set.size < broadcastsPerRoom) {
              missing.push(`${sid}:${set.size}/${broadcastsPerRoom}`);
            }
          }
          rejectDone(new Error(`Room ${room.code} fan-out dropped frames: ${missing.join(", ")}`));
        }, timeoutMs);
        timer.unref?.();
        allBroadcastsResolve = () => {
          clearTimeout(timer);
          resolveDone();
        };
      });

      for (let v = 1; v <= broadcastsPerRoom; v += 1) {
        versionSentAt.set(v, performance.now());
        const bRes = await postJson(
          baseUrl,
          "/api/room",
          {
            action: "host_broadcast",
            code: room.code,
            hostToken: room.hostToken,
            serverNow: Date.now(),
            baseRoom: {
              code: room.code,
              version: v,
              phase: "lobby",
              round: 1,
            },
            playerCurrentSubmissions: {},
            senderToPlayerId,
          },
          { ip: hostIp, timeoutMs },
        );
        if (bRes.status !== 200 || bRes.body?.ok !== true) {
          throw new Error(`host_broadcast v${v} failed in ${room.code}: status=${bRes.status}`);
        }
      }

      await allBroadcastsPromise;
    } finally {
      await Promise.all([hostStream.close(), ...guestStreams.map((s) => s.close())]);
      await closeRoom(baseUrl, tracker, room);
    }
  };

  await Promise.all(Array.from({ length: roomCount }, (_, idx) => runSingleRoom(idx)));

  const expectedFrames = roomCount * guestsPerRoom * broadcastsPerRoom;
  if (latenciesMs.length !== expectedFrames) {
    throw new Error(
      `Expected ${expectedFrames} fan-out frame deliveries, recorded ${latenciesMs.length}`,
    );
  }

  return {
    rooms: roomCount,
    guestsPerRoom,
    broadcastsPerRoom,
    deliveredFrames: latenciesMs.length,
    droppedFrames: 0,
    latencyMs: {
      p50: percentile(latenciesMs, 50),
      p95: percentile(latenciesMs, 95),
      p99: percentile(latenciesMs, 99),
    },
    elapsedMs: Math.round(performance.now() - startedAt),
  };
}

/**
 * Opens a raw TCP (or TLS) socket to POST /api/room/stream, waits until the
 * initial `event: connected` SSE frame arrives, then pauses socket reads so the
 * server hits backpressure when flooding broadcasts.
 */
async function openPausedRawSseSocket(baseUrl, payload, ip, timeoutMs, tracker) {
  const parsed = new URL(`${baseUrl}/api/room/stream`);
  const isHttps = parsed.protocol === "https:";
  const port = parsed.port ? Number(parsed.port) : isHttps ? 443 : 80;
  const bodyStr = JSON.stringify(payload);
  const bodyLen = Buffer.byteLength(bodyStr, "utf8");
  const requestText = [
    `POST ${parsed.pathname}${parsed.search} HTTP/1.1`,
    `Host: ${parsed.host}`,
    "Content-Type: application/json",
    "Accept: text/event-stream",
    `X-Forwarded-For: ${ip}`,
    `Content-Length: ${bodyLen}`,
    "Connection: keep-alive",
    "",
    bodyStr,
  ].join("\r\n");

  const socket = isHttps
    ? createTlsConnection({ host: parsed.hostname, port, servername: parsed.hostname })
    : createConnection({ host: parsed.hostname, port });

  tracker.trackSocket(socket);

  const state = {
    socket,
    closed: false,
    errored: false,
    pausedAtBytes: 0,
    totalBytesRead: 0,
    rawTextAfterPause: "",
    closePromise: null,
  };

  let resolveClose;
  state.closePromise = new Promise((res) => {
    resolveClose = res;
  });

  socket.on("error", () => {
    state.errored = true;
    state.closed = true;
    tracker.untrackSocket(socket);
    resolveClose();
  });

  socket.on("close", () => {
    state.closed = true;
    tracker.untrackSocket(socket);
    resolveClose();
  });

  await new Promise((resolveConnected, rejectConnected) => {
    let headerAndInitial = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        socket.destroy();
        rejectConnected(
          new Error(`Raw TCP SSE socket did not receive connected frame within ${timeoutMs}ms`),
        );
      }
    }, timeoutMs);
    timer.unref?.();

    const onInitialData = (chunk) => {
      state.totalBytesRead += chunk.length;
      headerAndInitial += chunk.toString("utf8");
      if (headerAndInitial.includes("event: connected")) {
        settled = true;
        clearTimeout(timer);
        socket.off("data", onInitialData);
        state.pausedAtBytes = state.totalBytesRead;
        socket.pause();
        resolveConnected();
      }
    };

    socket.on("data", onInitialData);
    socket.once("connect", () => {
      socket.write(requestText);
    });
    socket.once("error", (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        rejectConnected(err);
      }
    });
  });

  return state;
}

/**
 * Scenario 2: Stalled TCP consumer backpressure eviction.
 * Pauses a raw node:net SSE socket after `event: connected`, floods large
 * broadcasts past the 64 KiB server buffer threshold, and proves the server
 * evicts the stalled socket while a healthy sibling SSE stream continues
 * receiving frames including a post-flood sentinel version.
 */
async function runBackpressureScenario(baseUrl, config, tracker) {
  const { timeoutMs } = config;
  const startedAt = performance.now();
  const hostIp = "198.51.101.1";
  const healthyIp = "198.51.101.2";
  const stalledIp = "198.51.101.3";

  const room = await openRoom(baseUrl, tracker, hostIp);
  const healthyGuest = await registerGuest(
    baseUrl,
    room.code,
    "bp_healthy",
    "p_bp_healthy",
    healthyIp,
    timeoutMs,
  );
  const stalledGuest = await registerGuest(
    baseUrl,
    room.code,
    "bp_stalled",
    "p_bp_stalled",
    stalledIp,
    timeoutMs,
  );

  let healthyStream = null;
  let stalled = null;
  const healthyVersions = new Set();
  let healthyClosedUnexpectedly = false;
  let sentinelWaiter = null;

  try {
    healthyStream = await openSseStream(
      baseUrl,
      {
        role: "client",
        code: room.code,
        senderId: healthyGuest.senderId,
        clientToken: healthyGuest.clientToken,
      },
      {
        ip: healthyIp,
        timeoutMs,
        tracker,
        onFrame: (frame) => {
          if (frame.event === "room_sync") {
            const version = frame.data?.roomSync?.room?.version;
            if (typeof version === "number") {
              healthyVersions.add(version);
              if (sentinelWaiter && version >= sentinelWaiter.targetVersion) {
                sentinelWaiter.resolve();
                sentinelWaiter = null;
              }
            }
          } else if (frame.event === "room_closed") {
            healthyClosedUnexpectedly = true;
          }
        },
      },
    );
    if (!healthyStream.ok) {
      throw new Error(`Healthy backpressure SSE stream rejected: status=${healthyStream.status}`);
    }

    stalled = await openPausedRawSseSocket(
      baseUrl,
      {
        role: "client",
        code: room.code,
        senderId: stalledGuest.senderId,
        clientToken: stalledGuest.clientToken,
      },
      stalledIp,
      timeoutMs,
      tracker,
    );

    // ~48 KiB padding per broadcast (well under 256 KiB limit) to exceed kernel
    // socket buffer + 64 KiB DEFAULT_SSE_MAX_BUFFERED_BYTES rapidly.
    const padding = "X".repeat(48 * 1024);
    const senderToPlayerId = {
      [healthyGuest.senderId]: healthyGuest.playerId,
      [stalledGuest.senderId]: stalledGuest.playerId,
    };

    const maxFloodBroadcasts = 160;
    let sentBroadcasts = 0;

    for (let batchStart = 1; batchStart <= maxFloodBroadcasts; batchStart += 4) {
      if (stalled.closed) {
        break;
      }
      const batchPromises = [];
      for (let v = batchStart; v < Math.min(batchStart + 4, maxFloodBroadcasts + 1); v += 1) {
        sentBroadcasts = v;
        batchPromises.push(
          postJson(
            baseUrl,
            "/api/room",
            {
              action: "host_broadcast",
              code: room.code,
              hostToken: room.hostToken,
              serverNow: Date.now(),
              baseRoom: {
                code: room.code,
                version: v,
                phase: "lobby",
                round: 1,
                pad: padding,
              },
              playerCurrentSubmissions: {},
              senderToPlayerId,
            },
            { ip: hostIp, timeoutMs },
          ),
        );
      }
      const results = await Promise.all(batchPromises);
      for (const res of results) {
        if (res.status !== 200 || res.body?.ok !== true) {
          throw new Error(`Backpressure flood host_broadcast failed: status=${res.status}`);
        }
      }
    }

    // Give the event loop a brief tick to finish flushing/destroying the stalled socket,
    // then send a distinct sentinel broadcast that only the healthy peer should receive.
    await delay(100);
    const sentinelVersion = sentBroadcasts + 100;
    const sentinelMarker = `SENTINEL_${randomUUID()}`;

    const sentinelPromise = new Promise((resolveSentinel, rejectSentinel) => {
      if (healthyVersions.has(sentinelVersion)) {
        resolveSentinel();
        return;
      }
      const timer = setTimeout(() => {
        rejectSentinel(
          new Error(
            `Healthy sibling SSE stream did not receive post-flood sentinel v${sentinelVersion}`,
          ),
        );
      }, timeoutMs);
      timer.unref?.();
      sentinelWaiter = {
        targetVersion: sentinelVersion,
        resolve: () => {
          clearTimeout(timer);
          resolveSentinel();
        },
      };
    });

    const sentinelRes = await postJson(
      baseUrl,
      "/api/room",
      {
        action: "host_broadcast",
        code: room.code,
        hostToken: room.hostToken,
        serverNow: Date.now(),
        baseRoom: {
          code: room.code,
          version: sentinelVersion,
          phase: "lobby",
          round: 1,
          marker: sentinelMarker,
        },
        playerCurrentSubmissions: {},
        senderToPlayerId,
      },
      { ip: hostIp, timeoutMs },
    );
    if (sentinelRes.status !== 200 || sentinelRes.body?.ok !== true) {
      throw new Error(`Sentinel host_broadcast failed: status=${sentinelRes.status}`);
    }

    await sentinelPromise;

    // If the stalled socket hasn't observed close yet (e.g., FIN queued behind
    // unread bytes in the paused kernel receive buffer), drain it now and confirm
    // the server closed it before sending the sentinel frame.
    let stalledSawSentinel = false;
    if (!stalled.closed) {
      stalled.socket.on("data", (chunk) => {
        stalled.totalBytesRead += chunk.length;
        const text = chunk.toString("utf8");
        if (text.includes(sentinelMarker)) {
          stalledSawSentinel = true;
        }
      });
      stalled.socket.resume();
      await Promise.race([
        stalled.closePromise,
        delay(3_000).then(() => {
          throw new Error(
            `Stalled raw TCP SSE socket remained open after flooding ${sentBroadcasts} x 48 KiB broadcasts`,
          );
        }),
      ]);
    }

    if (stalledSawSentinel) {
      throw new Error(
        `Stalled TCP socket received post-flood sentinel (${sentinelMarker}); expected server-side backpressure eviction`,
      );
    }
    if (healthyClosedUnexpectedly) {
      throw new Error("Healthy sibling SSE stream closed unexpectedly during backpressure flood");
    }

    return {
      floodBroadcastsSent: sentBroadcasts,
      approxFloodKb: sentBroadcasts * 48,
      stalledSocketEvicted: true,
      healthyReceivedCount: healthyVersions.size,
      healthyReceivedSentinel: healthyVersions.has(sentinelVersion),
      elapsedMs: Math.round(performance.now() - startedAt),
    };
  } finally {
    if (stalled && !stalled.closed) {
      stalled.socket.destroy();
    }
    if (healthyStream?.ok) {
      await healthyStream.close();
    }
    await closeRoom(baseUrl, tracker, room);
  }
}

function assertRetryAfterHeader(headers, contextLabel) {
  const raw = headers.get("retry-after");
  const parsed = raw !== null ? Number.parseInt(raw, 10) : Number.NaN;
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(
      `${contextLabel} expected positive integer Retry-After header, got ${JSON.stringify(raw)}`,
    );
  }
  return parsed;
}

/**
 * Scenario 3: Burst request rate-limit, conflict, and SSE capacity checks.
 * Verifies deterministic HTTP 409, 429 (RATE_LIMITED & SSE_TOO_MANY_STREAMS),
 * and 503 (SSE_CAPACITY_EXCEEDED) responses with Retry-After headers.
 */
async function runBurstLimitsScenario(baseUrl, config, tracker) {
  const { timeoutMs } = config;
  const startedAt = performance.now();
  const statusCounts = { 200: 0, 409: 0, 429: 0, 503: 0 };

  // 3A. 409 ROOM_ALREADY_EXISTS on concurrent host_open with different hostTokens
  const conflictCode = generateRoomCode();
  const conflictTokenA = `conflict-a-${randomUUID()}`;
  const conflictTokenB = `conflict-b-${randomUUID()}`;
  const conflictIpA = "203.0.113.1";
  const conflictIpB = "203.0.113.2";

  const [openA, openB] = await Promise.all([
    postJson(
      baseUrl,
      "/api/room",
      { action: "host_open", code: conflictCode, hostToken: conflictTokenA },
      { ip: conflictIpA, timeoutMs },
    ),
    postJson(
      baseUrl,
      "/api/room",
      { action: "host_open", code: conflictCode, hostToken: conflictTokenB },
      { ip: conflictIpB, timeoutMs },
    ),
  ]);
  const winnerToken = openA.status === 200 ? conflictTokenA : conflictTokenB;
  const winnerIp = openA.status === 200 ? conflictIpA : conflictIpB;
  tracker.trackRoom(conflictCode, winnerToken, winnerIp);

  const conflictStatuses = [openA.status, openB.status].sort((a, b) => a - b);
  if (conflictStatuses[0] !== 200 || conflictStatuses[1] !== 409) {
    throw new Error(
      `Expected [200, 409] for concurrent host_open conflict, got ${JSON.stringify(conflictStatuses)}`,
    );
  }
  statusCounts[200] += 1;
  statusCounts[409] += 1;
  await closeRoom(baseUrl, tracker, { code: conflictCode, hostToken: winnerToken, ip: winnerIp });

  // 3B. host_open 429 RATE_LIMITED with Retry-After (> 10 rooms from same IP)
  const hostBurstIp = "203.0.113.3";
  const openedBurstRooms = [];
  let sawHostOpen429 = false;
  try {
    for (let i = 0; i < HOST_OPEN_RATE_LIMIT_MAX + 2; i += 1) {
      const code = generateRoomCode();
      const hostToken = `burst-host-${randomUUID()}`;
      const res = await postJson(
        baseUrl,
        "/api/room",
        { action: "host_open", code, hostToken },
        { ip: hostBurstIp, timeoutMs },
      );
      if (res.status === 200) {
        statusCounts[200] += 1;
        tracker.trackRoom(code, hostToken, hostBurstIp);
        openedBurstRooms.push({ code, hostToken, ip: hostBurstIp });
      } else if (res.status === 429) {
        statusCounts[429] += 1;
        assertRetryAfterHeader(res.headers, "host_open 429");
        sawHostOpen429 = true;
        break;
      } else {
        throw new Error(`Unexpected status ${res.status} during host_open burst`);
      }
    }
    if (!sawHostOpen429) {
      throw new Error("host_open burst did not trigger HTTP 429 RATE_LIMITED");
    }
  } finally {
    await Promise.all(openedBurstRooms.map((r) => closeRoom(baseUrl, tracker, r)));
  }

  // 3C. client_send (>20) and client_poll (>30) 429 RATE_LIMITED with Retry-After
  const rateRoom = await openRoom(baseUrl, tracker, "203.0.113.4");
  try {
    const senderGuest = await registerGuest(
      baseUrl,
      rateRoom.code,
      "burst_sender",
      "p_burst_sender",
      "203.0.113.5",
      timeoutMs,
    );

    let sawClientSend429 = false;
    const pendingAckIds = [];
    for (let i = 0; i < MAX_CLIENT_SEND_PER_WINDOW + 3; i += 1) {
      const res = await postJson(
        baseUrl,
        "/api/room",
        {
          action: "client_send",
          code: rateRoom.code,
          senderId: senderGuest.senderId,
          clientToken: senderGuest.clientToken,
          payload: { type: "PING", playerId: senderGuest.playerId, ts: Date.now() + i },
        },
        { ip: senderGuest.ip, timeoutMs },
      );
      if (res.status === 200) {
        statusCounts[200] += 1;
        if (typeof res.body?.id === "string") {
          pendingAckIds.push(res.body.id);
        }
        // Periodically acknowledge inbox messages via host_poll so MAX_INBOX_PER_SENDER (10)
        // does not trigger INBOX_FULL before MAX_CLIENT_SEND_PER_WINDOW (20) triggers RATE_LIMITED.
        if (pendingAckIds.length >= 5) {
          await postJson(
            baseUrl,
            "/api/room",
            {
              action: "host_poll",
              code: rateRoom.code,
              hostToken: rateRoom.hostToken,
              ackIds: pendingAckIds.splice(0, pendingAckIds.length),
            },
            { ip: rateRoom.ip, timeoutMs },
          );
        }
      } else if (res.status === 429) {
        statusCounts[429] += 1;
        if (res.body?.error !== "RATE_LIMITED") {
          throw new Error(
            `Expected client_send 429 RATE_LIMITED, got body=${JSON.stringify(res.body)}`,
          );
        }
        assertRetryAfterHeader(res.headers, "client_send 429");
        sawClientSend429 = true;
        break;
      } else {
        throw new Error(`Unexpected status ${res.status} during client_send burst`);
      }
    }
    if (!sawClientSend429) {
      throw new Error("client_send burst did not trigger HTTP 429 RATE_LIMITED");
    }

    let sawClientPoll429 = false;
    for (let i = 0; i < MAX_CLIENT_POLL_PER_WINDOW + 3; i += 1) {
      const res = await postJson(
        baseUrl,
        "/api/room",
        {
          action: "client_poll",
          code: rateRoom.code,
          senderId: senderGuest.senderId,
          clientToken: senderGuest.clientToken,
        },
        { ip: senderGuest.ip, timeoutMs },
      );
      if (res.status === 200) {
        statusCounts[200] += 1;
      } else if (res.status === 429) {
        statusCounts[429] += 1;
        assertRetryAfterHeader(res.headers, "client_poll 429");
        sawClientPoll429 = true;
        break;
      } else {
        throw new Error(`Unexpected status ${res.status} during client_poll burst`);
      }
    }
    if (!sawClientPoll429) {
      throw new Error("client_poll burst did not trigger HTTP 429 RATE_LIMITED");
    }
  } finally {
    await closeRoom(baseUrl, tracker, rateRoom);
  }

  // 3D. 429 SSE_TOO_MANY_STREAMS (per-IP limit = 8) with Retry-After
  const perIpRoom = await openRoom(baseUrl, tracker, "203.0.113.6");
  const sharedSseIp = "203.0.113.7";
  const perIpStreams = [];
  try {
    const guests = [];
    for (let i = 0; i < DEFAULT_SSE_MAX_PER_IP_STREAMS + 1; i += 1) {
      const guest = await registerGuest(
        baseUrl,
        perIpRoom.code,
        `ip_lim_${i}`,
        `p_iplim_${i}`,
        syntheticIp(203, 0, 100 + i),
        timeoutMs,
      );
      guests.push(guest);
    }

    for (let i = 0; i < DEFAULT_SSE_MAX_PER_IP_STREAMS; i += 1) {
      const stream = await openSseStream(
        baseUrl,
        {
          role: "client",
          code: perIpRoom.code,
          senderId: guests[i].senderId,
          clientToken: guests[i].clientToken,
        },
        { ip: sharedSseIp, timeoutMs, tracker },
      );
      if (!stream.ok) {
        throw new Error(`Expected SSE stream ${i + 1}/8 to connect, got status=${stream.status}`);
      }
      statusCounts[200] += 1;
      perIpStreams.push(stream);
    }

    const ninth = await openSseStream(
      baseUrl,
      {
        role: "client",
        code: perIpRoom.code,
        senderId: guests[DEFAULT_SSE_MAX_PER_IP_STREAMS].senderId,
        clientToken: guests[DEFAULT_SSE_MAX_PER_IP_STREAMS].clientToken,
      },
      { ip: sharedSseIp, timeoutMs, tracker },
    );
    if (ninth.ok || ninth.status !== 429 || ninth.body?.error !== "SSE_TOO_MANY_STREAMS") {
      throw new Error(
        `Expected 429 SSE_TOO_MANY_STREAMS on 9th per-IP stream, got status=${ninth.status} body=${JSON.stringify(ninth.body)}`,
      );
    }
    assertRetryAfterHeader(ninth.headers, "SSE_TOO_MANY_STREAMS 429");
    statusCounts[429] += 1;
  } finally {
    await Promise.all(perIpStreams.map((s) => s.close()));
    await closeRoom(baseUrl, tracker, perIpRoom);
  }

  // 3E. 503 SSE_CAPACITY_EXCEEDED (global limit = 200) with Retry-After
  // Spread 200 streams across 6 rooms (<= 40 senders/room) and 25 distinct IPs (8/IP).
  const globalRoomsNeeded = Math.ceil(
    (DEFAULT_SSE_MAX_GLOBAL_STREAMS + 1) / (MAX_SENDERS_PER_ROOM - 4),
  );
  const globalRooms = [];
  const globalStreams = [];
  try {
    for (let r = 0; r < globalRoomsNeeded; r += 1) {
      const room = await openRoom(baseUrl, tracker, syntheticIp(203, 1, r + 1));
      globalRooms.push(room);
    }

    const guestConfigs = [];
    for (let i = 0; i < DEFAULT_SSE_MAX_GLOBAL_STREAMS + 1; i += 1) {
      const room = globalRooms[i % globalRooms.length];
      const streamIpIndex = Math.floor(i / DEFAULT_SSE_MAX_PER_IP_STREAMS);
      const streamIp = syntheticIp(203, 2, streamIpIndex + 1);
      guestConfigs.push({
        room,
        senderId: `gcap_${i}`,
        playerId: `p_gcap_${i}`,
        regIp: syntheticIp(203, 3, i + 1),
        streamIp,
      });
    }

    // Register all 201 guests in parallel batches of 25
    const registeredGuests = [];
    for (let i = 0; i < guestConfigs.length; i += 25) {
      const batch = guestConfigs.slice(i, i + 25);
      const results = await Promise.all(
        batch.map((cfg) =>
          registerGuest(
            baseUrl,
            cfg.room.code,
            cfg.senderId,
            cfg.playerId,
            cfg.regIp,
            timeoutMs,
          ).then((guest) => ({ ...guest, roomCode: cfg.room.code, streamIp: cfg.streamIp })),
        ),
      );
      registeredGuests.push(...results);
    }

    // Open 200 concurrent SSE streams in batches of 25
    for (let i = 0; i < DEFAULT_SSE_MAX_GLOBAL_STREAMS; i += 25) {
      const batch = registeredGuests.slice(i, Math.min(i + 25, DEFAULT_SSE_MAX_GLOBAL_STREAMS));
      const opened = await Promise.all(
        batch.map((guest) =>
          openSseStream(
            baseUrl,
            {
              role: "client",
              code: guest.roomCode,
              senderId: guest.senderId,
              clientToken: guest.clientToken,
            },
            { ip: guest.streamIp, timeoutMs, tracker },
          ),
        ),
      );
      for (const stream of opened) {
        if (!stream.ok) {
          throw new Error(
            `Expected global capacity stream to connect, got status=${stream.status} body=${JSON.stringify(stream.body)}`,
          );
        }
        statusCounts[200] += 1;
        globalStreams.push(stream);
      }
    }

    // 201st stream from a fresh IP must receive 503 SSE_CAPACITY_EXCEEDED + Retry-After
    const overflowGuest = registeredGuests[DEFAULT_SSE_MAX_GLOBAL_STREAMS];
    const overflowRes = await openSseStream(
      baseUrl,
      {
        role: "client",
        code: overflowGuest.roomCode,
        senderId: overflowGuest.senderId,
        clientToken: overflowGuest.clientToken,
      },
      { ip: overflowGuest.streamIp, timeoutMs, tracker },
    );
    if (
      overflowRes.ok ||
      overflowRes.status !== 503 ||
      overflowRes.body?.error !== "SSE_CAPACITY_EXCEEDED"
    ) {
      throw new Error(
        `Expected 503 SSE_CAPACITY_EXCEEDED on stream #201, got status=${overflowRes.status} body=${JSON.stringify(overflowRes.body)}`,
      );
    }
    assertRetryAfterHeader(overflowRes.headers, "SSE_CAPACITY_EXCEEDED 503");
    statusCounts[503] += 1;
  } finally {
    await Promise.all(globalStreams.map((s) => s.close()));
    await Promise.all(globalRooms.map((r) => closeRoom(baseUrl, tracker, r)));
  }

  return {
    statusCounts,
    verifiedCodes: [409, 429, 503],
    elapsedMs: Math.round(performance.now() - startedAt),
  };
}

/**
 * Scenario 4: Room-churn soak loop polling GET /api/ready.
 * Verifies clean room teardown (activeRooms === 0) and bounded heapUsedBytes.
 */
async function runSoakScenario(baseUrl, config, tracker) {
  const { soakCycles, soakBatchRooms, soakGuestsPerRoom, durationSec, timeoutMs, maxHeapGrowthMb } =
    config;

  const startedAt = performance.now();
  const baselineReady = await getReadySnapshot(baseUrl, timeoutMs);
  const baselineHeap = baselineReady.memory?.heapUsedBytes ?? 0;
  const baselineRss = baselineReady.memory?.rssBytes ?? 0;
  let peakHeap = baselineHeap;
  let peakRss = baselineRss;
  let totalRoomsCycled = 0;
  let cyclesCompleted = 0;
  let ipCounter = 1;

  const deadlineMs = durationSec > 0 ? startedAt + durationSec * 1000 : 0;

  while (true) {
    if (durationSec > 0) {
      if (performance.now() >= deadlineMs && cyclesCompleted > 0) {
        break;
      }
    } else if (cyclesCompleted >= soakCycles) {
      break;
    }

    const cycleIndex = cyclesCompleted;
    await Promise.all(
      Array.from({ length: soakBatchRooms }, async (_, rIdx) => {
        const hostIp = syntheticIp(10, 42, ipCounter++);
        const room = await openRoom(baseUrl, tracker, hostIp);
        const streams = [];
        try {
          const senderToPlayerId = {};
          for (let g = 0; g < soakGuestsPerRoom; g += 1) {
            const guestIp = syntheticIp(10, 43, ipCounter++);
            const senderId = `soak_c${cycleIndex}_r${rIdx}_g${g}`;
            const playerId = `p_sc${cycleIndex}_r${rIdx}_g${g}`;
            const guest = await registerGuest(
              baseUrl,
              room.code,
              senderId,
              playerId,
              guestIp,
              timeoutMs,
            );
            senderToPlayerId[senderId] = playerId;

            const stream = await openSseStream(
              baseUrl,
              {
                role: "client",
                code: room.code,
                senderId: guest.senderId,
                clientToken: guest.clientToken,
              },
              { ip: guestIp, timeoutMs, tracker },
            );
            if (!stream.ok) {
              throw new Error(`Soak SSE stream rejected: status=${stream.status}`);
            }
            streams.push(stream);
          }

          const bRes = await postJson(
            baseUrl,
            "/api/room",
            {
              action: "host_broadcast",
              code: room.code,
              hostToken: room.hostToken,
              serverNow: Date.now(),
              baseRoom: {
                code: room.code,
                version: 1,
                phase: "lobby",
                round: 1,
              },
              playerCurrentSubmissions: {},
              senderToPlayerId,
            },
            { ip: hostIp, timeoutMs },
          );
          if (bRes.status !== 200 || bRes.body?.ok !== true) {
            throw new Error(`Soak host_broadcast failed: status=${bRes.status}`);
          }
        } finally {
          await Promise.all(streams.map((s) => s.close()));
          await closeRoom(baseUrl, tracker, room);
        }
      }),
    );

    totalRoomsCycled += soakBatchRooms;
    cyclesCompleted += 1;

    const sample = await getReadySnapshot(baseUrl, timeoutMs);
    peakHeap = Math.max(peakHeap, sample.memory?.heapUsedBytes ?? 0);
    peakRss = Math.max(peakRss, sample.memory?.rssBytes ?? 0);
  }

  // Poll /api/ready briefly to confirm activeRooms returns to 0 after teardown
  let finalReady = await getReadySnapshot(baseUrl, timeoutMs);
  for (let i = 0; i < 10 && (finalReady.store?.activeRooms ?? 0) > 0; i += 1) {
    await delay(100);
    finalReady = await getReadySnapshot(baseUrl, timeoutMs);
  }

  const finalActiveRooms = finalReady.store?.activeRooms ?? -1;
  const finalHeap = finalReady.memory?.heapUsedBytes ?? 0;
  const finalRss = finalReady.memory?.rssBytes ?? 0;
  const heapDeltaBytes = finalHeap - baselineHeap;
  const heapGrowthMb = formatMb(heapDeltaBytes);

  if (finalActiveRooms !== 0) {
    throw new Error(
      `Room leak detected after soak teardown: /api/ready reported activeRooms=${finalActiveRooms} (expected 0)`,
    );
  }

  if (heapGrowthMb > maxHeapGrowthMb) {
    throw new Error(
      `Server heap growth ${heapGrowthMb} MiB exceeded bound ${maxHeapGrowthMb} MiB (baseline=${formatMb(baselineHeap)} MiB, final=${formatMb(finalHeap)} MiB, peak=${formatMb(peakHeap)} MiB)`,
    );
  }

  return {
    cyclesCompleted,
    totalRoomsCycled,
    finalActiveRooms,
    memoryMb: {
      baselineHeap: formatMb(baselineHeap),
      peakHeap: formatMb(peakHeap),
      finalHeap: formatMb(finalHeap),
      heapDelta: heapGrowthMb,
      baselineRss: formatMb(baselineRss),
      peakRss: formatMb(peakRss),
      finalRss: formatMb(finalRss),
    },
    elapsedMs: Math.round(performance.now() - startedAt),
  };
}

async function terminateChildProcess(child) {
  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }

  await new Promise((resolveExit) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(forceKillTimer);
      resolveExit();
    };

    child.once("exit", finish);
    child.once("close", finish);

    const forceKillTimer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill("SIGKILL");
        } catch {
          // benign-catch: child process may have exited between check and kill
        }
      }
      finish();
    }, SHUTDOWN_GRACE_MS);
    forceKillTimer.unref?.();

    try {
      child.kill("SIGTERM");
    } catch {
      // benign-catch: child process may already have exited
      finish();
    }
  });
}

async function executeScenarios(baseUrl, config, logger) {
  const tracker = new ResourceTracker(baseUrl, config.timeoutMs);
  const summary = {
    mode: config.mode,
    target: baseUrl,
    scenarios: {},
  };

  try {
    if (config.mode !== "soak") {
      logger.log(
        `[load-relay] Running Scenario 1/4: Multi-room SSE fan-out (${config.rooms} rooms x ${config.guests} guests)...`,
      );
      summary.scenarios.fanout = await runFanoutScenario(baseUrl, config, tracker);
      logger.log(`[load-relay] PASS fanout: ${JSON.stringify(summary.scenarios.fanout)}`);

      logger.log(
        "[load-relay] Running Scenario 2/4: Stalled TCP socket backpressure eviction (>64 KiB)...",
      );
      summary.scenarios.backpressure = await runBackpressureScenario(baseUrl, config, tracker);
      logger.log(
        `[load-relay] PASS backpressure: ${JSON.stringify(summary.scenarios.backpressure)}`,
      );

      logger.log(
        "[load-relay] Running Scenario 3/4: Burst 409 / 429 / 503 rate-limit & SSE capacity checks...",
      );
      summary.scenarios.burstLimits = await runBurstLimitsScenario(baseUrl, config, tracker);
      logger.log(`[load-relay] PASS burstLimits: ${JSON.stringify(summary.scenarios.burstLimits)}`);
    }

    const stepLabel = config.mode === "soak" ? "Soak" : "Scenario 4/4";
    logger.log(`[load-relay] Running ${stepLabel}: Room-churn soak & /api/ready memory check...`);
    summary.scenarios.soak = await runSoakScenario(baseUrl, config, tracker);
    logger.log(`[load-relay] PASS soak: ${JSON.stringify(summary.scenarios.soak)}`);

    return summary;
  } finally {
    await tracker.closeAll();
  }
}

export async function runLoadHarness(config, logger = console) {
  const overallStart = performance.now();

  if (config.url) {
    logger.log(`[load-relay] Targeting remote server at ${config.url} (mode=${config.mode})`);
    await waitForServerReady(config.url, null, config.timeoutMs);
    const summary = await executeScenarios(config.url, config, logger);
    summary.totalElapsedMs = Math.round(performance.now() - overallStart);
    logger.log(`[load-relay] ALL CHECKS PASSED in ${summary.totalElapsedMs}ms`);
    return summary;
  }

  if (!existsSync(config.serverEntry)) {
    throw new Error(
      `Compiled server entrypoint not found at ${config.serverEntry}. Run "npm run build" first.`,
    );
  }

  const port = await allocateEphemeralPort("127.0.0.1");
  const baseUrl = `http://127.0.0.1:${port}`;

  let stdoutBuffer = "";
  let stderrBuffer = "";
  let exitInfo = null;
  let spawnError = null;

  const child = spawn(process.execPath, [config.serverEntry], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      PORT: String(port),
      RELAY_LOG_LEVEL: process.env["RELAY_LOG_LEVEL"] ?? "error",
      SERVER_LOG_LEVEL: process.env["SERVER_LOG_LEVEL"] ?? "error",
      HEALTH_LOG_LEVEL: process.env["HEALTH_LOG_LEVEL"] ?? "error",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  child.stdout?.on("data", (chunk) => {
    stdoutBuffer = appendCapped(stdoutBuffer, chunk.toString("utf8"));
  });
  child.stderr?.on("data", (chunk) => {
    stderrBuffer = appendCapped(stderrBuffer, chunk.toString("utf8"));
  });
  child.once("error", (err) => {
    spawnError = err;
  });
  child.once("exit", (code, signal) => {
    exitInfo = { code, signal };
  });

  const handleSignal = (signal) => {
    try {
      child.kill("SIGTERM");
    } catch {
      // benign-catch: child process may already have exited during signal forwarding
    }
    process.exitCode = signal === "SIGINT" ? 130 : 143;
  };

  process.once("SIGINT", handleSignal);
  process.once("SIGTERM", handleSignal);

  const formatChildOutput = () => {
    const parts = [];
    if (stderrBuffer.trim()) parts.push(`stderr:\n${stderrBuffer.trim()}`);
    if (stdoutBuffer.trim()) parts.push(`stdout:\n${stdoutBuffer.trim()}`);
    return parts.length > 0 ? `\n${parts.join("\n")}` : "";
  };

  const abortIfChildExited = () => {
    if (spawnError) {
      throw new Error(
        `Failed to spawn server process: ${spawnError.message}${formatChildOutput()}`,
      );
    }
    if (exitInfo !== null) {
      throw new Error(
        `Server process exited prematurely (code=${String(exitInfo.code)}, signal=${String(exitInfo.signal)})${formatChildOutput()}`,
      );
    }
  };

  try {
    logger.log(
      `[load-relay] Starting compiled server on ${baseUrl} (${config.serverEntry}, mode=${config.mode})`,
    );
    await waitForServerReady(baseUrl, abortIfChildExited, config.timeoutMs);
    const summary = await executeScenarios(baseUrl, config, logger);
    summary.totalElapsedMs = Math.round(performance.now() - overallStart);
    logger.log(`[load-relay] ALL CHECKS PASSED in ${summary.totalElapsedMs}ms`);
    return summary;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`${message}${formatChildOutput()}`);
  } finally {
    process.removeListener("SIGINT", handleSignal);
    process.removeListener("SIGTERM", handleSignal);
    await terminateChildProcess(child);
  }
}

const isMainModule =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isMainModule) {
  try {
    const config = parseCliArgs(process.argv.slice(2));
    await runLoadHarness(config, console);
  } catch (err) {
    console.error(`[load-relay] FAIL: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  }
}
