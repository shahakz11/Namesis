export interface SmokeCheckCliOptions {
  url: string | null;
  serverEntry: string;
  seoOnly: boolean;
  expectedStoreType: string | null;
  retries: number;
  retryDelayMs: number;
  timeoutMs: number;
}

export interface HealthEndpointPayload {
  ok: boolean;
  status: string;
  store?: {
    type?: string;
    ready?: boolean;
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

export interface EndpointCheckResult {
  status: number;
  contentType: string;
}

export interface SeoVerificationResult {
  robots: EndpointCheckResult;
  sitemap: EndpointCheckResult;
  englishHtml: EndpointCheckResult;
  dailyPreview: EndpointCheckResult;
}

export interface SmokeCheckVerificationResult {
  health: HealthEndpointPayload | null;
  ready: HealthEndpointPayload | null;
  root: EndpointCheckResult;
  room: {
    ok: boolean;
    closed: boolean;
  } | null;
  roomStream: EndpointCheckResult | null;
  seo: SeoVerificationResult;
}

export interface SmokeCheckRetryResult extends SmokeCheckVerificationResult {
  attempts: number;
}

export interface SmokeCheckRunResult extends SmokeCheckRetryResult {
  mode: "local" | "remote";
  baseUrl: string;
}

export interface VerifyEndpointsOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  seoOnly?: boolean;
  expectedStoreType?: string | null;
}

export interface VerifyWithRetriesOptions extends VerifyEndpointsOptions {
  retries?: number;
  retryDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
  logger?: Pick<Console, "log">;
  abortCheck?: (() => void) | null;
}

export interface RunSmokeCheckOptions extends VerifyWithRetriesOptions {
  url?: string | null;
  serverEntry?: string;
}

export function normalizeBaseUrl(rawUrl: string): string;
export function parseCliArgs(argv: readonly string[]): SmokeCheckCliOptions;
export function allocateEphemeralPort(host?: string): Promise<number>;
export function verifyServerEndpoints(
  baseUrl: string,
  options?: VerifyEndpointsOptions,
): Promise<SmokeCheckVerificationResult>;
export function verifyWithRetries(
  baseUrl: string,
  options?: VerifyWithRetriesOptions,
): Promise<SmokeCheckRetryResult>;
export function runLocalSmokeCheck(
  options?: Omit<RunSmokeCheckOptions, "url">,
): Promise<SmokeCheckRunResult>;
export function runSmokeCheck(options?: RunSmokeCheckOptions): Promise<SmokeCheckRunResult>;
