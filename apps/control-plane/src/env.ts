export interface ControlPlaneEnv {
  readonly ASSETS: Fetcher;
  readonly AUTH_DB: D1Database;
  readonly CONNECT_JOBS: DurableObjectNamespace<import("./ConnectJob.js").ConnectJob>;
  /** One relay per server linked by the setup command, named by its relay id (see ServerRelay). */
  readonly SERVER_RELAY: DurableObjectNamespace<import("./ServerRelay.js").ServerRelay>;
  readonly CLERK_JWKS_URL: string;
  readonly CLERK_ISSUER: string;
  readonly CF_OAUTH_CLIENT_ID: string;
  readonly CF_OAUTH_REDIRECT_URI: string;
  readonly KIKO_SERVER_VERSION: string;
  /** Isolated zero-cookie origin for published artifact links (e.g. https://artifacts.kiko.works). */
  readonly ARTIFACTS_ORIGIN?: string;
  /** Registrable domain whose `<prefix><slug>.<domain>` subdomains route to Slate apps (e.g. kiko.works). */
  readonly SLATE_APPS_DOMAIN?: string;
  /** Optional subdomain prefix before the app slug (default "a-" on kiko.works to avoid collisions). */
  readonly SLATE_SUBDOMAIN_PREFIX?: string;
  readonly CONTROL_PLANE_MASTER_KEY?: string;
  /** Name new backends are deployed under; unset means `yuki` (ruling R3). Canaries set kiko-canary-ryz-*. */
  readonly BACKEND_WORKER_NAME?: string;
  /** Workers Analytics Engine dataset for real-user monitoring (plan P4.4). */
  readonly RUM?: AnalyticsEngineDataset;
  /** Platform-only read-only Composio catalog API key for edge-cached /api/control/composio/* directory endpoints. */
  readonly COMPOSIO_API_KEY?: string;
}

export const backendOriginFor = (workerName: string, subdomain: string): string =>
  `https://${workerName}.${subdomain}.workers.dev`;

/** The Worker name a new backend gets. */
export const backendWorkerName = (env: ControlPlaneEnv): string => env.BACKEND_WORKER_NAME || "yuki";
