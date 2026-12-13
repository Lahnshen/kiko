#!/usr/bin/env bun
/**
 * Zero-LLM-token end-to-end verification for Tock's full backend access, destructive-action
 * approval gating, codemode `kiko.rpc`, and `connect_mcp` / inline `OAuthConnectCard` flow.
 *
 * Usage: bun run verify:backend-access
 */
import * as Schema from "effect/Schema"
import {
  AGENT_BLOCKED_RPCS,
  AGENT_EXPOSED_RPCS,
  classifyAgentRpc,
  Requests,
  rpcDomainOf,
  type UnaryTag,
} from "../packages/protocol/src/index"
import {
  isAuthShapedError,
  normalizeAgentRpcPayload,
  normalizeApiKey,
  sanitizeSecretName,
} from "../apps/server/src/lib/api-key"

interface StepResult {
  readonly name: string
  readonly ok: boolean
  readonly ms: number
  readonly detail: string
}

const results: StepResult[] = []

function verifyProtocolReflection(): StepResult {
  const started = performance.now()
  const counts = { read: 0, write: 0, destructive: 0 }
  const domains = new Map<string, number>()
  const schemaFailures: string[] = []

  for (const tag of AGENT_EXPOSED_RPCS) {
    const access = classifyAgentRpc(tag)
    if (access === "blocked") {
      schemaFailures.push(`${tag}: classified blocked inside AGENT_EXPOSED_RPCS`)
      continue
    }
    counts[access] += 1
    const domain = rpcDomainOf(tag)
    domains.set(domain, (domains.get(domain) ?? 0) + 1)
    try {
      const doc = Schema.toJsonSchemaDocument(Schema.Struct(Requests[tag as UnaryTag]))
      if (!doc.schema || typeof doc.schema !== "object") {
        schemaFailures.push(`${tag}: invalid JSON Schema output`)
      }
    } catch (err) {
      schemaFailures.push(`${tag}: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  // Verify blocked RPCs stay blocked and destructive rules catch key mutations.
  const policyChecks: Array<[string, boolean]> = [
    ["chat.send blocked", classifyAgentRpc("chat.send") === "blocked"],
    ["ask.answer blocked", classifyAgentRpc("ask.answer") === "blocked"],
    ["mcp.delete destructive", classifyAgentRpc("mcp.delete") === "destructive"],
    ["memory.reset destructive", classifyAgentRpc("memory.reset") === "destructive"],
    ["providers.disconnect destructive", classifyAgentRpc("providers.disconnect") === "destructive"],
    [
      "mcp.composioToolkit disconnect destructive",
      classifyAgentRpc("mcp.composioToolkit", { action: "disconnect" }) === "destructive",
    ],
    [
      "mcp.composioToolkit status read",
      classifyAgentRpc("mcp.composioToolkit", { action: "status" }) === "read",
    ],
    ["settings.update write", classifyAgentRpc("settings.update") === "write"],
  ]
  for (const [label, passed] of policyChecks) {
    if (!passed) schemaFailures.push(`policy failed: ${label}`)
  }

  const ms = Math.round(performance.now() - started)
  return {
    name: "Protocol auto-reflection & JSON Schema",
    ok: schemaFailures.length === 0,
    ms,
    detail:
      schemaFailures.length === 0
        ? `${AGENT_EXPOSED_RPCS.length} exposed RPCs across ${domains.size} domains (${counts.read} read, ${counts.write} write, ${counts.destructive} approval-gated destructive, ${AGENT_BLOCKED_RPCS.size} blocked) — 0 schema errors`
        : schemaFailures.join("; "),
  }
}

function runCommandStep(name: string, cmd: string[], cwd?: string): StepResult {
  const started = performance.now()
  const proc = Bun.spawnSync(cmd, {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: process.env,
  })
  const ms = Math.round(performance.now() - started)
  const out = `${proc.stdout.toString()}\n${proc.stderr.toString()}`
  const summaryLine =
    out
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => /^Tests\s+\d+/i.test(l)) ??
    (proc.exitCode === 0 ? "passed" : `exit ${proc.exitCode}`)
  if (proc.exitCode !== 0) {
    console.error(`\n--- ${name} failed ---\n${out.slice(-4000)}`)
  }
  return { name, ok: proc.exitCode === 0, ms, detail: summaryLine }
}

function verifyKeyNormalization(): StepResult {
  const started = performance.now()
  const checks: Array<[string, boolean]> = [
    [
      "normalizeApiKey strips quotes + duplicate Bearer",
      normalizeApiKey('  "Bearer sk-live-123" \n', "Bearer ") === "sk-live-123",
    ],
    [
      "normalizeApiKey preserves token starting with Bearer without space",
      normalizeApiKey("BearerToken999", "Bearer ") === "BearerToken999",
    ],
    [
      "sanitizeSecretName converts spaces to UPPER_SNAKE",
      sanitizeSecretName("Composio API Key") === "COMPOSIO_API_KEY",
    ],
    [
      "sanitizeSecretName preserves valid secret names",
      sanitizeSecretName("my-service.key_1") === "my-service.key_1",
    ],
    [
      "normalizeAgentRpcPayload normalizes vault.set",
      (() => {
        const out = normalizeAgentRpcPayload("vault.set", {
          name: "My Service Key",
          value: "'sk-123'",
          origin: "api.example.com",
        })
        return out.name === "MY_SERVICE_KEY" && out.value === "sk-123"
      })(),
    ],
    [
      "normalizeAgentRpcPayload normalizes providers.setApiKey",
      normalizeAgentRpcPayload("providers.setApiKey", {
        providerId: "OpenAI",
        apiKey: '"Bearer sk-openai-1"',
      }).apiKey === "sk-openai-1",
    ],
    [
      "isAuthShapedError detects 401/unauthorized/missing header",
      isAuthShapedError("401 Unauthorized: missing x-api-key header") &&
        !isAuthShapedError("500 Internal Server Error"),
    ],
  ]
  const failures = checks.filter(([, ok]) => !ok).map(([label]) => label)
  const ms = Math.round(performance.now() - started)
  return {
    name: "API key & Vault payload normalization",
    ok: failures.length === 0,
    ms,
    detail:
      failures.length === 0
        ? `${checks.length}/${checks.length} normalization & auth-error checks passed`
        : failures.join("; "),
  }
}

results.push(verifyProtocolReflection())
results.push(verifyKeyNormalization())
results.push(
  runCommandStep(
    "Server DO + DoRpc + Vault + OAuth + codemode E2E",
    ["bunx", "vitest", "run", "test/backend-access-connect-mcp.test.ts", "test/vault.test.ts"],
    "apps/server",
  ),
)
results.push(
  runCommandStep(
    "Client timeline projection (ApprovalDock + OAuthConnectCard)",
    ["bunx", "vitest", "run", "src/tock/turnItems.test.ts"],
    "packages/client",
  ),
)
results.push(
  runCommandStep(
    "Web UI SSR cards (OAuthConnectCard + SecretRequestCard)",
    ["bunx", "vitest", "run", "src/chat/transcript/transcript.test.ts"],
    "apps/web-react",
  ),
)

console.log("\n=== Tock Backend Access & MCP Connect Verification ($0 / 0 LLM tokens) ===")
for (const row of results) {
  const badge = row.ok ? "PASS" : "FAIL"
  console.log(`[${badge}] ${row.name} (${row.ms}ms) — ${row.detail}`)
}

const failed = results.filter((r) => !r.ok)
if (failed.length > 0) {
  console.error(`\n${failed.length} verification step(s) failed.`)
  process.exit(1)
}
console.log(`\nAll ${results.length}/${results.length} verification suites passed.`)
