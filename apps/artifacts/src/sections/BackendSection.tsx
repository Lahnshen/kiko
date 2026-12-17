import {
  Badge,
  Code,
  Grid,
  Inline,
  ListGroup,
  Stack,
  StatusChip,
  Surface,
  Table,
} from "@tempoxyz/ds";
import { CodeBlock, DemoCard, SectionIntro } from "../components/DemoBlock";

const CAPABILITIES = [
  {
    name: "HTTP Router (env.router)",
    engine: "rou3 + ufo (in QuickJS prelude)",
    detail: "Static/param/:id?/wildcard ** routes, path-scoped r.use() middleware, ctx.params, ctx.query, ctx.json(), automatic 404/405 + Allow.",
  },
  {
    name: "Per-App SQLite (env.sql)",
    engine: "Dedicated TockActorDO (slate:<owner>:<appId>)",
    detail: "Tagged template SQL (sql`...`, sql.join, sql.raw) with idempotent hashed migrations; strict app-to-app isolation.",
  },
  {
    name: "Per-App KV (env.db)",
    engine: "Isolated _tock_kv in TockActorDO",
    detail: "get/set/delete/list with optional TTL expiry and prefix scanning.",
  },
  {
    name: "On-Demand Server Packs",
    engine: "valibot · defu · es-toolkit · ufo",
    detail: "Static imports compiled & injected only when imported in server.ts — 0 bytes otherwise.",
  },
  {
    name: "Wire-Secret Egress (env.fetch)",
    engine: "config.hosts + config.secrets",
    detail: "HTTPS host allowlist, SSRF guard, wire-level header secret injection, response redaction — client JS never sees secrets.",
  },
  {
    name: "Hibernatable WebSockets (/ws)",
    engine: "TockActorDO WebSocket Hibernation",
    detail: "Per-app live presence (presence.state/join/leave), ping/pong, fan-out via env.broadcast(topic, payload).",
  },
  {
    name: "Server-Sent Events (/events)",
    engine: "TockActorDO ring buffer (100 events)",
    detail: "EventSource streaming with Last-Event-ID catch-up and automatic cleanup.",
  },
  {
    name: "Signed Inbound Webhooks",
    engine: "export const webhooks = [...]",
    detail: "POST /webhook/:name with HMAC/secret verification from Vault; executes even for private apps.",
  },
  {
    name: "Deterministic Cron",
    engine: "export const cron = [{ name, schedule }]",
    detail: "5-field cron executed directly by DO Scheduler with zero LLM calls.",
  },
  {
    name: "Push, Events & MCP",
    engine: "env.notify · env.emit · /mcp · env.mcp.call",
    detail: "Offline push notifications, routine wake triggers, per-app JSON-RPC 2.0 MCP tools/prompts/views, and 5-min scoped delegated tokens.",
  },
  {
    name: "Hosting & Edge Cache",
    engine: "a-<slug>.kiko.works + R2 + Cache API",
    detail: "Free Cloudflare Universal SSL, zero-wake public R2 serving, host-only owner session cookies, and revocable version-pinned share links.",
  },
] as const;

const SERVER_SAMPLE = `import * as v from "valibot";

export const config = { hosts: ["api.github.com"], secrets: ["GITHUB_TOKEN"] };

export const migrations = [
  \`CREATE TABLE IF NOT EXISTS tasks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL,
    done INTEGER NOT NULL DEFAULT 0
  )\`,
];

const CreateTask = v.object({ title: v.pipe(v.string(), v.minLength(1)) });

export default {
  async fetch(req, env, user) {
    const r = env.router();
    r.get("/api/tasks", async () => {
      const { rows } = await env.sql\`SELECT id, title, done FROM tasks ORDER BY id DESC\`;
      return { tasks: rows };
    });
    r.post("/api/tasks", async (req, ctx) => {
      const body = v.parse(CreateTask, await req.json());
      await env.sql\`INSERT INTO tasks (title) VALUES (\${body.title})\`;
      await env.broadcast("tasks.updated", { by: user?.role ?? "owner" });
      return ctx.json({ ok: true }, 201);
    });
    return r.handle(req);
  },
};`;

export function BackendSection() {
  return (
    <Stack gap="24">
      <SectionIntro
        title="Backend & Runtime Capabilities"
        badge="QuickJS WASM · TockActorDO · MCP"
        description="Every Product artifact can pair app.tsx with a single server.ts file running inside a sandboxed QuickJS isolate backed by dedicated Cloudflare Durable Object storage."
      />

      <DemoCard title="Full-Stack Capability Matrix" tag="server.ts contract">
        <Table>
          <Table.Head>
            <Table.Row>
              <Table.HeaderCell>Capability</Table.HeaderCell>
              <Table.HeaderCell>Engine</Table.HeaderCell>
              <Table.HeaderCell justify="start">What it provides</Table.HeaderCell>
            </Table.Row>
          </Table.Head>
          <Table.Body>
            {CAPABILITIES.map((cap) => (
              <Table.Row key={cap.name}>
                <Table.Cell>
                  <strong>{cap.name}</strong>
                </Table.Cell>
                <Table.Cell>
                  <Code>{cap.engine}</Code>
                </Table.Cell>
                <Table.Cell justify="start">{cap.detail}</Table.Cell>
              </Table.Row>
            ))}
          </Table.Body>
        </Table>
      </DemoCard>

      <Grid fit="large" gap="16">
        <DemoCard
          title="Minimal server.ts Example"
          tag="rou3 + valibot + env.sql + env.broadcast"
        >
          <CodeBlock code={SERVER_SAMPLE} />
        </DemoCard>

        <Surface size="medium">
          <Stack gap="16">
            <Inline align="center" justify="between">
              <Surface.Title>Security &amp; Isolation Guarantees</Surface.Title>
              <StatusChip intent="positive" size="small">
                Enforced
              </StatusChip>
            </Inline>
            <ListGroup variant="boxed">
              <ListGroup.Row>
                <ListGroup.Label>Origin isolation</ListGroup.Label>
                Each app runs on its own <Code>a-&lt;slug&gt;.kiko.works</Code> origin with
                host-only session cookies
              </ListGroup.Row>
              <ListGroup.Row>
                <ListGroup.Label>Zero secret leak</ListGroup.Label>
                Secrets stay in Vault; wire-injected only on declared host + header bindings
              </ListGroup.Row>
              <ListGroup.Row>
                <ListGroup.Label>SQLite isolation</ListGroup.Label>
                Each app gets its own <Code>TockActorDO</Code> SQLite database; system prefixes
                blocked
              </ListGroup.Row>
              <ListGroup.Row>
                <ListGroup.Label>Public apps</ListGroup.Label>
                Apps with secrets cannot be set public; static HTML/assets cached on R2 edge
              </ListGroup.Row>
              <ListGroup.Row>
                <ListGroup.Label>Delegated MCP</ListGroup.Label>
                HMAC-SHA256 scoped tokens with hard 5-minute TTL cap
              </ListGroup.Row>
            </ListGroup>
            <Inline gap="8" wrap>
              <Badge size="small" variant="outlined">
                Free Cloudflare Universal SSL
              </Badge>
              <Badge size="small" variant="outlined">
                COOP + CORP + CSP
              </Badge>
              <Badge size="small" variant="outlined">
                Zero Kiko cookie exposure
              </Badge>
            </Inline>
          </Stack>
        </Surface>
      </Grid>
    </Stack>
  );
}
