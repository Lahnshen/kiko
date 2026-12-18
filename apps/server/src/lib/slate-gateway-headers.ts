/**
 * Headers only the Worker's Slate gateway reads: the control plane sets them when it forwards a published app's page.
 * The gateway one carries the backend access key, so they are taken off before a request's headers reach app code.
 */
const GATEWAY_HEADERS = ["x-kiko-slate-gateway", "x-kiko-slate-viewer", "x-kiko-slate-origin"] as const;

/** A copy of `headers` without the gateway's own. */
export function withoutGatewayHeaders(headers: Headers): Headers {
  const copy = new Headers(headers);
  for (const name of GATEWAY_HEADERS) copy.delete(name);
  return copy;
}
