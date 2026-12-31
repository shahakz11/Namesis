import {
  hasDynamicSocialQuery,
  parseSocialQuery,
  rewriteSocialPreviewHtml,
} from "../../server/socialPreview.ts";

export interface NetlifyEdgeContext {
  next(): Promise<Response>;
}

interface NetlifyGlobal {
  readonly env?: {
    get(key: string): string | undefined;
  };
}

function readNetlifyCanonicalOrigin(): string | undefined {
  const netlify = (globalThis as { readonly Netlify?: NetlifyGlobal }).Netlify;
  return netlify?.env?.get("VITE_CANONICAL_ORIGIN");
}

export default async function handler(
  request: Request,
  context: NetlifyEdgeContext,
): Promise<Response> {
  const method = request.method.toUpperCase();
  if (method !== "GET" && method !== "HEAD") {
    return await context.next();
  }

  const url = new URL(request.url);
  if (url.searchParams.entries().next().done) {
    return await context.next();
  }

  const parsed = parseSocialQuery(url.searchParams);
  if (!hasDynamicSocialQuery(parsed)) {
    return await context.next();
  }

  const response = await context.next();
  if (response.status !== 200) {
    return response;
  }

  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().includes("text/html")) {
    return response;
  }

  const headers = new Headers(response.headers);
  headers.delete("content-length");
  headers.delete("content-encoding");
  headers.delete("etag");
  headers.set("cache-control", "no-cache");
  if (!contentType) {
    headers.set("content-type", "text/html; charset=utf-8");
  }

  if (method === "HEAD") {
    return new Response(null, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }

  const html = await response.text();
  const canonicalOrigin = readNetlifyCanonicalOrigin();
  const rewrittenHtml = rewriteSocialPreviewHtml(
    html,
    url.searchParams,
    canonicalOrigin !== undefined ? { canonicalOrigin } : undefined,
  );

  return new Response(rewrittenHtml, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
