/**
 * Vitest setup helper that pre-registers deferred UI & transport modules in the
 * lazy loader cache inside `beforeAll` (after per-file `vi.mock(...)` hoisting)
 * so existing synchronous DOM/unit tests and their `vi.mock` overrides continue
 * to run without modification, while production builds keep all dynamic
 * `import()` boundaries intact.
 *
 * Async chunk loading, generation guards, and error fallbacks are explicitly
 * tested in `tests/async-chunks.test.ts` after calling `resetLoadedDeferredModules()`.
 */

import { afterEach, beforeAll, beforeEach, vi } from "vitest";
import { registerHeCatalog } from "@/i18n";
import { deferredHeCatalog } from "@/i18n/deferredHe";
import { attachDiagnosticsModule, attachErrorReporterModule } from "@/telemetry/bootBridge";
import { registerLoadedDeferredModules } from "@/ui/lazyModules";

const { qrToDataUrlMock, confettiFn, confettiResetMock, confettiCreateMock } = vi.hoisted(() => {
  const qrToDataUrl = vi.fn(async () => "data:image/png;base64,MOCK_QR");
  const reset = vi.fn();
  const fn = Object.assign(
    vi.fn(() => null),
    { reset },
  );
  const create = vi.fn(() => fn);
  return {
    qrToDataUrlMock: qrToDataUrl,
    confettiFn: fn,
    confettiResetMock: reset,
    confettiCreateMock: create,
  };
});

// Default hermetic mocks for qrcode & canvas-confetti across all jsdom tests
vi.mock("qrcode", () => ({
  default: {
    toDataURL: qrToDataUrlMock,
  },
}));

vi.mock("canvas-confetti", () => {
  const confettiMock = Object.assign(confettiFn, {
    create: confettiCreateMock,
  });
  return {
    default: confettiMock,
  };
});

// Prevent jsdom tests that exercise real HostTransport/ClientTransport over
// BroadcastChannel from opening live outbound WebSockets to PeerJS cloud
// signaling (which also triggers Node 22 undici Event/jsdom Event mismatch).
vi.mock("peerjs", () => ({
  default: class InertTestPeer {
    readonly id?: string;
    destroyed = false;
    disconnected = false;

    constructor(idOrOptions?: string | Record<string, unknown>) {
      this.id = typeof idOrOptions === "string" ? idOrOptions : undefined;
    }

    connect() {
      return {
        peer: "",
        open: false,
        send: () => {},
        close: () => {},
        on() {
          return this;
        },
      };
    }

    reconnect(): void {}

    destroy(): void {
      this.destroyed = true;
    }

    on() {
      return this;
    }
  },
}));

const openModalDialogs: HTMLDialogElement[] = [];

const onTestEscape = (ev: KeyboardEvent): void => {
  if (ev.key !== "Escape") return;
  for (let i = openModalDialogs.length - 1; i >= 0; i -= 1) {
    const dlg = openModalDialogs[i];
    if (!dlg?.isConnected || !dlg.hasAttribute("open")) continue;
    const cancelEv = new Event("cancel", { cancelable: true });
    dlg.dispatchEvent(cancelEv);
    if (!cancelEv.defaultPrevented && typeof dlg.close === "function") {
      dlg.close();
    }
    break;
  }
};

beforeEach(() => {
  qrToDataUrlMock.mockImplementation(async () => "data:image/png;base64,MOCK_QR");
  confettiFn.mockImplementation(() => null);
  confettiResetMock.mockImplementation(() => {});
  confettiCreateMock.mockImplementation(() => confettiFn);

  if (typeof HTMLDialogElement !== "undefined") {
    const dialogProto = HTMLDialogElement.prototype as HTMLDialogElement & {
      showModal?: () => void;
      close?: () => void;
    };
    if (typeof dialogProto.showModal !== "function") {
      dialogProto.showModal = function showModal(this: HTMLDialogElement) {
        this.setAttribute("open", "");
        if (!openModalDialogs.includes(this)) {
          openModalDialogs.push(this);
        }
      };
    }
    if (typeof dialogProto.close !== "function") {
      dialogProto.close = function close(this: HTMLDialogElement) {
        const wasOpen = this.hasAttribute("open");
        this.removeAttribute("open");
        const idx = openModalDialogs.indexOf(this);
        if (idx >= 0) openModalDialogs.splice(idx, 1);
        if (wasOpen) {
          this.dispatchEvent(new Event("close"));
        }
      };
    }
    if (typeof document !== "undefined") {
      document.addEventListener("keydown", onTestEscape);
    }
  }
});

