// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoomState } from "@/engine/room";
import { resetI18nForTests, setLocale, t } from "@/i18n";
import type { Player, RoomState } from "@/types";
import { createInvitePanel } from "./components/invitePanel";
import { renderMaskedValue, syncSwitchButton } from "./dom";
import { openRoomInviteModal } from "./modals";
import { openStatsBackupModal } from "./modals/statsBackupModal";
import { createInputScreen } from "./screens/input";
import { createLobbyScreen } from "./screens/lobby";

vi.mock("qrcode", () => ({
  default: {
    toDataURL: vi.fn(async () => "data:image/png;base64,MOCK_QR"),
  },
}));

vi.mock("canvas-confetti", () => {
  const confettiFn = Object.assign(
    vi.fn(() => null),
    { reset: vi.fn() },
  );
  const confettiMock = Object.assign(confettiFn, {
    create: vi.fn(() => confettiFn),
  });
  return {
    default: confettiMock,
  };
});

/**
 * ARIA 1.2 roles that prohibit author-supplied accessible names (`aria-label` / `aria-labelledby`).
 * See WAI-ARIA 1.2 §5.2.8.5 (Name Prohibited) and axe-core `aria-prohibited-attr`.
 */
const NAMING_PROHIBITED_ROLES = new Set([
  "caption",
  "code",
  "deletion",
  "emphasis",
  "generic",
  "insertion",
  "mark",
  "none",
  "paragraph",
  "presentation",
  "strong",
  "subscript",
  "suggestion",
  "superscript",
  "term",
  "time",
]);

/**
 * Implicit HTML element roles whose ARIA 1.2 role prohibits `aria-label` / `aria-labelledby`.
 */
const IMPLICIT_PROHIBITED_TAG_ROLES: Readonly<Record<string, string>> = {
  b: "generic",
  bdi: "generic",
  bdo: "generic",
  caption: "caption",
  code: "code",
  data: "generic",
  del: "deletion",
  div: "generic",
  em: "emphasis",
  hgroup: "generic",
  i: "generic",
  ins: "insertion",
  mark: "mark",
  p: "paragraph",
  pre: "generic",
  q: "generic",
  samp: "generic",
  small: "generic",
  span: "generic",
  strong: "strong",
  sub: "subscript",
  sup: "superscript",
  time: "time",
  u: "generic",
};

interface ProhibitedAriaNameViolation {
  readonly element: HTMLElement;
  readonly id: string;
  readonly role: string;
  readonly attribute: "aria-label" | "aria-labelledby";
}

function resolveAriaRole(el: HTMLElement): string | null {
  const explicitRole = el.getAttribute("role")?.trim().toLowerCase().split(/\s+/)[0];
  if (explicitRole) {
    return explicitRole;
  }
  return IMPLICIT_PROHIBITED_TAG_ROLES[el.tagName.toLowerCase()] ?? null;
}

/**
 * Audits a rendered DOM subtree for `aria-label` or `aria-labelledby` attributes placed
 * on elements whose explicit or implicit ARIA 1.2 role prohibits naming.
 */
function findProhibitedAriaNameViolations(root: HTMLElement): ProhibitedAriaNameViolation[] {
  const violations: ProhibitedAriaNameViolation[] = [];
  const candidates = root.querySelectorAll<HTMLElement>("[aria-label], [aria-labelledby]");

  for (const el of candidates) {
    const role = resolveAriaRole(el);
    if (!role || !NAMING_PROHIBITED_ROLES.has(role)) {
      continue;
    }
    const id = el.id ? `#${el.id}` : el.tagName.toLowerCase();
    if (el.hasAttribute("aria-label")) {
      violations.push({ element: el, id, role, attribute: "aria-label" });
    }
    if (el.hasAttribute("aria-labelledby")) {
      violations.push({ element: el, id, role, attribute: "aria-labelledby" });
    }
  }

  return violations;
}

function makePlayer(overrides: Partial<Player> & { id: string; nickname: string }): Player {
  return {
    score: 0,
    isBot: false,
    isHost: false,
    connected: true,
    joinedMidRound: false,
    ready: false,
    streak: 0,
    validRounds: 0,
    firstPlaceCount: 0,
    bestRarityCount: null,
    ...overrides,
  };
}

