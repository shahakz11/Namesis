# 0001: Hybrid Host-Authoritative Multiplayer Transport

- **Status:** Accepted *(retroactive record of shipped architecture)*
- **Date:** 2027-01-01
- **Scope:** `src/network/`, `server/room.ts`, `server/roomStream.ts`, `server/store.ts`

## Context

Namesis is a real-time party game hosted on a shared screen (TV, laptop, or projector) while players join from phones via QR code or a 5-character room code. Sessions happen on home Wi-Fi, cellular networks, corporate/school firewalls that block UDP or WebRTC ICE candidates, and occasionally across multiple tabs in the same browser during solo testing or demos.

Because each round requires secret player guesses until reveal (to prevent copying or intentional collisions), room state cannot simply be broadcast raw to every participant. At the same time, keeping the game playable with zero login and minimal server infrastructure cost requires avoiding a heavy stateful game-simulation backend.

## Decision Drivers

- **Zero-install, cross-network reliability:** Players on restrictive cellular NATs or corporate firewalls must be able to join and stay synchronized even when WebRTC fails.
- **Secret-guess wire privacy:** Active-round submissions must not leak to other players before the host reveals round results.
- **Low infrastructure cost & stateless scaling:** Cloud Run instances should scale down cleanly and support multi-instance horizontal scaling via Redis when needed.
- **Host continuity:** Temporary network blips or host disconnects should recover cleanly, including host supersession/failover via epochs.
- **Instant local multi-tab play:** Same-browser tabs should connect immediately without external signaling.

## Considered Options

1. **3-tier host-authoritative transport (`BroadcastChannel` + PeerJS WebRTC + HTTPS/SSE/Redis relay) (Chosen):** The host browser owns canonical `RoomState` and sanitizes per-player snapshots; clients connect over `BroadcastChannel` for same-browser tabs, PeerJS WebRTC data channels for direct P2P, or the `/api/room` HTTP + `/api/room/stream` SSE relay backed by Redis (`ioredis`) or an in-memory adapter.
2. **WebRTC-only (PeerJS without server relay):** Eliminates relay server complexity, but fails unpredictably behind symmetric NATs, restrictive mobile carriers, and corporate firewalls unless paired with costly managed TURN servers.
3. **Server-authoritative WebSocket backend:** Centralizes game state on the server, but requires duplicating game engine/dataset evaluation server-side, breaks static-only hosting compatibility, and increases persistent stateful connection overhead.
4. **HTTP short-polling relay only:** Works through firewalls, but introduces higher round-trip latency and unnecessary request volume compared to SSE push streaming with polling fallback.

## Decision Outcome

Chosen option: **3-tier host-authoritative transport** across `BroadcastChannel`, PeerJS WebRTC, and an HTTPS/SSE/Redis relay.

- **Host-authoritative state with per-peer sanitization:** The host runs the game engine locally and sanitizes `RoomState` into `SanitizedRoomState` per recipient so secret submissions are hidden during input phases.
- **Tier 1 — Same-browser local channel (`src/network/hostLocalChannel.ts`):** Uses `BroadcastChannel` (`BROADCAST_CHANNEL_NAME`) for instant zero-network local multi-tab sessions.
- **Tier 2 — Direct WebRTC P2P (`src/network/hostPeerChannel.ts`):** Uses PeerJS data channels with strict payload validation (`isWithinPeerPayloadLimits`, `isValidClientMessage`) and bounded concurrent connections (`MAX_PLAYERS_PER_ROOM * 2`).
- **Tier 3 — HTTPS/SSE/Redis relay (`src/network/hostRelayChannel.ts`, `server/room.ts`, `server/roomStream.ts`, `server/store.ts`):** Provides firewall-friendly HTTP `POST /api/room` messaging and `POST /api/room/stream` Server-Sent Events push (with 20s keepalives, catch-up sync, host epoch supersession, and adaptive polling fallback when SSE drops). `server/store.ts` supports Redis (`ioredis`) for multi-instance production and a bounded in-memory adapter (`server/room/memoryStore.ts`) for local development.

## Consequences

### Positive

- Players connect reliably across home Wi-Fi, cellular networks, strict firewalls, and local browser tabs without requiring paid TURN infrastructure.
- Game rules and country dataset lookups remain client-side, keeping the Node.js server lightweight and focused on relay routing, auth/rate limits, and static serving.
- Secret-guess privacy is enforced consistently across all three transports via host-side sanitization and server-side broadcast projection (`projectBroadcastEventForClient`).

### Negative

- Maintaining three transport implementations (`hostLocalChannel`, `hostPeerChannel`, `hostRelayChannel`) and client counterparts increases coordination surface area and test matrix size.
- Host-authoritative design requires explicit reconnect, room-code conflict rotation, and host-failover (`hostEpoch`) logic when the host tab sleeps or drops.
- Cloud Run deployments need a long request timeout (`--timeout=3600s` in `.github/workflows/deploy.yml`) to keep SSE streams open cleanly.

## Code References

- `src/network/hostRelayChannel.ts` — Host-side HTTPS/SSE relay channel, adaptive polling fallback, and host supersession handling
- `src/network/hostLocalChannel.ts` — Same-browser `BroadcastChannel` host transport
- `src/network/hostPeerChannel.ts` — PeerJS WebRTC host transport and payload validation
- `src/network/relayStream.ts` — Client/host SSE stream controller
- `server/room.ts` — `/api/room` HTTP relay actions, auth, quotas, and broadcast projection
- `server/roomStream.ts` — `/api/room/stream` SSE push manager (`DEFAULT_SSE_KEEPALIVE_INTERVAL_MS = 20_000`)
- `server/roomEventBus.ts` — In-process pub/sub event bus bridging HTTP relay writes to active SSE streams
- `server/store.ts` — Redis (`ioredis`) and fallback relay store abstraction (`RelayStoreAdapter`)
- `server/room/memoryStore.ts` — Bounded in-memory relay store adapter for local/single-instance runs