afterEach(() => {
  if (typeof document !== "undefined") {
    document.removeEventListener("keydown", onTestEscape);
  }
  openModalDialogs.length = 0;
});

beforeAll(async () => {
  registerHeCatalog(deferredHeCatalog);
  const [
    lobby,
    countdown,
    input,
    results,
    podium,
    howToPlayModal,
    iosInstallGuideModal,
    hostShortcutsModal,
    dailySummaryModal,
    statsBackupModal,
    dailyHubModal,
    nameExplorerModal,
    roomModals,
    hostTransportMod,
    hostTransportBridge,
    clientTransportMod,
    avatarPicker,
    nameInsightsCard,
    nameInsights,
    scoringMod,
    databaseMod,
    botsMod,
    constraintsMod,
    roomEngineMod,
    dailyEngineMod,
    matchRecorderMod,
    reactions,
    audio,
    hostStatusBanner,
    dailyChallengeBanner,
    dailyArchiveResumeStrip,
    importedPresetBanner,
    soloCareerStrip,
    pwaInstall,
    swUpdate,
    sessionController,
    modalLaunchers,
    idlePrefetch,
    friendlyNicknames,
    diagnostics,
    errorReporter,
  ] = await Promise.all([
    import("@/ui/screens/lobby"),
    import("@/ui/screens/countdown"),
    import("@/ui/screens/input"),
    import("@/ui/screens/results"),
    import("@/ui/screens/podium"),
    import("@/ui/modals/howToPlayModal"),
    import("@/ui/modals/iosInstallGuideModal"),
    import("@/ui/modals/hostShortcutsModal"),
    import("@/ui/modals/dailySummaryModal"),
    import("@/ui/modals/statsBackupModal"),
    import("@/ui/modals/dailyHubModal"),
    import("@/ui/modals/nameExplorerModal"),
    import("@/ui/modals/roomModals"),
    import("@/network/hostTransport"),
    import("@/ui/hostTransportBridge"),
    import("@/network/clientTransport"),
    import("@/ui/components/avatarPicker"),
    import("@/ui/components/nameInsights/nameInsightsCard"),
    import("@/data/nameInsights"),
    import("@/engine/scoring"),
    import("@/engine/database"),
    import("@/engine/bots"),
    import("@/engine/constraints"),
    import("@/engine/room"),
    import("@/engine/daily"),
    import("@/network/matchRecorder"),
    import("@/ui/components/reactions"),
    import("@/audio"),
    import("@/ui/components/hostStatusBanner"),
    import("@/ui/components/dailyChallengeBanner"),
    import("@/ui/components/dailyArchiveResumeStrip"),
    import("@/ui/components/importedPresetBanner"),
    import("@/ui/components/soloCareerStrip"),
    import("@/ui/pwaInstall"),
    import("@/ui/swUpdate"),
    import("@/ui/sessionController"),
    import("@/ui/shell/modalLaunchers"),
    import("@/ui/shell/idlePrefetch"),
    import("@/i18n/friendlyNicknames"),
    import("@/telemetry/diagnostics"),
    import("@/telemetry/errorReporter"),
  ]);

  attachDiagnosticsModule({
    reportDiagnostic: diagnostics.reportDiagnostic,
    initDiagnosticTelemetry: diagnostics.initDiagnosticTelemetry,
  });
  attachErrorReporterModule(errorReporter.reportClientError);

  registerLoadedDeferredModules({
    lobby,
    countdown,
    input,
    results,
    podium,
    howToPlayModal,
    iosInstallGuideModal,
    hostShortcutsModal,
    dailySummaryModal,
    statsBackupModal,
    dailyHubModal,
    nameExplorerModal,
    roomModals,
    hostTransport: hostTransportMod,
    hostTransportBridge,
    clientTransport: clientTransportMod,
    avatarPicker,
    nameInsightsCard,
    nameInsights,
    scoring: scoringMod,
    database: databaseMod,
    bots: botsMod,
    constraints: constraintsMod,
    roomEngine: roomEngineMod,
    dailyEngine: dailyEngineMod,
    matchRecorder: matchRecorderMod,
    reactions,
    audio,
    hostStatusBanner,
    dailyChallengeBanner,
    dailyArchiveResumeStrip,
    importedPresetBanner,
    soloCareerStrip,
    pwaInstall,
    swUpdate,
    sessionController,
    modalLaunchers,
    idlePrefetch,
    friendlyNicknames,
  });
});