function makeInputRoom(): RoomState {
  const room = createRoomState("ARIA1", {
    country: "IL",
    hostPlays: true,
    roundDurationSec: 30,
  });
  room.phase = "input";
  room.round = 1;
  room.constraint = "unisex";
  room.roundRemainingMs = 30_000;
  room.roundTotalDurationMs = 30_000;
  room.players["host_1"] = makePlayer({
    id: "host_1",
    nickname: "Host",
    isHost: true,
  });
  return room;
}

describe("ARIA 1.2 naming-prohibited role guardrail & constant switch accessible names", () => {
  let root: HTMLDivElement;

  beforeEach(async () => {
    document.body.innerHTML = "";
    window.localStorage.clear();
    window.sessionStorage.clear();
    resetI18nForTests();
    await setLocale("en", { persist: false });
    root = document.createElement("div");
    document.body.appendChild(root);
  });

  afterEach(() => {
    document.body.innerHTML = "";
    window.localStorage.clear();
    window.sessionStorage.clear();
    resetI18nForTests();
    vi.restoreAllMocks();
  });

  it("flags aria-label and aria-labelledby on naming-prohibited roles while allowing named landmarks and widgets", () => {
    const fixture = document.createElement("div");
    fixture.innerHTML = `
      <div id="bad-div" aria-label="Bad generic">Text</div>
      <code id="bad-code" aria-label="Bad code">NMS1-ABC</code>
      <p id="bad-p" aria-labelledby="heading">Paragraph</p>
      <strong id="bad-strong" aria-label="Bad strong">Bold</strong>
      <em id="bad-em" aria-label="Bad em">Italic</em>
      <span id="bad-explicit-generic" role="generic" aria-label="Explicit generic">Span</span>
      <button id="ok-btn" type="button" aria-label="Copy code">Copy</button>
      <div id="ok-region" role="region" aria-label="Game status">Status</div>
      <div id="ok-radiogroup" role="radiogroup" aria-label="Restore mode"></div>
      <section id="ok-section" aria-labelledby="heading">Section</section>
      <h2 id="heading">Heading</h2>
    `;

    const violations = findProhibitedAriaNameViolations(fixture);
    expect(violations.map((v) => `${v.id}:${v.role}:${v.attribute}`)).toEqual([
      "#bad-div:generic:aria-label",
      "#bad-code:code:aria-label",
      "#bad-p:paragraph:aria-labelledby",
      "#bad-strong:strong:aria-label",
      "#bad-em:emphasis:aria-label",
      "#bad-explicit-generic:generic:aria-label",
    ]);
  });

  it("syncSwitchButton enforces role='switch', updates aria-checked, removes aria-pressed, and preserves constant aria-label", () => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.setAttribute("aria-pressed", "true");

    syncSwitchButton(btn, { checked: false, ariaLabel: "Allow spectators", title: "Spectators" });
    expect(btn.getAttribute("role")).toBe("switch");
    expect(btn.hasAttribute("aria-pressed")).toBe(false);
    expect(btn.getAttribute("aria-checked")).toBe("false");
    expect(btn.getAttribute("aria-label")).toBe("Allow spectators");
    expect(btn.getAttribute("title")).toBe("Spectators");

    syncSwitchButton(btn, { checked: true, ariaLabel: "Allow spectators" });
    expect(btn.getAttribute("role")).toBe("switch");
    expect(btn.getAttribute("aria-checked")).toBe("true");
    expect(btn.getAttribute("aria-label")).toBe("Allow spectators");

    expect(() => syncSwitchButton(null, { checked: true, ariaLabel: "No-op" })).not.toThrow();
  });

  it("renderMaskedValue pairs aria-hidden glyphs with an .sr-only accessible label", () => {
    const container = document.createElement("div");
    container.replaceChildren(renderMaskedValue("••••", "Room code hidden"));

    expect(container.hasAttribute("aria-label")).toBe(false);
    const glyphSpan = container.querySelector<HTMLElement>('[aria-hidden="true"]');
    const srSpan = container.querySelector<HTMLElement>(".sr-only");
    expect(glyphSpan?.textContent).toBe("••••");
    expect(srSpan?.textContent).toBe("Room code hidden");
  });

  it("audits Daily Challenge Input screen (regular & archive) with zero prohibited ARIA naming attributes", async () => {
    for (const locale of ["he", "en"] as const) {
      await setLocale(locale, { persist: false });
      for (const isArchive of [false, true]) {
        const view = createInputScreen(
          makeInputRoom(),
          "host",
          "host_1",
          {
            onSubmitGuess: vi.fn(() => true),
            onFinishRoundEarly: vi.fn(),
            onKickPlayer: vi.fn(),
          },
          {
            soloMode: true,
            locale,
            dailyChallenge: {
              dateKey: "2026-12-30",
              puzzleNumber: 42,
              isArchive,
            },
          },
        );
        root.appendChild(view.element);

        expect(findProhibitedAriaNameViolations(view.element)).toEqual([]);
        const badge = view.element.querySelector<HTMLElement>("#input-daily-badge");
        expect(badge).not.toBeNull();
        expect(badge?.hasAttribute("aria-label")).toBe(false);
        expect(badge?.getAttribute("role")).toBeNull();
        expect(badge?.querySelector("bdi")?.getAttribute("dir")).toBe("ltr");
        expect(badge?.querySelector("bdi")?.textContent).toBe("#42");

        view.dispose();
        view.element.remove();
      }
    }
  });

  it("audits Host Lobby and Room Invite modal (unmasked & masked) with zero prohibited ARIA naming attributes", async () => {
    for (const locale of ["he", "en"] as const) {
      await setLocale(locale, { persist: false });
      const room = createRoomState("GRD99", { country: "IL", hostPlays: true });
      room.players["host_1"] = makePlayer({ id: "host_1", nickname: "Host", isHost: true });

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
          onNotify: vi.fn(),
          onToggleHideRoomCode: vi.fn(),
        },
        { hideRoomCode: false },
      );
      root.appendChild(lobby.element);
      expect(findProhibitedAriaNameViolations(lobby.element)).toEqual([]);

      lobby.setHideRoomCode?.(true);
      expect(findProhibitedAriaNameViolations(lobby.element)).toEqual([]);
      const lobbyCode = lobby.element.querySelector<HTMLElement>("#lobby-room-code")!;
      expect(lobbyCode.hasAttribute("aria-label")).toBe(false);
      expect(lobbyCode.querySelector('[aria-hidden="true"]')?.textContent).toBe("••••");
      expect(lobbyCode.querySelector(".sr-only")?.textContent).toBe(t("vHcMaskA"));

      lobby.dispose();
      lobby.element.remove();

      const modal = openRoomInviteModal(root, {
        roomCode: "GRD99",
        baseUrl: "https://namesis.app/",
        country: "IL",
        canToggleLock: true,
        isLocked: false,
        onToggleLock: vi.fn(),
        canToggleSpectators: true,
        allowSpectators: true,
        onToggleSpectators: vi.fn(),
        hideRoomCode: true,
        onToggleHideRoomCode: vi.fn(),
        onNotify: vi.fn(),
      });

      expect(findProhibitedAriaNameViolations(modal.element)).toEqual([]);
      const modalCode = modal.element.querySelector<HTMLElement>("#modal-invite-room-code")!;
      expect(modalCode.hasAttribute("aria-label")).toBe(false);
      expect(modalCode.querySelector('[aria-hidden="true"]')?.textContent).toBe("••••");
      expect(modalCode.querySelector(".sr-only")?.textContent).toBe(t("vHcMaskA"));

      modal.close();
    }
  });

  it("audits Stats Backup modal with zero prohibited ARIA naming attributes and exposes .sr-only label beside #backup-transfer-code-value", async () => {
    for (const locale of ["he", "en"] as const) {
      await setLocale(locale, { persist: false });
      const modal = openStatsBackupModal(root, {});

      expect(findProhibitedAriaNameViolations(modal.element)).toEqual([]);

      const codeEl = modal.element.querySelector<HTMLElement>("#backup-transfer-code-value")!;
      expect(codeEl).not.toBeNull();
      expect(codeEl.tagName).toBe("CODE");
      expect(codeEl.hasAttribute("aria-label")).toBe(false);
      expect(codeEl.hasAttribute("aria-labelledby")).toBe(false);

      const srLabel = codeEl.parentElement?.querySelector<HTMLElement>(".sr-only");
      expect(srLabel).not.toBeNull();
      expect(srLabel?.textContent).toBe(t("modals.backup.transferCodeValueAria"));

      modal.close();
    }
  });

  it("keeps all InvitePanel role='switch' controls (lock, spectators, hide code) constant across state changes in EN and HE", async () => {
    for (const locale of ["he", "en"] as const) {
      await setLocale(locale, { persist: false });
      let isLocked = false;
      let allowSpectators = true;
      let hideRoomCode = false;

      const panel = createInvitePanel({
        roomCode: "SWC42",
        baseUrl: "https://namesis.app/",
        canToggleLock: true,
        isLocked,
        onToggleLock: () => {
          isLocked = !isLocked;
          panel.update(
            "SWC42",
            "https://namesis.app/",
            isLocked,
            allowSpectators,
            undefined,
            hideRoomCode,
          );
        },
        canToggleSpectators: true,
        allowSpectators,
        onToggleSpectators: () => {
          allowSpectators = !allowSpectators;
          panel.update(
            "SWC42",
            "https://namesis.app/",
            isLocked,
            allowSpectators,
            undefined,
            hideRoomCode,
          );
        },
        hideRoomCode,
        onToggleHideRoomCode: () => {
          hideRoomCode = !hideRoomCode;
          panel.update(
            "SWC42",
            "https://namesis.app/",
            isLocked,
            allowSpectators,
            undefined,
            hideRoomCode,
          );
        },
        onNotify: vi.fn(),
        ids: {
          lockToggleBtn: "test-switch-lock",
          spectatorsToggleBtn: "test-switch-spectators",
          hideCodeToggleBtn: "test-switch-hide",
        },
      });
      root.appendChild(panel.element);

      const expectedSwitches: ReadonlyArray<{ id: string; label: string }> = [
        { id: "#test-switch-lock", label: t("nav.lockRoom") },
        { id: "#test-switch-spectators", label: t("vSp") },
        { id: "#test-switch-hide", label: t("vHc") },
      ];

      for (const { id, label } of expectedSwitches) {
        const btn = panel.element.querySelector<HTMLButtonElement>(id)!;
        expect(btn).not.toBeNull();
        expect(btn.getAttribute("role")).toBe("switch");
        const initialChecked = btn.getAttribute("aria-checked");
        expect(btn.getAttribute("aria-label")).toBe(label);
        expect(btn.textContent?.trim()).toBe(label);

        btn.click();
        expect(btn.getAttribute("role")).toBe("switch");
        expect(btn.getAttribute("aria-checked")).toBe(initialChecked === "true" ? "false" : "true");
        expect(btn.getAttribute("aria-label")).toBe(label);
        expect(btn.textContent?.trim()).toBe(label);

        btn.click();
        expect(btn.getAttribute("aria-checked")).toBe(initialChecked);
        expect(btn.getAttribute("aria-label")).toBe(label);
      }

      panel.dispose();
      panel.element.remove();

      // Also verify #btn-modal-allow-spectators inside Room Invite modal
      let modalSpectators = true;
      const modal = openRoomInviteModal(root, {
        roomCode: "SWC42",
        baseUrl: "https://namesis.app/",
        canToggleSpectators: true,
        allowSpectators: modalSpectators,
        onToggleSpectators: () => {
          modalSpectators = !modalSpectators;
          modal.updateSpectatorsAllowed(modalSpectators);
        },
        onNotify: vi.fn(),
      });

      const modalSpectatorsBtn = modal.element.querySelector<HTMLButtonElement>(
        "#btn-modal-allow-spectators",
      )!;
      expect(modalSpectatorsBtn.getAttribute("role")).toBe("switch");
      expect(modalSpectatorsBtn.getAttribute("aria-checked")).toBe("true");
      expect(modalSpectatorsBtn.getAttribute("aria-label")).toBe(t("vSp"));

      modalSpectatorsBtn.click();
      expect(modalSpectatorsBtn.getAttribute("aria-checked")).toBe("false");
      expect(modalSpectatorsBtn.getAttribute("aria-label")).toBe(t("vSp"));

      modalSpectatorsBtn.click();
      expect(modalSpectatorsBtn.getAttribute("aria-checked")).toBe("true");
      expect(modalSpectatorsBtn.getAttribute("aria-label")).toBe(t("vSp"));

      modal.close();
    }
  });
});
