import { media } from "./media";
import { generate } from "./generate";
interface ArtifactsEnv {
  readonly ASSETS: Fetcher;
  AI: Ai;
  OPENCODE_GO_KEY: string;
  STUDIO_ACCESS: string;
}

const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "x-content-type-options": "nosniff",
  "x-robots-tag": "noindex, nofollow",
  "referrer-policy": "no-referrer",
};

function cacheControlFor(pathname: string): string {
  if (pathname.startsWith("/slate-runtime/v2/fonts/")) {
    return "public, max-age=31536000, immutable";
  }
  if (pathname.startsWith("/slate-runtime/v2/") || pathname.startsWith("/assets/")) {
    return "public, max-age=300, stale-while-revalidate=86400";
  }
  return "no-cache";
}

export default {
  async fetch(request: Request, env: ArtifactsEnv): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/api/image" || url.pathname === "/api/review")
      return media(request, env, url.pathname === "/api/review");
    if (url.pathname === "/api/generate") return generate(request, env);
    if (url.pathname === "/api/health") {
      return Response.json(
        { ok: true, service: "kiko-artifacts", host: url.host },
        { headers: { "cache-control": "no-store", ...SECURITY_HEADERS } },
      );
    }

    const asset = await env.ASSETS.fetch(request);
    const headers = new Headers(asset.headers);
    for (const [key, value] of Object.entries(SECURITY_HEADERS)) {
      headers.set(key, value);
    }
    headers.set("cache-control", cacheControlFor(url.pathname));
    if (url.pathname.startsWith("/slate-runtime/")) {
      headers.set("access-control-allow-origin", "*");
    }
    return new Response(asset.body, {
      status: asset.status,
      statusText: asset.statusText,
      headers,
    });
  },
};
