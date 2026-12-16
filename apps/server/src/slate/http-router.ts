import {
  handleManagementRequest,
} from "./http-management.js";
import { handleRuntimeRequest } from "./http-route.js";
import { parseRuntimePath } from "./http-shared.js";
import type { SlateRouterDeps } from "./http-types.js";

export {
  buildSlateHtml,
} from "./http-html.js";
export {
  handleSlateManagementRequest,
} from "./http-management.js";
export type {
  SlateViewer,
  SlateRuntimeUser,
  SlateOwnedApp,
  SlateErrorInput,
  SlateToolCallInput,
  SlateToolCallResult,
  SlatePromptInput,
  SlatePromptResult,
  SlateRouterDeps,
  BuildSlateHtmlInput,
} from "./http-types.js";

export async function handleSlateRequest(
  request: Request,
  deps: SlateRouterDeps,
): Promise<Response | null> {
  const url = new URL(request.url);
  if (url.pathname === "/api/slate" || url.pathname.startsWith("/api/slate/")) {
    return handleManagementRequest(request, url, deps);
  }
  const runtime = parseRuntimePath(url.pathname);
  if (!runtime) return null;
  return handleRuntimeRequest(request, url, runtime, deps);
}
