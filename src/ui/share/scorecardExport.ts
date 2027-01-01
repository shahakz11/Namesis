/**
 * Canvas composition, PNG Blob generation, Web Share API file sharing, and
 * direct download fallback for branded scorecards.
 */

import { drawDailyBody, drawPartyBody, drawSoloBody } from "./scorecardBodies";
import { drawBackground, drawFooter, drawHeader } from "./scorecardCanvas";
import {
  SCORECARD_HEIGHT,
  SCORECARD_WIDTH,
  type ScorecardModel,
  type ScorecardShareOutcome,
} from "./scorecardModel";

/**
 * Renders the complete branded scorecard onto a 2D canvas context.
 */
export function drawScorecardToCanvas(
  ctx: CanvasRenderingContext2D,
  model: ScorecardModel,
  width: number = SCORECARD_WIDTH,
  height: number = SCORECARD_HEIGHT,
): void {
  ctx.save();
  ctx.direction = model.dir;
  drawBackground(ctx, width, height);
  const bodyStartY = drawHeader(ctx, model, width);
  if (model.kind === "daily") {
    drawDailyBody(ctx, model, width, bodyStartY);
  } else if (model.kind === "solo") {
    drawSoloBody(ctx, model, width, bodyStartY);
  } else {
    drawPartyBody(ctx, model, width, bodyStartY);
  }
  drawFooter(ctx, model, width, height);
  ctx.restore();
}

async function waitForFontsBestEffort(timeoutMs = 250): Promise<void> {
  if (typeof document === "undefined" || !("fonts" in document) || !document.fonts?.ready) {
    return;
  }
  await Promise.race([
    document.fonts.ready
      .then(() => undefined)
      .catch(() => {
        // benign-catch: font readiness wait is best-effort; canvas falls back to system fonts
      }),
    new Promise<void>((resolve) => {
      setTimeout(resolve, timeoutMs);
    }),
  ]);
}

interface RenderScorecardOptions {
  readonly width?: number;
  readonly height?: number;
  readonly createCanvas?: () => HTMLCanvasElement;
}

/**
 * Renders a `ScorecardModel` into a high-DPI `image/png` `Blob` via HTML5 Canvas.
 */
async function renderScorecardBlob(
  model: ScorecardModel,
  options?: RenderScorecardOptions,
): Promise<Blob | null> {
  if (typeof document === "undefined" && !options?.createCanvas) {
    return null;
  }

  await waitForFontsBestEffort();

  const canvas = options?.createCanvas ? options.createCanvas() : document.createElement("canvas");
  const width = options?.width ?? SCORECARD_WIDTH;
  const height = options?.height ?? SCORECARD_HEIGHT;
  canvas.width = width;
  canvas.height = height;

  const ctx = canvas.getContext("2d");
  if (!ctx) {
    return null;
  }

  drawScorecardToCanvas(ctx, model, width, height);

  return new Promise<Blob | null>((resolve) => {
    if (typeof canvas.toBlob !== "function") {
      resolve(null);
      return;
    }
    canvas.toBlob((blob) => resolve(blob), "image/png");
  });
}

function isAbortError(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "name" in err &&
    (err as { name?: unknown }).name === "AbortError"
  );
}

function triggerPngDownload(blob: Blob, filename: string): boolean {
  if (
    typeof document === "undefined" ||
    typeof URL === "undefined" ||
    typeof URL.createObjectURL !== "function"
  ) {
    return false;
  }

  const objectUrl = URL.createObjectURL(blob);
  try {
    const anchor = document.createElement("a");
    anchor.href = objectUrl;
    anchor.download = filename;
    anchor.rel = "noopener";
    anchor.style.display = "none";
    document.body?.appendChild(anchor);
    anchor.click();
    anchor.remove();
    return true;
  } catch {
    // benign-catch: download anchor failed in restricted environment
    return false;
  } finally {
    setTimeout(() => {
      if (typeof URL.revokeObjectURL === "function") {
        URL.revokeObjectURL(objectUrl);
      }
    }, 1_000);
  }
}

interface ShareScorecardDeps {
  readonly renderBlob?: (model: ScorecardModel) => Promise<Blob | null>;
  readonly downloadBlob?: (blob: Blob, filename: string) => boolean;
  readonly nav?: Pick<Navigator, "share" | "canShare"> | null;
}

/**
 * Generates a PNG scorecard and shares it via the Web Share API (`files`) when
 * supported, or falls back to a direct PNG file download on desktop/unsupported
 * browsers. User cancellation (`AbortError`) returns `"aborted"` silently.
 */
export async function shareOrDownloadScorecard(
  model: ScorecardModel,
  deps?: ShareScorecardDeps,
): Promise<ScorecardShareOutcome> {
  const blob = await (deps?.renderBlob ? deps.renderBlob(model) : renderScorecardBlob(model));
  if (!blob) {
    return "failed";
  }

  const nav =
    deps?.nav !== undefined ? deps.nav : typeof navigator !== "undefined" ? navigator : null;
  if (nav && typeof nav.share === "function" && typeof nav.canShare === "function") {
    let pngFile: File | null = null;
    if (typeof File === "function") {
      pngFile = new File([blob], model.filename, { type: "image/png" });
    }
    if (pngFile) {
      let canShareFiles = false;
      try {
        canShareFiles = nav.canShare({ files: [pngFile] });
      } catch {
        // benign-catch: some browsers throw on unsupported canShare payloads
        canShareFiles = false;
      }

      if (canShareFiles) {
        try {
          await nav.share({
            files: [pngFile],
            title: model.shareTitle,
            text: model.shareText,
          });
          return "shared";
        } catch (err) {
          if (isAbortError(err)) {
            return "aborted";
          }
          // Non-abort share error -> fall through to direct PNG download
        }
      }
    }
  }

  const downloaded = deps?.downloadBlob
    ? deps.downloadBlob(blob, model.filename)
    : triggerPngDownload(blob, model.filename);
  return downloaded ? "downloaded" : "failed";
}
